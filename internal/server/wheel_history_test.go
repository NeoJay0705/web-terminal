package server_test

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
)

func wsWaitScrollback(t *testing.T, conn *websocket.Conn, timeout time.Duration) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	for {
		typ, data, err := conn.Read(ctx)
		if err != nil {
			t.Fatalf("waiting for scrollback message: %v", err)
		}
		if typ == websocket.MessageText {
			var m map[string]string
			if err := json.Unmarshal(data, &m); err == nil && m["t"] == "scrollback" {
				return
			}
			t.Fatalf("unexpected text frame while waiting for scrollback: %q", string(data))
		}
	}
}

func startHistoryLoggerSession(t *testing.T, h *tmuxHarness, sessName string, lines int) string {
	t.Helper()
	dir := t.TempDir()
	logPath := filepath.Join(dir, "in.log")
	readyPath := filepath.Join(dir, "ready")

	var script string
	if lines > 0 {
		script = fmt.Sprintf(
			"for i in $(seq 1 %d); do printf 'HIST-%%03d\\n' \"$i\"; done; stty raw -echo; exec 3>%s; : > %s; exec cat >&3",
			lines, shellSingleQuote(logPath), shellSingleQuote(readyPath),
		)
	} else {
		script = fmt.Sprintf(
			"stty raw -echo; exec 3>%s; : > %s; exec cat >&3",
			shellSingleQuote(logPath), shellSingleQuote(readyPath),
		)
	}

	h.mustRunTmux(t,
		"-f", "/dev/null",
		"new-session", "-d", "-s", sessName,
		"-x", "80", "-y", "24",
		"--", "bash", "-c", script,
	)

	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if _, err := os.Stat(readyPath); err == nil {
			out, err := h.runTmux(t, "display-message", "-p", "-t", "="+sessName+":", "#{mouse_any_flag} #{alternate_on} #{pane_in_mode} #{history_size}")
			if err == nil {
				var ma, alt, mode, hs int
				if _, scanErr := fmt.Sscanf(strings.TrimSpace(out), "%d %d %d %d", &ma, &alt, &mode, &hs); scanErr == nil {
					if ma == 0 && alt == 0 && mode == 0 && ((lines > 0 && hs > 0) || (lines == 0 && hs == 0)) {
						return logPath
					}
				}
			}
		}
		time.Sleep(20 * time.Millisecond)
	}
	out, _ := h.runTmux(t, "display-message", "-p", "-t", "="+sessName+":", "#{mouse_any_flag} #{alternate_on} #{pane_in_mode} #{history_size}")
	t.Fatalf("session %q did not reach expected history state (lines=%d, last=%q)", sessName, lines, strings.TrimSpace(out))
	return ""
}

func startShortTmuxServer(t *testing.T, password string) *tmuxHarness {
	t.Helper()
	sock, tmuxTmpDir := newIsolatedTmuxEnv(t)
	xdg := t.TempDir()
	t.Setenv("XDG_CONFIG_HOME", xdg)
	stateDir := filepath.Join(xdg, "web-terminal")
	return startServerOnExistingEnv(t, password, sock, tmuxTmpDir, stateDir, 0, nil)
}

func TestWebSocket_WheelDecisionTable(t *testing.T) {
	const pw = "correct-horse-battery"

	t.Run("bash_with_history_up_scrollback_single_client_and_down_noop", func(t *testing.T) {
		h := startShortTmuxServer(t, pw)
		cookie1 := h.loginCookie(t, pw)
		cookie2 := h.loginCookie(t, pw)
		logPath := startHistoryLoggerSession(t, h, "wh-hist", 60)

		conn1, _, err := h.dialWS(t, "/ws?session=wh-hist&cols=80&rows=24", cookie1, h.origin)
		if err != nil {
			t.Fatalf("dialWS 1: %v", err)
		}
		defer conn1.CloseNow()
		conn2, _, err := h.dialWS(t, "/ws?session=wh-hist&cols=80&rows=24", cookie2, h.origin)
		if err != nil {
			t.Fatalf("dialWS 2: %v", err)
		}
		defer conn2.CloseNow()

		// Wait until both clients are attached.
		deadline := time.Now().Add(5 * time.Second)
		for time.Now().Before(deadline) {
			out, err := h.runTmux(t, "list-clients", "-t", "=wh-hist", "-F", "#{client_pid}")
			if err == nil && len(strings.Fields(out)) == 2 {
				break
			}
			time.Sleep(20 * time.Millisecond)
		}

		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()

		// Wheel UP on conn1 -> conn1 gets {"t":"scrollback"}, conn2 does NOT, program gets 0 bytes.
		if err := conn1.Write(ctx, websocket.MessageText, []byte(`{"t":"wheel","dir":"up","n":3}`)); err != nil {
			t.Fatalf("write wheel up: %v", err)
		}
		wsWaitScrollback(t, conn1, 3*time.Second)
		// wsSyncPing fails if any unexpected text frame (such as scrollback) arrives before pong.
		wsSyncPing(t, conn2)
		waitExactLogBytes(t, logPath, nil)

		// Wheel DOWN on conn1 -> neither client gets scrollback, program gets 0 bytes.
		if err := conn1.Write(ctx, websocket.MessageText, []byte(`{"t":"wheel","dir":"down","n":2}`)); err != nil {
			t.Fatalf("write wheel down: %v", err)
		}
		wsSyncPing(t, conn1)
		wsSyncPing(t, conn2)
		waitExactLogBytes(t, logPath, nil)

		// Positive control: binary input still reaches the program.
		if err := conn1.Write(ctx, websocket.MessageBinary, []byte("K")); err != nil {
			t.Fatalf("write sentinel: %v", err)
		}
		waitExactLogBytes(t, logPath, []byte("K"))
	})

	t.Run("bash_without_history_up_and_down_noop", func(t *testing.T) {
		h := startShortTmuxServer(t, pw)
		cookie := h.loginCookie(t, pw)
		logPath := startHistoryLoggerSession(t, h, "wh-nohist", 0)

		conn, _, err := h.dialWS(t, "/ws?session=wh-nohist&cols=80&rows=24", cookie, h.origin)
		if err != nil {
			t.Fatalf("dialWS: %v", err)
		}
		defer conn.CloseNow()
		waitWSClientAttached(t, h, "wh-nohist")

		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		for _, msg := range []string{
			`{"t":"wheel","dir":"up","n":3}`,
			`{"t":"wheel","dir":"down","n":2}`,
		} {
			if err := conn.Write(ctx, websocket.MessageText, []byte(msg)); err != nil {
				t.Fatalf("write %s: %v", msg, err)
			}
		}
		wsSyncPing(t, conn)
		waitExactLogBytes(t, logPath, nil)
	})

	t.Run("mouse_sgr_forwards_and_no_scrollback", func(t *testing.T) {
		h := startShortTmuxServer(t, pw)
		cookie := h.loginCookie(t, pw)
		logPath := startRawLoggerSession(t, h, "wh-sgr", `\033[?1000h\033[?1006h`, 80, 24, "1 1 0")

		conn, _, err := h.dialWS(t, "/ws?session=wh-sgr&cols=80&rows=24", cookie, h.origin)
		if err != nil {
			t.Fatalf("dialWS: %v", err)
		}
		defer conn.CloseNow()
		waitWSClientAttached(t, h, "wh-sgr")

		pwW, pwH := queryPaneSize(t, h, "wh-sgr")
		x := pwW/2 + 1
		y := pwH/2 + 1

		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		if err := conn.Write(ctx, websocket.MessageText, []byte(`{"t":"wheel","dir":"up","n":2}`)); err != nil {
			t.Fatalf("write wheel up: %v", err)
		}
		if err := conn.Write(ctx, websocket.MessageText, []byte(`{"t":"wheel","dir":"down","n":1}`)); err != nil {
			t.Fatalf("write wheel down: %v", err)
		}
		// wsSyncPing guarantees no {"t":"scrollback"} arrived.
		wsSyncPing(t, conn)
		want := strings.Repeat(fmt.Sprintf("\x1b[<64;%d;%dM", x, y), 2) + fmt.Sprintf("\x1b[<65;%d;%dM", x, y)
		waitExactLogBytes(t, logPath, []byte(want))
	})

	t.Run("less_no_scrollback_and_unchanged", func(t *testing.T) {
		if _, err := exec.LookPath("less"); err != nil {
			t.Skip("less not installed")
		}
		h := startShortTmuxServer(t, pw)
		cookie := h.loginCookie(t, pw)

		sample := filepath.Join(t.TempDir(), "less.txt")
		var sb strings.Builder
		for i := 1; i <= 80; i++ {
			fmt.Fprintf(&sb, "LESS-ROW-%03d\n", i)
		}
		if err := os.WriteFile(sample, []byte(sb.String()), 0o600); err != nil {
			t.Fatal(err)
		}
		script := fmt.Sprintf(
			"for i in $(seq 1 60); do printf 'BG-HIST-%%03d\\n' \"$i\"; done; exec less %s",
			shellSingleQuote(sample),
		)
		h.mustRunTmux(t, "-f", "/dev/null", "new-session", "-d", "-s", "wh-less", "-x", "80", "-y", "24", "--", "bash", "-c", script)

		deadline := time.Now().Add(5 * time.Second)
		ready := false
		var lastState string
		for time.Now().Before(deadline) {
			out, err := h.runTmux(t, "display-message", "-p", "-t", "=wh-less:", "#{alternate_on} #{mouse_any_flag} #{pane_in_mode} #{history_size}")
			if err == nil {
				lastState = strings.TrimSpace(out)
				var alt, ma, mode, hs int
				if _, scanErr := fmt.Sscanf(lastState, "%d %d %d %d", &alt, &ma, &mode, &hs); scanErr == nil {
					if alt == 1 && ma == 0 && mode == 0 && hs > 0 {
						ready = true
						break
					}
				}
			}
			time.Sleep(25 * time.Millisecond)
		}
		if !ready {
			t.Fatalf("less did not reach alternate_on=1 mouse_any_flag=0 pane_in_mode=0 history_size>0 (last=%q)", lastState)
		}

		conn, _, err := h.dialWS(t, "/ws?session=wh-less&cols=80&rows=24", cookie, h.origin)
		if err != nil {
			t.Fatalf("dialWS: %v", err)
		}
		defer conn.CloseNow()
		waitWSClientAttached(t, h, "wh-less")

		stateAfterAttach := strings.TrimSpace(h.mustRunTmux(t, "display-message", "-p", "-t", "=wh-less:", "#{alternate_on} #{mouse_any_flag} #{pane_in_mode} #{history_size}"))
		var alt, ma, mode, hs int
		if _, err := fmt.Sscanf(stateAfterAttach, "%d %d %d %d", &alt, &ma, &mode, &hs); err != nil || alt != 1 || ma != 0 || mode != 0 || hs <= 0 {
			t.Fatalf("less pane state after attach = %q, want alternate_on=1 mouse_any_flag=0 pane_in_mode=0 history_size>0", stateAfterAttach)
		}

		beforeScreen := h.mustRunTmux(t, "capture-pane", "-p", "-t", "=wh-less:")
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		for _, msg := range []string{
			`{"t":"wheel","dir":"up","n":3}`,
			`{"t":"wheel","dir":"down","n":3}`,
		} {
			if err := conn.Write(ctx, websocket.MessageText, []byte(msg)); err != nil {
				t.Fatalf("write %s: %v", msg, err)
			}
		}
		wsSyncPing(t, conn)
		afterScreen := h.mustRunTmux(t, "capture-pane", "-p", "-t", "=wh-less:")
		if afterScreen != beforeScreen {
			t.Fatalf("less screen changed after wheel:\nbefore:\n%s\nafter:\n%s", beforeScreen, afterScreen)
		}
	})

	t.Run("tmux_copy_mode_with_history_no_scrollback_and_preserved", func(t *testing.T) {
		h := startShortTmuxServer(t, pw)
		cookie := h.loginCookie(t, pw)
		logPath := startHistoryLoggerSession(t, h, "wh-copy", 60)

		conn, _, err := h.dialWS(t, "/ws?session=wh-copy&cols=80&rows=24", cookie, h.origin)
		if err != nil {
			t.Fatalf("dialWS: %v", err)
		}
		defer conn.CloseNow()
		waitWSClientAttached(t, h, "wh-copy")

		h.mustRunTmux(t, "copy-mode", "-t", "=wh-copy:")
		if got := strings.TrimSpace(h.mustRunTmux(t, "display-message", "-p", "-t", "=wh-copy:", "#{pane_in_mode}")); got != "1" {
			t.Fatalf("pane_in_mode = %q, want 1", got)
		}

		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		for _, msg := range []string{
			`{"t":"wheel","dir":"up","n":3}`,
			`{"t":"wheel","dir":"down","n":2}`,
		} {
			if err := conn.Write(ctx, websocket.MessageText, []byte(msg)); err != nil {
				t.Fatalf("write %s: %v", msg, err)
			}
		}
		wsSyncPing(t, conn)
		waitExactLogBytes(t, logPath, nil)

		if got := strings.TrimSpace(h.mustRunTmux(t, "display-message", "-p", "-t", "=wh-copy:", "#{pane_in_mode}")); got != "1" {
			t.Fatalf("pane_in_mode after wheel = %q, want 1", got)
		}
	})
}

func startServerFakePi(t *testing.T, h *tmuxHarness, sessName, winchLog string) (sessID, tmuxID, winID string) {
	t.Helper()
	dir := t.TempDir()
	scriptPath := filepath.Join(dir, "fake_pi.sh")
	readyPath := filepath.Join(dir, "ready")

	script := `#!/usr/bin/env bash
set -u
READY="$1"
WINCH_LOG="$2"
spid=""
cleanup() { [ -n "$spid" ] && kill "$spid" 2>/dev/null || true; exit 0; }
trap cleanup HUP TERM INT EXIT
printf '\033[?1049h'
redraw() {
  local sz rows cols total footer avail start i printed pad inner
  sz=$(stty size 2>/dev/null || echo "24 80")
  rows=${sz%% *}
  cols=${sz#* }
  total=120
  footer=12
  avail=$((rows - footer))
  if [ "$avail" -lt 1 ]; then avail=1; fi
  start=$((total - avail + 1))
  if [ "$start" -lt 1 ]; then start=1; fi
  inner=$((cols - 1))
  if [ "$inner" -lt 1 ]; then inner=1; fi
  local out=$'\033[2J\033[H'
  for ((i = start; i <= total; i++)); do
    printf -v line "PI-TURN-%04d" "$i"
    printf -v row "%-*s│\r\n" "$inner" "$line"
    out+="$row"
  done
  printed=$((total - start + 1))
  pad=$((rows - footer - printed))
  printf -v blank "%-*s│\r\n" "$inner" ""
  for ((i = 0; i < pad; i++)); do
    out+="$blank"
  done
  for ((i = 1; i <= footer; i++)); do
    if [ "$i" -lt "$footer" ]; then
      printf -v row "PI-FOOTER-%02d\r\n" "$i"
    else
      printf -v row "PI-FOOTER-%02d" "$i"
    fi
    out+="$row"
  done
  printf '%s' "$out"
}
on_winch() {
  printf 'WINCH\n' >> "$WINCH_LOG"
  redraw
}
trap on_winch WINCH
redraw
: > "$READY"
while :; do
  sleep 60 &
  spid=$!
  wait "$spid" 2>/dev/null || true
done
`
	if err := os.WriteFile(scriptPath, []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}

	launch := fmt.Sprintf("exec -a pi bash %q %q %q", scriptPath, readyPath, winchLog)
	h.mustRunTmux(t, "-f", "/dev/null", "new-session", "-d", "-s", sessName, "-x", "80", "-y", "24", "--", "bash", "-c", launch)

	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if _, err := os.Stat(readyPath); err == nil {
			out, err := h.runTmux(t, "display-message", "-p", "-t", "="+sessName+":", "#{alternate_on}\t#{pane_current_command}\t#{session_id}\t#{session_created}\t#{window_id}")
			if err == nil {
				parts := strings.Split(strings.TrimRight(out, "\r\n"), "\t")
				if len(parts) == 5 && parts[0] == "1" && parts[1] == "pi" {
					return parts[2] + "-" + parts[3], parts[2], parts[4]
				}
			}
		}
		time.Sleep(25 * time.Millisecond)
	}
	t.Fatalf("fake pi session %q did not become ready", sessName)
	return "", "", ""
}

func TestPostSessionHistory(t *testing.T) {
	const pw = "correct-horse-battery"
	h := startTmuxTestServer(t, pw, 0)
	cookie := h.loginCookie(t, pw)

	winchLog := filepath.Join(t.TempDir(), "winch.log")
	sessID, tmuxID, winID := startServerFakePi(t, h, "old-pi", winchLog)

	// 1. 401 without login (with valid Origin).
	resp, _ := h.doRawAPI(t, http.MethodPost, "/api/sessions/old-pi/history?id="+url.QueryEscape(sessID), nil, h.origin, "")
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("POST history unauth status = %d, want 401", resp.StatusCode)
	}
	if got := resp.Header.Get("Content-Security-Policy"); got != wantCSP {
		t.Fatalf("POST history unauth CSP = %q, want %q", got, wantCSP)
	}

	// 2. 403 with wrong Origin (with valid login cookie).
	resp, _ = h.doRawAPI(t, http.MethodPost, "/api/sessions/old-pi/history?id="+url.QueryEscape(sessID), cookie, "https://evil.example.ts.net:8443", "")
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("POST history wrong Origin status = %d, want 403", resp.StatusCode)
	}
	if got := resp.Header.Get("Content-Security-Policy"); got != wantCSP {
		t.Fatalf("POST history wrong Origin CSP = %q, want %q", got, wantCSP)
	}

	// 3. 403 with missing Origin (with valid login cookie).
	resp, _ = h.doRawAPI(t, http.MethodPost, "/api/sessions/old-pi/history?id="+url.QueryEscape(sessID), cookie, "", "")
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("POST history missing Origin status = %d, want 403", resp.StatusCode)
	}

	// 4. 404 for unknown id (even when URL name exists).
	resp, _ = h.doAPI(t, http.MethodPost, "/api/sessions/old-pi/history?id=$9999-1", cookie, nil)
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("POST history unknown id status = %d, want 404", resp.StatusCode)
	}

	// 5. 404 for unknown name without id.
	resp, _ = h.doAPI(t, http.MethodPost, "/api/sessions/no-such-session/history", cookie, nil)
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("POST history unknown name status = %d, want 404", resp.StatusCode)
	}

	// 6. GET .../history NEVER changes window size even on fake Pi.
	getResp, getBody := h.doAPI(t, http.MethodGet, "/api/sessions/old-pi/history", cookie, nil)
	if getResp.StatusCode != http.StatusOK {
		t.Fatalf("GET history status = %d, want 200", getResp.StatusCode)
	}
	if strings.Contains(string(getBody), "PI-TURN-0001") {
		t.Fatalf("GET history unexpectedly expanded fake Pi window")
	}
	time.Sleep(100 * time.Millisecond)
	if data, err := os.ReadFile(winchLog); err == nil && len(data) > 0 {
		t.Fatalf("GET history triggered SIGWINCH on fake Pi: %q", data)
	}

	// 7. Rename directly in tmux, then POST with id while URL still has the old name -> 200 text/plain with full history.
	h.mustRunTmux(t, "rename-session", "-t", tmuxID, "renamed-pi")

	beforeSize := strings.TrimSpace(h.mustRunTmux(t, "display-message", "-p", "-t", winID, "#{window_width} #{window_height} #{@wt_hist}"))
	beforeWS := strings.TrimSpace(h.mustRunTmux(t, "show-options", "-wqv", "-t", winID, "window-size"))

	postResp, postBody := h.doAPI(t, http.MethodPost, "/api/sessions/old-pi/history?id="+url.QueryEscape(sessID), cookie, nil)
	if postResp.StatusCode != http.StatusOK {
		t.Fatalf("POST history after tmux rename status = %d body=%q, want 200", postResp.StatusCode, postBody)
	}
	for _, hdr := range []string{"Content-Type", "Cache-Control", "Content-Security-Policy", "X-Content-Type-Options"} {
		if postResp.Header.Get(hdr) != getResp.Header.Get(hdr) {
			t.Errorf("POST header %s = %q, want %q (same as GET)", hdr, postResp.Header.Get(hdr), getResp.Header.Get(hdr))
		}
	}
	if !strings.Contains(string(postBody), "PI-TURN-0001") || !strings.Contains(string(postBody), "PI-TURN-0120") {
		t.Fatalf("POST history missing expected full Pi turns (len=%d)", len(postBody))
	}
	if strings.Contains(string(postBody), "│") {
		t.Fatalf("POST history did not strip scrollbar")
	}

	afterSize := strings.TrimSpace(h.mustRunTmux(t, "display-message", "-p", "-t", winID, "#{window_width} #{window_height} #{@wt_hist}"))
	afterWS := strings.TrimSpace(h.mustRunTmux(t, "show-options", "-wqv", "-t", winID, "window-size"))
	if afterSize != beforeSize || afterWS != beforeWS {
		t.Fatalf("window not restored after POST history: before=(%q,%q) after=(%q,%q)", beforeSize, beforeWS, afterSize, afterWS)
	}

	// 8. POST without id looks up by current name.
	postByNameResp, postByNameBody := h.doAPI(t, http.MethodPost, "/api/sessions/renamed-pi/history", cookie, nil)
	if postByNameResp.StatusCode != http.StatusOK {
		t.Fatalf("POST history by name status = %d body=%q, want 200", postByNameResp.StatusCode, postByNameBody)
	}
	if !strings.Contains(string(postByNameBody), "PI-TURN-0001") {
		t.Fatalf("POST history by name missing PI-TURN-0001")
	}
}
