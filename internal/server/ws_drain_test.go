package server_test

// Text loss on disconnect: the pseudo-terminal must stay open until the tmux
// client has read what the server wrote into it.

import (
	"bytes"
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/coder/websocket"
)

const drainPassword = "correct-horse-battery"

// sendThenDisconnect writes data in page-sized frames, waits for the pong that
// says the server has written all of it into the pseudo-terminal, and drops the
// connection at once.
func sendThenDisconnect(t *testing.T, conn *websocket.Conn, data []byte) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	pong := make(chan error, 1)
	go func() {
		for {
			typ, msg, err := conn.Read(ctx)
			if err != nil {
				pong <- err
				return
			}
			if typ == websocket.MessageText && string(msg) == `{"t":"pong"}` {
				pong <- nil
				return
			}
		}
	}()
	for off := 0; off < len(data); off += 32 << 10 {
		if err := conn.Write(ctx, websocket.MessageBinary, data[off:min(off+32<<10, len(data))]); err != nil {
			t.Fatalf("ws write: %v", err)
		}
	}
	if err := conn.Write(ctx, websocket.MessageText, []byte(`{"t":"ping"}`)); err != nil {
		t.Fatalf("ws write ping: %v", err)
	}
	if err := <-pong; err != nil {
		t.Fatalf("waiting for pong: %v", err)
	}
	_ = conn.CloseNow()
}

// waitFileBytes waits until path holds want; it gives up once the file stops growing.
func waitFileBytes(t *testing.T, path string, want []byte) {
	t.Helper()
	var got []byte
	last, lastGrowth := -1, time.Now()
	for deadline := time.Now().Add(60 * time.Second); time.Now().Before(deadline); time.Sleep(20 * time.Millisecond) {
		got, _ = os.ReadFile(path)
		if len(got) >= len(want) {
			break
		}
		if len(got) != last {
			last, lastGrowth = len(got), time.Now()
		} else if time.Since(lastGrowth) > 4*time.Second {
			break
		}
	}
	if !bytes.Equal(got, want) {
		t.Fatalf("program received %d of %d bytes (equal prefix: %v)", len(got), len(want), bytes.HasPrefix(want, got))
	}
}

// handlerRunning reports whether a connection handler has not returned yet.
func handlerRunning() (bool, string) {
	buf := make([]byte, 1<<20)
	stacks := string(buf[:runtime.Stack(buf, true)])
	return strings.Contains(stacks, "(*Server).handleWS"), stacks
}

// waitHandlerGone returns how long after start the server finished with the
// connection, goroutines included.
func waitHandlerGone(t *testing.T, start time.Time) time.Duration {
	t.Helper()
	for {
		running, stacks := handlerRunning()
		if !running {
			return time.Since(start)
		}
		if time.Since(start) > 8*time.Second {
			t.Fatalf("the connection handler is still running after 8 s:\n%s", stacks)
		}
		time.Sleep(5 * time.Millisecond)
	}
}

func TestWebSocket_LargeInputThenDisconnectArrivesComplete(t *testing.T) {
	h := startTmuxTestServer(t, drainPassword, 0)
	cookie := h.loginCookie(t, drainPassword)
	logPath := startRawLoggerSession(t, h, "drain-big", "", 80, 24, "0 0 0")

	conn, _, err := h.dialWS(t, "/ws?session=drain-big&cols=80&rows=24", cookie, h.origin)
	if err != nil {
		t.Fatalf("dialWS: %v", err)
	}
	defer conn.CloseNow()
	waitWSClientAttached(t, h, "drain-big")
	// The first output shows that tmux has set up the terminal.
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if _, _, err := conn.Read(ctx); err != nil {
		t.Fatalf("ws read: %v", err)
	}

	var data bytes.Buffer
	for i := 0; data.Len() < 1<<20; i++ {
		fmt.Fprintf(&data, "%07d 長文字 abcdefghijklmnopqrstuvwxyz\n", i)
	}
	sendThenDisconnect(t, conn, data.Bytes())
	waitFileBytes(t, logPath, data.Bytes())

	for deadline := time.Now().Add(5 * time.Second); ; time.Sleep(20 * time.Millisecond) {
		out, err := h.runTmux(t, "list-clients", "-F", "#{client_pid}")
		if err == nil && strings.TrimSpace(out) == "" {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("tmux client still attached: %q (%v)", out, err)
		}
	}
}

// fakeAttach puts a tmux on PATH whose attach-session runs script (a raw,
// silent terminal of which the test controls the reading); every other command
// goes to the real tmux. It returns the directory holding the script's files.
func fakeAttach(t *testing.T, script string) string {
	t.Helper()
	real, err := exec.LookPath("tmux")
	if err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	body := fmt.Sprintf(`#!/bin/sh
case " $* " in
*" attach-session "*)
	cd %s || exit 1
	stty raw -echo
	echo $$ >pid.tmp && mv pid.tmp pid
	%s
	;;
*) exec %s "$@" ;;
esac
`, shellSingleQuote(dir), script, shellSingleQuote(real))
	if err := os.WriteFile(filepath.Join(dir, "tmux"), []byte(body), 0o700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", dir+string(os.PathListSeparator)+os.Getenv("PATH"))
	return dir
}

func waitPID(t *testing.T, dir string) int {
	t.Helper()
	for deadline := time.Now().Add(5 * time.Second); time.Now().Before(deadline); time.Sleep(10 * time.Millisecond) {
		if b, err := os.ReadFile(filepath.Join(dir, "pid")); err == nil {
			pid, err := strconv.Atoi(strings.TrimSpace(string(b)))
			if err != nil {
				t.Fatal(err)
			}
			return pid
		}
	}
	t.Fatal("the fake attach did not start")
	return 0
}

func alive(pid int) bool { return syscall.Kill(pid, 0) == nil }

// The program reads only after the disconnect, and only after it has written
// much output: the server must keep the terminal open and keep reading it.
func TestWebSocket_DisconnectWaitsForSlowReader(t *testing.T) {
	h := startTmuxTestServer(t, drainPassword, 0)
	cookie := h.loginCookie(t, drainPassword)
	h.mustRunTmux(t, "-f", "/dev/null", "new-session", "-d", "-s", "slow-reader")
	// HUP is ignored so that head writes out whatever it has read.
	dir := fakeAttach(t, `trap '' HUP
	while [ ! -e go ]; do sleep 0.02; done
	head -c 4000000 /dev/zero
	head -c 3000 >out`)

	conn, _, err := h.dialWS(t, "/ws?session=slow-reader", cookie, h.origin)
	if err != nil {
		t.Fatalf("dialWS: %v", err)
	}
	defer conn.CloseNow()
	waitPID(t, dir)
	data := bytes.Repeat([]byte("0123456789"), 300)
	sendThenDisconnect(t, conn, data)
	time.Sleep(200 * time.Millisecond)
	if err := os.WriteFile(filepath.Join(dir, "go"), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	waitFileBytes(t, filepath.Join(dir, "out"), data)
}

func TestWebSocket_DisconnectWithoutInputIsQuick(t *testing.T) {
	h := startTmuxTestServer(t, drainPassword, 0)
	cookie := h.loginCookie(t, drainPassword)
	h.mustRunTmux(t, "-f", "/dev/null", "new-session", "-d", "-s", "quick")

	var worst time.Duration
	for range 5 {
		conn, _, err := h.dialWS(t, "/ws?session=quick", cookie, h.origin)
		if err != nil {
			t.Fatalf("dialWS: %v", err)
		}
		waitWSClientAttached(t, h, "quick")
		start := time.Now()
		_ = conn.CloseNow()
		worst = max(worst, waitHandlerGone(t, start))
		if out := h.mustRunTmux(t, "list-clients", "-F", "#{client_pid}"); strings.TrimSpace(out) != "" {
			t.Fatalf("tmux client still attached: %q", out)
		}
	}
	t.Logf("slowest of 5 disconnects: %v", worst)
	if worst > 200*time.Millisecond {
		t.Fatalf("disconnect without input took %v, want at most 200ms", worst)
	}
}

func ptyFDs(t *testing.T) int {
	t.Helper()
	entries, err := os.ReadDir("/proc/self/fd")
	if err != nil {
		t.Fatal(err)
	}
	n := 0
	for _, e := range entries {
		to, err := os.Readlink("/proc/self/fd/" + e.Name())
		if err == nil && (to == "/dev/ptmx" || strings.HasPrefix(to, "/dev/pts/")) {
			n++
		}
	}
	return n
}

// A program that never reads its input: the wait is bounded, ends with the
// program or the server, and leaves nothing behind.
func TestWebSocket_UnreadInputWait(t *testing.T) {
	// disconnectUnread leaves a disconnected connection with unread input and
	// checks that the server is still waiting for it 300 ms later.
	disconnectUnread := func(t *testing.T) (h *tmuxHarness, pid int, start time.Time) {
		h = startTmuxTestServer(t, drainPassword, 0)
		cookie := h.loginCookie(t, drainPassword)
		h.mustRunTmux(t, "-f", "/dev/null", "new-session", "-d", "-s", "deaf")
		dir := fakeAttach(t, `exec sleep 30`)
		conn, _, err := h.dialWS(t, "/ws?session=deaf", cookie, h.origin)
		if err != nil {
			t.Fatalf("dialWS: %v", err)
		}
		t.Cleanup(func() { _ = conn.CloseNow() })
		pid = waitPID(t, dir)
		sendThenDisconnect(t, conn, []byte("never read"))
		start = time.Now()
		time.Sleep(300 * time.Millisecond)
		if running, _ := handlerRunning(); !running || !alive(pid) {
			t.Fatalf("the server did not wait for the unread input (handler=%v, process=%v)", running, alive(pid))
		}
		return h, pid, start
	}

	t.Run("GivesUpAfter3s", func(t *testing.T) {
		before := ptyFDs(t)
		_, pid, start := disconnectUnread(t)
		took := waitHandlerGone(t, start)
		t.Logf("waited %v", took)
		if took < 2500*time.Millisecond || took > 4*time.Second {
			t.Fatalf("waited %v, want about 3s", took)
		}
		if alive(pid) {
			t.Fatal("the attach process is still there")
		}
		if after := ptyFDs(t); after != before {
			t.Fatalf("terminal file descriptors: %d, before the connection %d", after, before)
		}
	})

	t.Run("EndedProgramStopsTheWait", func(t *testing.T) {
		_, pid, _ := disconnectUnread(t)
		start := time.Now()
		if err := syscall.Kill(pid, syscall.SIGKILL); err != nil {
			t.Fatal(err)
		}
		took := waitHandlerGone(t, start)
		t.Logf("released %v after the program ended", took)
		if took > 500*time.Millisecond {
			t.Fatalf("released %v after the program ended, want at once", took)
		}
	})

	t.Run("ShutdownIsNotHeldUp", func(t *testing.T) {
		h, pid, _ := disconnectUnread(t)
		start := time.Now()
		h.shutdown()
		took := time.Since(start)
		t.Logf("shutdown took %v", took)
		if took > 700*time.Millisecond {
			t.Fatalf("shutdown took %v during the wait", took)
		}
		if alive(pid) {
			t.Fatal("the attach process is still there")
		}
	})
}
