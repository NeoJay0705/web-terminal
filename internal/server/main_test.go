package server_test

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"
)

// testHome is the private HOME of this test binary. Whatever a test starts
// (tmux, shells) inherits it, so nothing can write into the user's home.
var testHome string

func TestMain(m *testing.M) {
	os.Exit(runIsolated(m))
}

func runIsolated(m *testing.M) int {
	dir, err := os.MkdirTemp("", "wt-home-*")
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		return 1
	}
	defer os.RemoveAll(dir)
	for k, v := range map[string]string{"HOME": dir, "HISTFILE": "/dev/null", "LESSHISTFILE": "-"} {
		if err := os.Setenv(k, v); err != nil {
			fmt.Fprintln(os.Stderr, err)
			return 1
		}
	}
	// Unset, these default to places below the private HOME.
	for _, k := range []string{"XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME"} {
		if err := os.Unsetenv(k); err != nil {
			fmt.Fprintln(os.Stderr, err)
			return 1
		}
	}
	testHome = dir
	return m.Run()
}

// A pane of the test tmux server must not see the user's home.
func TestPaneHomeIsPrivate(t *testing.T) {
	sock, tmuxTmpDir := newIsolatedTmuxEnv(t)
	out := filepath.Join(t.TempDir(), "env")
	cmd := exec.Command("tmux", "-L", sock, "-f", "/dev/null", "new-session", "-d", "-s", "iso", "--",
		"sh", "-c", `printf '%s\n' "$HOME" "$HISTFILE" "$LESSHISTFILE" >"$1.tmp" && mv "$1.tmp" "$1"; exec sleep 30`, "sh", out)
	cmd.Env = cleanTmuxEnv(tmuxTmpDir)
	if b, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("tmux new-session: %v\n%s", err, b)
	}

	var got []byte
	var err error
	for deadline := time.Now().Add(5 * time.Second); time.Now().Before(deadline); time.Sleep(20 * time.Millisecond) {
		if got, err = os.ReadFile(out); err == nil {
			break
		}
	}
	if err != nil {
		t.Fatalf("pane wrote no environment: %v", err)
	}
	if want := testHome + "\n/dev/null\n-\n"; testHome == "" || string(got) != want {
		t.Fatalf("pane HOME, HISTFILE, LESSHISTFILE = %q, want %q (private HOME from TestMain)", got, want)
	}
}
