package tmux

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func isolatedClient(t *testing.T) (*Client, string, string) {
	t.Helper()
	tmpDir, err := os.MkdirTemp("", "wt-tmux-*")
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv("TMUX_TMPDIR", tmpDir)

	var b [8]byte
	if _, err := rand.Read(b[:]); err != nil {
		t.Fatal(err)
	}
	sock := "wt-test-" + hex.EncodeToString(b[:])

	t.Cleanup(func() {
		cmd := exec.Command("tmux", "-L", sock, "kill-server")
		cmd.Env = cleanEnv("TMUX_TMPDIR=" + tmpDir)
		_ = cmd.Run()
		_ = os.RemoveAll(tmpDir)
	})
	return &Client{Socket: sock}, sock, tmpDir
}

func runTmuxTest(t *testing.T, sock, tmpDir string, args ...string) string {
	t.Helper()
	full := append([]string{"-L", sock, "-u"}, args...)
	cmd := exec.Command("tmux", full...)
	cmd.Env = cleanEnv("TMUX_TMPDIR=" + tmpDir)
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("tmux %v failed: %v\n%s", full, err, out)
	}
	return string(out)
}

type windowSnapshot struct {
	width      string
	height     string
	windowSize string
	wtHist     string
}

func snapshotWindow(t *testing.T, sock, tmpDir, windowID string) windowSnapshot {
	t.Helper()
	meta := strings.TrimRight(runTmuxTest(t, sock, tmpDir,
		"display-message", "-p", "-t", windowID,
		"#{window_width}\t#{window_height}\t#{@wt_hist}",
	), "\r\n")
	parts := strings.Split(meta, "\t")
	if len(parts) != 3 {
		t.Fatalf("unexpected window meta %q", meta)
	}
	ws := strings.TrimRight(runTmuxTest(t, sock, tmpDir,
		"show-options", "-wqv", "-t", windowID, "window-size",
	), "\r\n")
	return windowSnapshot{
		width:      parts[0],
		height:     parts[1],
		windowSize: ws,
		wtHist:     parts[2],
	}
}

func writeFakePiScript(t *testing.T, mode string) string {
	t.Helper()
	dir := t.TempDir()
	path := filepath.Join(dir, "fake_pi.sh")

	var script string
	switch mode {
	case "normal":
		script = `#!/usr/bin/env bash
set -u
READY="$1"
WINCH_LOG="${2:-}"
spid=""
cleanup() { [ -n "$spid" ] && kill "$spid" 2>/dev/null || true; exit 0; }
trap cleanup HUP TERM INT EXIT
printf '\033[?1049h'
redraw() {
  local sz rows cols total footer avail start i printed pad
  sz=$(stty size 2>/dev/null || echo "24 80")
  rows=${sz%% *}
  cols=${sz#* }
  total=150
  footer=12
  avail=$((rows - footer))
  if [ "$avail" -lt 1 ]; then avail=1; fi
  start=$((total - avail + 1))
  if [ "$start" -lt 1 ]; then start=1; fi
  local inner=$((cols - 1))
  if [ "$inner" -lt 1 ]; then inner=1; fi
  local out=$'\033[2J\033[H'
  for ((i = start; i <= total; i++)); do
    printf -v line "TURN-%04d content" "$i"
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
      printf -v row "FOOTER-%02d\r\n" "$i"
    else
      printf -v row "FOOTER-%02d" "$i"
    fi
    out+="$row"
  done
  printf '%s' "$out"
}
on_winch() {
  if [ -n "$WINCH_LOG" ]; then
    printf 'WINCH\n' >> "$WINCH_LOG"
  fi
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
	case "static_no_redraw":
		script = `#!/usr/bin/env bash
set -u
READY="$1"
spid=""
cleanup() { [ -n "$spid" ] && kill "$spid" 2>/dev/null || true; exit 0; }
trap cleanup HUP TERM INT EXIT
trap '' WINCH
printf '\033[?1049h\033[2J\033[H'
for i in $(seq 1 24); do
  if [ "$i" -lt 24 ]; then
    printf 'STATIC-LINE-%02d\r\n' "$i"
  else
    printf 'STATIC-LINE-%02d' "$i"
  fi
done
: > "$READY"
while :; do
  sleep 60 &
  spid=$!
  wait "$spid" 2>/dev/null || true
done
`
	case "unstable_tall":
		script = `#!/usr/bin/env bash
set -u
READY="$1"
printf '\033[?1049h\033[2J\033[H'
for i in $(seq 1 24); do
  if [ "$i" -lt 24 ]; then
    printf 'BASE-LINE-%02d\r\n' "$i"
  else
    printf 'BASE-LINE-%02d' "$i"
  fi
done
: > "$READY"
tick=0
while :; do
  sz=$(stty size 2>/dev/null || echo "24 80")
  rows=${sz%% *}
  if [ "$rows" -gt 50 ]; then
    tick=$((tick + 1))
    printf '\033[1;1H\033[2KTICK-%d\033[%d;1HFOOTER-ACTIVE' "$tick" "$rows"
  fi
  sleep 0.015
done
`
	case "non_pi_fullscreen":
		script = `#!/usr/bin/env bash
set -u
READY="$1"
WINCH_LOG="$2"
spid=""
cleanup() { [ -n "$spid" ] && kill "$spid" 2>/dev/null || true; exit 0; }
trap cleanup HUP TERM INT EXIT
on_winch() { printf 'WINCH\n' >> "$WINCH_LOG"; }
trap on_winch WINCH
printf '\033[?1049h\033[2J\033[HNON-PI-FULLSCREEN'
: > "$READY"
while :; do
  sleep 60 &
  spid=$!
  wait "$spid" 2>/dev/null || true
done
`
	default:
		t.Fatalf("unknown fake pi mode %q", mode)
	}

	if err := os.WriteFile(path, []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
	return path
}

func startFakePiSession(t *testing.T, c *Client, sock, tmpDir, name, mode, winchLog string) (Session, string) {
	t.Helper()
	scriptPath := writeFakePiScript(t, mode)
	readyPath := filepath.Join(t.TempDir(), "ready")

	var launch string
	wantCmd := "pi"
	if mode == "non_pi_fullscreen" {
		launch = fmt.Sprintf("exec bash %q %q %q", scriptPath, readyPath, winchLog)
		wantCmd = "bash"
	} else {
		launch = fmt.Sprintf("exec -a pi bash %q %q %q", scriptPath, readyPath, winchLog)
	}

	runTmuxTest(t, sock, tmpDir, "-f", "/dev/null", "new-session", "-d", "-s", name, "-x", "80", "-y", "24", "--", "bash", "-c", launch)

	sess, ok, err := c.Find(name)
	if err != nil || !ok {
		t.Fatalf("Find(%q) = (%+v, %v, %v)", name, sess, ok, err)
	}

	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if _, err := os.Stat(readyPath); err == nil {
			out := strings.TrimRight(runTmuxTest(t, sock, tmpDir,
				"display-message", "-p", "-t", sess.TmuxID+":",
				"#{alternate_on}\t#{pane_current_command}\t#{window_id}",
			), "\r\n")
			parts := strings.Split(out, "\t")
			if len(parts) == 3 && parts[0] == "1" && parts[1] == wantCmd {
				return sess, parts[2]
			}
		}
		time.Sleep(25 * time.Millisecond)
	}
	t.Fatalf("session %q did not become ready with alternate_on=1 cmd=%s", name, wantCmd)
	return Session{}, ""
}

func TestCleanTall(t *testing.T) {
	t.Run("scrollbar_removed_at_90_percent_and_keeps_lines_after_break", func(t *testing.T) {
		var rows []string
		// 18 of 20 rows (90%) consecutively end with │, ┃, or █.
		for i := 0; i < 6; i++ {
			rows = append(rows, fmt.Sprintf("light-%d   │", i))
			rows = append(rows, fmt.Sprintf("heavy-%d   ┃", i))
			rows = append(rows, fmt.Sprintf("block-%d   █", i))
		}
		// Row 18 breaks the consecutive run; row 19 ends in │ and must be kept.
		rows = append(rows, "status bar   ")
		rows = append(rows, "footer box │")

		got := cleanTall(strings.Join(rows, "\n")+"\n", 24)
		gotLines := strings.Split(strings.TrimSuffix(got, "\n"), "\n")
		if len(gotLines) != 20 {
			t.Fatalf("len(gotLines) = %d, want 20", len(gotLines))
		}
		for i := 0; i < 18; i++ {
			if strings.HasSuffix(gotLines[i], "│") || strings.HasSuffix(gotLines[i], "┃") || strings.HasSuffix(gotLines[i], "█") {
				t.Errorf("row %d still has scrollbar: %q", i, gotLines[i])
			}
			if strings.HasSuffix(gotLines[i], " ") {
				t.Errorf("row %d still has trailing space: %q", i, gotLines[i])
			}
		}
		if gotLines[18] != "status bar" {
			t.Errorf("row 18 = %q, want %q", gotLines[18], "status bar")
		}
		if gotLines[19] != "footer box │" {
			t.Errorf("row 19 = %q, want %q (must keep │ after break)", gotLines[19], "footer box │")
		}
	})

	t.Run("table_borders_and_box_text_kept_below_90_percent", func(t *testing.T) {
		rows := []string{
			"┌────────┐",
			"│ row 1  │",
			"│ row 2  │",
			"│ row 3  │",
			"│ row 4  │",
			"│ row 5  │",
			"│ row 6  │",
			"│ row 7  │",
			"│ row 8  │",
			"└────────┘",
		}
		in := strings.Join(rows, "\n") + "\n"
		got := cleanTall(in, 24)
		if got != in {
			t.Fatalf("cleanTall modified box/table below 90%%:\ngot:\n%s\nwant:\n%s", got, in)
		}

		// Even when rows 0..7 (80%) start with │ at the end, <90% must keep all.
		rows80 := []string{
			"│ a │", "│ b │", "│ c │", "│ d │",
			"│ e │", "│ f │", "│ g │", "│ h │",
			"plain 1", "plain 2",
		}
		in80 := strings.Join(rows80, "\n") + "\n"
		if got80 := cleanTall(in80, 24); got80 != in80 {
			t.Fatalf("cleanTall stripped at 80%%:\ngot:\n%s\nwant:\n%s", got80, in80)
		}
	})

	t.Run("blank_runs_collapsed_above_h_and_preserved_at_or_below_h", func(t *testing.T) {
		rows := []string{
			"top   ",
			"   ", "", "", // 3 blanks == h -> keep all 3
			"mid",
			" ", "", "  ", "", // 4 blanks > h -> collapse to 1
			"bot",
		}
		got := cleanTall(strings.Join(rows, "\n")+"\n", 3)
		want := "top\n\n\n\nmid\n\nbot\n"
		if got != want {
			t.Fatalf("cleanTall blank runs = %q, want %q", got, want)
		}

		// Short Pi conversation in 2000 rows: 4 text + 1993 scrollbar-only blanks + 3 footer -> 8 rows.
		var piRows []string
		for i := 0; i < 4; i++ {
			piRows = append(piRows, fmt.Sprintf("msg %d   │", i))
		}
		for i := 0; i < 1993; i++ {
			piRows = append(piRows, "        │")
		}
		piRows = append(piRows, "footer 1", "footer 2", "footer 3")
		cleaned := cleanTall(strings.Join(piRows, "\n")+"\n", 23)
		cleanedLines := strings.Split(strings.TrimSuffix(cleaned, "\n"), "\n")
		if len(cleanedLines) != 8 {
			t.Fatalf("short Pi cleaned lines = %d, want 8 (%q)", len(cleanedLines), cleanedLines)
		}
	})

	t.Run("wide_characters_with_and_without_scrollbar", func(t *testing.T) {
		rows := make([]string, 10)
		for i := 0; i < 9; i++ {
			rows[i] = fmt.Sprintf("中文測試 🚀 第%d行   │", i)
		}
		rows[9] = "底部狀態 🎉   "

		got := cleanTall(strings.Join(rows, "\n")+"\n", 24)
		gotLines := strings.Split(strings.TrimSuffix(got, "\n"), "\n")
		if gotLines[0] != "中文測試 🚀 第0行" {
			t.Fatalf("wide row 0 = %q, want %q", gotLines[0], "中文測試 🚀 第0行")
		}
		if gotLines[9] != "底部狀態 🎉" {
			t.Fatalf("wide row 9 = %q, want %q", gotLines[9], "底部狀態 🎉")
		}

		// Without scrollbar (below 90%): wide characters and trailing box rune stay intact.
		noBar := "中文框線 │\n一般文字 🚀   \n"
		if gotNoBar := cleanTall(noBar, 24); gotNoBar != "中文框線 │\n一般文字 🚀\n" {
			t.Fatalf("wide without scrollbar = %q", gotNoBar)
		}
	})

	t.Run("empty_input", func(t *testing.T) {
		if got := cleanTall("", 24); got != "" {
			t.Fatalf("cleanTall(\"\") = %q, want \"\"", got)
		}
	})
}

func TestFullHistory_FakePi(t *testing.T) {
	for _, ws := range []string{"", "largest"} {
		name := "window_size_empty"
		if ws != "" {
			name = "window_size_" + ws
		}
		t.Run(name, func(t *testing.T) {
			c, sock, tmpDir := isolatedClient(t)
			sess, winID := startFakePiSession(t, c, sock, tmpDir, "fpi", "normal", "")
			if ws != "" {
				runTmuxTest(t, sock, tmpDir, "set-option", "-w", "-t", winID, "window-size", ws)
			}

			// Normal History at height 24 must NOT contain early line TURN-0001.
			plain, err := c.History(sess.TmuxID)
			if err != nil {
				t.Fatalf("History: %v", err)
			}
			if strings.Contains(plain, "TURN-0001") {
				t.Fatalf("normal History unexpectedly already contains TURN-0001")
			}

			before := snapshotWindow(t, sock, tmpDir, winID)
			if before.windowSize != ws || before.wtHist != "" {
				t.Fatalf("unexpected initial snapshot: %+v", before)
			}

			got, err := c.FullHistory(context.Background(), sess.TmuxID)
			if err != nil {
				t.Fatalf("FullHistory: %v", err)
			}

			for _, want := range []string{"TURN-0001 content", "TURN-0075 content", "TURN-0150 content", "FOOTER-12"} {
				if !strings.Contains(got, want) {
					t.Fatalf("FullHistory missing %q (len=%d)", want, len(got))
				}
			}
			if strings.Contains(got, "│") {
				t.Fatalf("FullHistory still contains scrollbar rune │")
			}

			after := snapshotWindow(t, sock, tmpDir, winID)
			if after != before {
				t.Fatalf("window state changed: before=%+v after=%+v", before, after)
			}
		})
	}
}

func TestFullHistory_Timeout(t *testing.T) {
	t.Run("static_never_draws_footer_returns_normal_history", func(t *testing.T) {
		c, sock, tmpDir := isolatedClient(t)
		c.histReadLimit = 250 * time.Millisecond

		sess, winID := startFakePiSession(t, c, sock, tmpDir, "fpi-timeout", "static_no_redraw", "")
		before := snapshotWindow(t, sock, tmpDir, winID)

		wantNormal, err := c.History(sess.TmuxID)
		if err != nil {
			t.Fatalf("History: %v", err)
		}

		got, err := c.FullHistory(context.Background(), sess.TmuxID)
		if err != nil {
			t.Fatalf("FullHistory: %v", err)
		}
		if got != wantNormal {
			t.Fatalf("timeout FullHistory != normal History\ngot:  %q\nwant: %q", got, wantNormal)
		}

		after := snapshotWindow(t, sock, tmpDir, winID)
		if after != before {
			t.Fatalf("window not restored after timeout: before=%+v after=%+v", before, after)
		}
	})

	t.Run("unstable_top_times_out_and_restores", func(t *testing.T) {
		c, sock, tmpDir := isolatedClient(t)
		c.histReadLimit = 250 * time.Millisecond

		sess, winID := startFakePiSession(t, c, sock, tmpDir, "fpi-unstable", "unstable_tall", "")
		runTmuxTest(t, sock, tmpDir, "set-option", "-w", "-t", winID, "window-size", "largest")
		before := snapshotWindow(t, sock, tmpDir, winID)

		got, err := c.FullHistory(context.Background(), sess.TmuxID)
		if err != nil {
			t.Fatalf("FullHistory: %v", err)
		}
		if got == "" {
			t.Fatalf("expected non-empty fallback History")
		}

		after := snapshotWindow(t, sock, tmpDir, winID)
		if after != before {
			t.Fatalf("window not restored after unstable timeout: before=%+v after=%+v", before, after)
		}
	})
}

func TestFullHistory_TimerRestoreOnServiceGone(t *testing.T) {
	for _, ws := range []string{"", "largest"} {
		name := "timer_restores_window_size_empty"
		if ws != "" {
			name = "timer_restores_window_size_" + ws
		}
		t.Run(name, func(t *testing.T) {
			c, sock, tmpDir := isolatedClient(t)
			c.histTimerSec = 1

			sess, winID := startFakePiSession(t, c, sock, tmpDir, "fpi-gone", "normal", "")
			if ws != "" {
				runTmuxTest(t, sock, tmpDir, "set-option", "-w", "-t", winID, "window-size", ws)
			}
			before := snapshotWindow(t, sock, tmpDir, winID)

			info, eligible, err := c.inspectTall(context.Background(), sess.TmuxID)
			if err != nil || !eligible {
				t.Fatalf("inspectTall = (%+v, %v, %v), want eligible", info, eligible, err)
			}
			token := "deadbeef01020304"
			restoreCmd := buildRestoreCmd(info.windowID, info.width, info.height, info.windowSize)

			// Run beginTall WITHOUT calling restoreTall (simulating service death).
			if err := c.beginTall(context.Background(), info, token, restoreCmd); err != nil {
				t.Fatalf("beginTall: %v", err)
			}

			mid := snapshotWindow(t, sock, tmpDir, winID)
			if mid.height != "2000" || mid.wtHist != token {
				t.Fatalf("immediately after beginTall = %+v, want height=2000 @wt_hist=%s", mid, token)
			}

			// Wait for the tmux timer alone to restore everything.
			deadline := time.Now().Add(4 * time.Second)
			var after windowSnapshot
			for time.Now().Before(deadline) {
				after = snapshotWindow(t, sock, tmpDir, winID)
				if after == before {
					return
				}
				time.Sleep(50 * time.Millisecond)
			}
			t.Fatalf("tmux timer did not restore window: before=%+v after=%+v", before, after)
		})
	}

	t.Run("old_timer_with_different_token_does_not_restore_newer_read", func(t *testing.T) {
		c, sock, tmpDir := isolatedClient(t)
		sess, winID := startFakePiSession(t, c, sock, tmpDir, "fpi-token", "normal", "")
		before := snapshotWindow(t, sock, tmpDir, winID)

		info, eligible, err := c.inspectTall(context.Background(), sess.TmuxID)
		if err != nil || !eligible {
			t.Fatalf("inspectTall = (%+v, %v, %v), want eligible", info, eligible, err)
		}
		restoreCmd := buildRestoreCmd(info.windowID, info.width, info.height, info.windowSize)

		// First read arms a 1-second timer with token1.
		c.histTimerSec = 1
		token1 := "1111111111111111"
		if err := c.beginTall(context.Background(), info, token1, restoreCmd); err != nil {
			t.Fatalf("beginTall 1: %v", err)
		}

		// Newer read supersedes @wt_hist with token2 and a longer timer.
		c.histTimerSec = 10
		token2 := "2222222222222222"
		if err := c.beginTall(context.Background(), info, token2, restoreCmd); err != nil {
			t.Fatalf("beginTall 2: %v", err)
		}

		// Wait past token1's 1-second timer.
		time.Sleep(1500 * time.Millisecond)

		stillTall := snapshotWindow(t, sock, tmpDir, winID)
		if stillTall.height != "2000" || stillTall.wtHist != token2 {
			t.Fatalf("old timer interfered with newer read: got %+v, want height=2000 @wt_hist=%s", stillTall, token2)
		}

		// Clean restore with token2 restores everything.
		c.restoreTall(info.windowID, token2, restoreCmd)
		after := snapshotWindow(t, sock, tmpDir, winID)
		if after != before {
			t.Fatalf("restoreTall(token2) failed: before=%+v after=%+v", before, after)
		}
	})
}

func TestFullHistory_ConcurrentAndCancelled(t *testing.T) {
	t.Run("two_concurrent_requests_both_succeed_and_restore", func(t *testing.T) {
		c, sock, tmpDir := isolatedClient(t)
		sess, winID := startFakePiSession(t, c, sock, tmpDir, "fpi-conc", "normal", "")
		before := snapshotWindow(t, sock, tmpDir, winID)

		var wg sync.WaitGroup
		results := make([]string, 2)
		errs := make([]error, 2)
		for i := range 2 {
			wg.Add(1)
			go func(idx int) {
				defer wg.Done()
				results[idx], errs[idx] = c.FullHistory(context.Background(), sess.TmuxID)
			}(i)
		}
		wg.Wait()

		for i := range 2 {
			if errs[i] != nil {
				t.Fatalf("concurrent FullHistory[%d] err = %v", i, errs[i])
			}
			if !strings.Contains(results[i], "TURN-0001 content") || !strings.Contains(results[i], "TURN-0150 content") {
				t.Fatalf("concurrent FullHistory[%d] missing expected turns (len=%d)", i, len(results[i]))
			}
		}

		after := snapshotWindow(t, sock, tmpDir, winID)
		if after != before {
			t.Fatalf("window state changed after concurrent requests: before=%+v after=%+v", before, after)
		}
	})

	t.Run("cancelled_while_waiting_on_mutex_does_nothing", func(t *testing.T) {
		c, sock, tmpDir := isolatedClient(t)
		winchLog := filepath.Join(t.TempDir(), "winch.log")
		sess, winID := startFakePiSession(t, c, sock, tmpDir, "fpi-wait-cancel", "normal", winchLog)
		before := snapshotWindow(t, sock, tmpDir, winID)

		// Hold histMu while a queued caller's context is cancelled.
		c.histMu.Lock()
		ctx, cancel := context.WithCancel(context.Background())
		done := make(chan error, 1)
		go func() {
			_, err := c.FullHistory(ctx, sess.TmuxID)
			done <- err
		}()
		time.Sleep(50 * time.Millisecond)
		cancel()
		c.histMu.Unlock()

		select {
		case err := <-done:
			if !errors.Is(err, context.Canceled) {
				t.Fatalf("cancelled waiter err = %v, want context.Canceled", err)
			}
		case <-time.After(5 * time.Second):
			t.Fatal("cancelled waiter did not return")
		}

		if data, err := os.ReadFile(winchLog); err == nil && len(data) > 0 {
			t.Fatalf("cancelled waiter triggered SIGWINCH: %q", data)
		}
		if after := snapshotWindow(t, sock, tmpDir, winID); after != before {
			t.Fatalf("window state changed: before=%+v after=%+v", before, after)
		}
	})

	t.Run("cancelled_mid_capture_restores_everything", func(t *testing.T) {
		c, sock, tmpDir := isolatedClient(t)
		c.histReadLimit = 5 * time.Second

		sess, winID := startFakePiSession(t, c, sock, tmpDir, "fpi-mid-cancel", "static_no_redraw", "")
		runTmuxTest(t, sock, tmpDir, "set-option", "-w", "-t", winID, "window-size", "largest")
		before := snapshotWindow(t, sock, tmpDir, winID)

		ctx, cancel := context.WithCancel(context.Background())
		done := make(chan error, 1)
		go func() {
			_, err := c.FullHistory(ctx, sess.TmuxID)
			done <- err
		}()

		// Wait until resize-window has actually taken effect before cancelling.
		deadline := time.Now().Add(3 * time.Second)
		sawTall := false
		for time.Now().Before(deadline) {
			if snap := snapshotWindow(t, sock, tmpDir, winID); snap.height == "2000" {
				sawTall = true
				break
			}
			time.Sleep(15 * time.Millisecond)
		}
		if !sawTall {
			cancel()
			t.Fatal("window never reached height 2000 before cancel")
		}
		cancel()

		select {
		case err := <-done:
			if !errors.Is(err, context.Canceled) {
				t.Fatalf("mid-capture cancel err = %v, want context.Canceled", err)
			}
		case <-time.After(5 * time.Second):
			t.Fatal("mid-capture cancelled FullHistory did not return")
		}

		after := snapshotWindow(t, sock, tmpDir, winID)
		if after != before {
			t.Fatalf("window not restored after mid-capture cancel: before=%+v after=%+v", before, after)
		}
	})
}

func TestFullHistory_NonPiNeverResizes(t *testing.T) {
	t.Run("fullscreen_program_not_called_pi_receives_no_sigwinch", func(t *testing.T) {
		c, sock, tmpDir := isolatedClient(t)
		winchLog := filepath.Join(t.TempDir(), "winch.log")
		sess, winID := startFakePiSession(t, c, sock, tmpDir, "nonpi", "non_pi_fullscreen", winchLog)
		before := snapshotWindow(t, sock, tmpDir, winID)

		got, err := c.FullHistory(context.Background(), sess.TmuxID)
		if err != nil {
			t.Fatalf("FullHistory(nonpi): %v", err)
		}
		if !strings.Contains(got, "NON-PI-FULLSCREEN") {
			t.Fatalf("FullHistory(nonpi) = %q, want NON-PI-FULLSCREEN", got)
		}
		time.Sleep(100 * time.Millisecond)
		if data, err := os.ReadFile(winchLog); err == nil && len(data) > 0 {
			t.Fatalf("non-pi full-screen program received SIGWINCH: %q", data)
		}
		if after := snapshotWindow(t, sock, tmpDir, winID); after != before {
			t.Fatalf("window changed for non-pi: before=%+v after=%+v", before, after)
		}
	})

	pollSizeDuringFullHistory := func(t *testing.T, c *Client, sock, tmpDir, tmuxID, winID string) string {
		t.Helper()
		before := snapshotWindow(t, sock, tmpDir, winID)
		var changed atomic.Bool
		stop := make(chan struct{})
		done := make(chan struct{})
		go func() {
			defer close(done)
			for {
				select {
				case <-stop:
					return
				default:
					cmd := exec.Command("tmux", "-L", sock, "-u", "display-message", "-p", "-t", winID, "#{window_width} #{window_height}")
					cmd.Env = cleanEnv("TMUX_TMPDIR=" + tmpDir)
					if out, err := cmd.Output(); err == nil {
						if strings.TrimSpace(string(out)) != before.width+" "+before.height {
							changed.Store(true)
						}
					}
					time.Sleep(5 * time.Millisecond)
				}
			}
		}()

		got, err := c.FullHistory(context.Background(), tmuxID)
		close(stop)
		<-done
		if err != nil {
			t.Fatalf("FullHistory: %v", err)
		}
		if changed.Load() {
			t.Fatalf("window size changed during FullHistory")
		}
		if after := snapshotWindow(t, sock, tmpDir, winID); after != before {
			t.Fatalf("window snapshot changed: before=%+v after=%+v", before, after)
		}
		return got
	}

	t.Run("less_never_resizes", func(t *testing.T) {
		if _, err := exec.LookPath("less"); err != nil {
			t.Skip("less not installed")
		}
		c, sock, tmpDir := isolatedClient(t)
		samplePath := filepath.Join(t.TempDir(), "sample.txt")
		var sb strings.Builder
		for i := 1; i <= 60; i++ {
			fmt.Fprintf(&sb, "LESS-LINE-%03d\n", i)
		}
		if err := os.WriteFile(samplePath, []byte(sb.String()), 0o600); err != nil {
			t.Fatal(err)
		}

		runTmuxTest(t, sock, tmpDir, "-f", "/dev/null", "new-session", "-d", "-s", "less-s", "-x", "80", "-y", "24", "--", "less", samplePath)
		sess, ok, err := c.Find("less-s")
		if err != nil || !ok {
			t.Fatalf("Find(less-s) = (%+v, %v, %v)", sess, ok, err)
		}

		var winID string
		deadline := time.Now().Add(5 * time.Second)
		for time.Now().Before(deadline) {
			out := strings.TrimRight(runTmuxTest(t, sock, tmpDir,
				"display-message", "-p", "-t", sess.TmuxID+":",
				"#{alternate_on}\t#{pane_current_command}\t#{window_id}",
			), "\r\n")
			parts := strings.Split(out, "\t")
			if len(parts) == 3 && parts[0] == "1" && parts[1] == "less" {
				winID = parts[2]
				break
			}
			time.Sleep(25 * time.Millisecond)
		}
		if winID == "" {
			t.Fatal("less did not enter alternate screen")
		}

		got := pollSizeDuringFullHistory(t, c, sock, tmpDir, sess.TmuxID, winID)
		if !strings.Contains(got, "LESS-LINE-001") {
			t.Fatalf("FullHistory(less) missing LESS-LINE-001: %q", got)
		}
	})

	t.Run("vim_never_resizes", func(t *testing.T) {
		if _, err := exec.LookPath("vim"); err != nil {
			t.Skip("vim not installed")
		}
		c, sock, tmpDir := isolatedClient(t)
		samplePath := filepath.Join(t.TempDir(), "vim.txt")
		if err := os.WriteFile(samplePath, []byte("VIM-CONTENT-LINE\n"), 0o600); err != nil {
			t.Fatal(err)
		}

		runTmuxTest(t, sock, tmpDir, "-f", "/dev/null", "new-session", "-d", "-s", "vim-s", "-x", "80", "-y", "24", "--", "vim", "-u", "NONE", "-N", samplePath)
		sess, ok, err := c.Find("vim-s")
		if err != nil || !ok {
			t.Fatalf("Find(vim-s) = (%+v, %v, %v)", sess, ok, err)
		}

		var winID string
		deadline := time.Now().Add(5 * time.Second)
		for time.Now().Before(deadline) {
			out := strings.TrimRight(runTmuxTest(t, sock, tmpDir,
				"display-message", "-p", "-t", sess.TmuxID+":",
				"#{alternate_on}\t#{pane_current_command}\t#{window_id}",
			), "\r\n")
			parts := strings.Split(out, "\t")
			if len(parts) == 3 && parts[0] == "1" && parts[1] == "vim" {
				winID = parts[2]
				break
			}
			time.Sleep(25 * time.Millisecond)
		}
		if winID == "" {
			t.Fatal("vim did not enter alternate screen")
		}

		got := pollSizeDuringFullHistory(t, c, sock, tmpDir, sess.TmuxID, winID)
		if !strings.Contains(got, "VIM-CONTENT-LINE") {
			t.Fatalf("FullHistory(vim) missing VIM-CONTENT-LINE: %q", got)
		}
	})

	t.Run("missing_session_returns_ErrNotFound", func(t *testing.T) {
		c, sock, tmpDir := isolatedClient(t)
		runTmuxTest(t, sock, tmpDir, "-f", "/dev/null", "new-session", "-d", "-s", "other")
		if _, err := c.FullHistory(context.Background(), "$9999"); !errors.Is(err, ErrNotFound) {
			t.Fatalf("FullHistory($9999) err = %v, want ErrNotFound", err)
		}
	})

	t.Run("pi_split_pane_copy_mode_or_busy_wt_hist_never_resizes", func(t *testing.T) {
		c, sock, tmpDir := isolatedClient(t)
		winchLog := filepath.Join(t.TempDir(), "winch.log")
		sess, winID := startFakePiSession(t, c, sock, tmpDir, "pi-guards", "normal", winchLog)
		before := snapshotWindow(t, sock, tmpDir, winID)

		// Guard 1: @wt_hist already set (another process reading).
		runTmuxTest(t, sock, tmpDir, "set-option", "-w", "-t", winID, "@wt_hist", "other-token")
		if _, err := c.FullHistory(context.Background(), sess.TmuxID); err != nil {
			t.Fatalf("FullHistory with @wt_hist set: %v", err)
		}
		if got := snapshotWindow(t, sock, tmpDir, winID); got.wtHist != "other-token" || got.height != before.height {
			t.Fatalf("@wt_hist or height disturbed: got=%+v before=%+v", got, before)
		}
		runTmuxTest(t, sock, tmpDir, "set-option", "-wu", "-t", winID, "@wt_hist")

		// Guard 2: pane in tmux copy-mode.
		runTmuxTest(t, sock, tmpDir, "copy-mode", "-t", sess.TmuxID+":")
		if _, err := c.FullHistory(context.Background(), sess.TmuxID); err != nil {
			t.Fatalf("FullHistory in copy-mode: %v", err)
		}
		if got := snapshotWindow(t, sock, tmpDir, winID); got != before {
			t.Fatalf("window changed in copy-mode: got=%+v before=%+v", got, before)
		}
		runTmuxTest(t, sock, tmpDir, "send-keys", "-t", sess.TmuxID+":", "-X", "cancel")

		// Guard 3: window has more than one pane.
		runTmuxTest(t, sock, tmpDir, "split-window", "-d", "-t", sess.TmuxID+":")
		// Wait briefly for split SIGWINCH, clear log, then call FullHistory.
		time.Sleep(100 * time.Millisecond)
		_ = os.WriteFile(winchLog, nil, 0o600)
		beforeSplit := snapshotWindow(t, sock, tmpDir, winID)
		if _, err := c.FullHistory(context.Background(), sess.TmuxID); err != nil {
			t.Fatalf("FullHistory with split pane: %v", err)
		}
		if got := snapshotWindow(t, sock, tmpDir, winID); got != beforeSplit {
			t.Fatalf("window changed with split pane: got=%+v before=%+v", got, beforeSplit)
		}
		time.Sleep(100 * time.Millisecond)
		if data, err := os.ReadFile(winchLog); err == nil && len(data) > 0 {
			t.Fatalf("split-pane pi received SIGWINCH during FullHistory: %q", data)
		}
	})
}
