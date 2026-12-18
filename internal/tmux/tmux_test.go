package tmux_test

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"web-terminal/internal/tmux"
)

func isolatedTmux(t *testing.T) (*tmux.Client, string, string) {
	t.Helper()
	tmpDir := t.TempDir()
	t.Setenv("TMUX_TMPDIR", tmpDir)

	var b [8]byte
	if _, err := rand.Read(b[:]); err != nil {
		t.Fatal(err)
	}
	sock := "wt-test-" + hex.EncodeToString(b[:])

	t.Cleanup(func() {
		cmd := exec.Command("tmux", "-L", sock, "kill-server")
		cmd.Env = cleanTestEnv(tmpDir)
		_ = cmd.Run()
	})
	return &tmux.Client{Socket: sock}, sock, tmpDir
}

func cleanTestEnv(tmuxTmpDir string) []string {
	var env []string
	for _, kv := range os.Environ() {
		if strings.HasPrefix(kv, "TMUX=") ||
			strings.HasPrefix(kv, "TMUX_PANE=") ||
			strings.HasPrefix(kv, "TMUX_TMPDIR=") {
			continue
		}
		env = append(env, kv)
	}
	return append(env, "TMUX_TMPDIR="+tmuxTmpDir)
}

func runIsolatedTmux(t *testing.T, sock, tmpDir string, args ...string) string {
	t.Helper()
	full := append([]string{"-L", sock, "-u"}, args...)
	cmd := exec.Command("tmux", full...)
	cmd.Env = cleanTestEnv(tmpDir)
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("tmux %v failed: %v\n%s", full, err, out)
	}
	return string(out)
}

func TestListNoServerRunning(t *testing.T) {
	// Variant 1: socket file does not exist ("error connecting to").
	c1, _, _ := isolatedTmux(t)
	list, err := c1.List()
	if err != nil {
		t.Fatalf("List with absent socket returned error: %v", err)
	}
	if list == nil || len(list) != 0 {
		t.Fatalf("List = %#v, want empty non-nil slice", list)
	}

	// Variant 2: stale socket file exists ("no server running on").
	c2, sock2, tmpDir2 := isolatedTmux(t)
	sockDir := filepath.Join(tmpDir2, fmt.Sprintf("tmux-%d", os.Getuid()))
	if err := os.MkdirAll(sockDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(sockDir, sock2), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	list2, err := c2.List()
	if err != nil {
		t.Fatalf("List with stale socket returned error: %v", err)
	}
	if list2 == nil || len(list2) != 0 {
		t.Fatalf("List = %#v, want empty non-nil slice", list2)
	}
}

func TestNewListExistsKillExactMatch(t *testing.T) {
	c, _, _ := isolatedTmux(t)

	// Invalid names rejected.
	for _, bad := range []string{
		"has space",
		"a.b",
		"a:b",
		"a/b",
		"中文",
		strings.Repeat("a", 33),
	} {
		if _, err := c.New(bad); !errors.Is(err, tmux.ErrInvalidName) {
			t.Errorf("New(%q) err = %v, want ErrInvalidName", bad, err)
		}
	}

	// Create named sessions.
	got, err := c.New("build")
	if err != nil || got != "build" {
		t.Fatalf("New(build) = %q, %v", got, err)
	}
	got, err = c.New("build-1")
	if err != nil || got != "build-1" {
		t.Fatalf("New(build-1) = %q, %v", got, err)
	}

	// Duplicate rejected.
	if _, err := c.New("build"); !errors.Is(err, tmux.ErrExists) {
		t.Fatalf("duplicate New(build) err = %v, want ErrExists", err)
	}

	// Auto-named session (empty name).
	autoName, err := c.New("")
	if err != nil || autoName == "" {
		t.Fatalf("New(\"\") = %q, %v", autoName, err)
	}

	// Exact match Exists.
	if ok, err := c.Exists("buil"); err != nil || ok {
		t.Fatalf("Exists(buil) = %v, %v; want false, nil", ok, err)
	}
	if ok, err := c.Exists("build"); err != nil || !ok {
		t.Fatalf("Exists(build) = %v, %v; want true, nil", ok, err)
	}

	// Kill prefix must NOT match build or build-1.
	if err := c.Kill("buil"); !errors.Is(err, tmux.ErrNotFound) {
		t.Fatalf("Kill(buil) = %v, want ErrNotFound", err)
	}

	// Kill exact "build" leaves "build-1" and autoName intact.
	if err := c.Kill("build"); err != nil {
		t.Fatalf("Kill(build) = %v", err)
	}
	if ok, err := c.Exists("build"); err != nil || ok {
		t.Fatalf("build should be gone: ok=%v err=%v", ok, err)
	}
	if ok, err := c.Exists("build-1"); err != nil || !ok {
		t.Fatalf("build-1 should still exist: ok=%v err=%v", ok, err)
	}
	if ok, err := c.Exists(autoName); err != nil || !ok {
		t.Fatalf("autoName %q should still exist: ok=%v err=%v", autoName, ok, err)
	}
}

func TestEnvStripsTMUXAndAttachCmdArgs(t *testing.T) {
	c, sock, _ := isolatedTmux(t)
	t.Setenv("TMUX", "/nonexistent/outer-tmux,99999,0")
	t.Setenv("TMUX_PANE", "%99")
	t.Setenv("TERM", "dumb")

	// Operations must still work on our isolated socket despite bogus TMUX env.
	name, err := c.New("env-test")
	if err != nil || name != "env-test" {
		t.Fatalf("New with TMUX env set: %q, %v", name, err)
	}
	if ok, err := c.Exists("env-test"); err != nil || !ok {
		t.Fatalf("Exists with TMUX env set: %v, %v", ok, err)
	}

	// Inspect AttachCmd args and env.
	cmd := c.AttachCmd("env-test")
	wantArgs := []string{"tmux", "-L", sock, "-u", "attach-session", "-t", "=env-test"}
	if strings.Join(cmd.Args, "\x00") != strings.Join(wantArgs, "\x00") {
		t.Fatalf("AttachCmd args = %v, want %v", cmd.Args, wantArgs)
	}
	var sawTerm string
	for _, kv := range cmd.Env {
		if strings.HasPrefix(kv, "TMUX=") || strings.HasPrefix(kv, "TMUX_PANE=") {
			t.Errorf("AttachCmd env must not contain %q", kv)
		}
		if v, ok := strings.CutPrefix(kv, "TERM="); ok {
			sawTerm = v
		}
	}
	if sawTerm != "xterm-256color" {
		t.Fatalf("AttachCmd TERM = %q, want xterm-256color", sawTerm)
	}

	// Default socket client omits -L (never executed here).
	defCmd := (&tmux.Client{}).AttachCmd("work")
	wantDef := []string{"tmux", "-u", "attach-session", "-t", "=work"}
	if strings.Join(defCmd.Args, "\x00") != strings.Join(wantDef, "\x00") {
		t.Fatalf("default AttachCmd args = %v, want %v", defCmd.Args, wantDef)
	}
}

func TestHistoryBeforeAttach(t *testing.T) {
	c, sock, tmpDir := isolatedTmux(t)

	// Start isolated server with -f /dev/null and history-limit 10000 so scrollback
	// is unaffected by the user's ~/.tmux.conf.
	runIsolatedTmux(t, sock, tmpDir, "-f", "/dev/null", "new-session", "-d", "-s", "init-cfg")
	runIsolatedTmux(t, sock, tmpDir, "set-option", "-g", "history-limit", "10000")

	if _, err := c.New("hist"); err != nil {
		t.Fatalf("New(hist): %v", err)
	}

	// Produce 1600 lines including Chinese text before any attach.
	// Split the sentinel token in printf so the echoed command line does not match it.
	cmdStr := `for i in $(seq 1 1600); do printf 'HIST-%04d-測試\n' "$i"; done; printf 'HIST-DONE-%s\n' MARKER`
	runIsolatedTmux(t, sock, tmpDir, "send-keys", "-t", "=hist:", cmdStr, "Enter")

	deadline := time.Now().Add(15 * time.Second)
	var hist string
	for time.Now().Before(deadline) {
		var err error
		hist, err = c.History("hist")
		if err != nil {
			t.Fatalf("History(hist): %v", err)
		}
		if strings.Contains(hist, "HIST-DONE-MARKER") {
			break
		}
		time.Sleep(100 * time.Millisecond)
	}
	for _, want := range []string{"HIST-0001-測試", "HIST-1600-測試", "HIST-DONE-MARKER"} {
		if !strings.Contains(hist, want) {
			t.Fatalf("history missing %q (len=%d)", want, len(hist))
		}
	}

	if _, err := c.History("missing"); !errors.Is(err, tmux.ErrNotFound) {
		t.Fatalf("History(missing) = %v, want ErrNotFound", err)
	}
}
