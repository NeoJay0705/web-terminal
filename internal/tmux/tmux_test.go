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
	if err != nil || got.Name != "build" || !strings.HasPrefix(got.TmuxID, "$") || got.Created <= 0 || got.Key != fmt.Sprintf("%s-%d", got.TmuxID, got.Created) {
		t.Fatalf("New(build) = %+v, %v", got, err)
	}
	got, err = c.New("build-1")
	if err != nil || got.Name != "build-1" || got.Key == "" {
		t.Fatalf("New(build-1) = %+v, %v", got, err)
	}

	// Duplicate rejected.
	if _, err := c.New("build"); !errors.Is(err, tmux.ErrExists) {
		t.Fatalf("duplicate New(build) err = %v, want ErrExists", err)
	}

	// Auto-named session (empty name).
	autoSess, err := c.New("")
	if err != nil || autoSess.Name == "" || autoSess.Key == "" {
		t.Fatalf("New(\"\") = %+v, %v", autoSess, err)
	}
	autoName := autoSess.Name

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
	sess, err := c.New("env-test")
	if err != nil || sess.Name != "env-test" {
		t.Fatalf("New with TMUX env set: %+v, %v", sess, err)
	}
	if ok, err := c.Exists("env-test"); err != nil || !ok {
		t.Fatalf("Exists with TMUX env set: %v, %v", ok, err)
	}

	// Inspect AttachCmd args and env.
	cmd := c.AttachCmd(sess.TmuxID)
	wantArgs := []string{"tmux", "-L", sock, "-u", "attach-session", "-t", sess.TmuxID}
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
	defCmd := (&tmux.Client{}).AttachCmd("$3")
	wantDef := []string{"tmux", "-u", "attach-session", "-t", "$3"}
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

	histSess, err := c.New("hist")
	if err != nil {
		t.Fatalf("New(hist): %v", err)
	}

	// Produce 1600 lines including Chinese text before any attach.
	// Split the sentinel token in printf so the echoed command line does not match it.
	cmdStr := `for i in $(seq 1 1600); do printf 'HIST-%04d-測試\n' "$i"; done; printf 'HIST-DONE-%s\n' MARKER`
	runIsolatedTmux(t, sock, tmpDir, "send-keys", "-t", histSess.TmuxID+":", cmdStr, "Enter")

	deadline := time.Now().Add(15 * time.Second)
	var hist string
	for time.Now().Before(deadline) {
		var err error
		hist, err = c.History(histSess.TmuxID)
		if err != nil {
			t.Fatalf("History(%s): %v", histSess.TmuxID, err)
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

	if _, err := c.History("$9999"); !errors.Is(err, tmux.ErrNotFound) {
		t.Fatalf("History($9999) = %v, want ErrNotFound", err)
	}
}

func TestListAndFind(t *testing.T) {
	c, sock, tmpDir := isolatedTmux(t)

	// Create a session with spaces and Unicode directly via tmux.
	specialName := "my session 測試"
	runIsolatedTmux(t, sock, tmpDir, "-f", "/dev/null", "new-session", "-d", "-s", specialName)

	list, err := c.List()
	if err != nil {
		t.Fatalf("List: %v", err)
	}
	if len(list) != 1 {
		t.Fatalf("len(List) = %d, want 1 (%+v)", len(list), list)
	}
	s := list[0]
	if s.Name != specialName {
		t.Fatalf("Name = %q, want %q", s.Name, specialName)
	}
	if !strings.HasPrefix(s.TmuxID, "$") || s.Created <= 0 || s.Key != fmt.Sprintf("%s-%d", s.TmuxID, s.Created) {
		t.Fatalf("unexpected id fields: %+v", s)
	}
	if s.Windows != 1 || s.Attached != 0 {
		t.Fatalf("unexpected windows/attached: %+v", s)
	}

	byName, ok, err := c.Find(specialName)
	if err != nil || !ok || byName.Key != s.Key {
		t.Fatalf("Find(specialName) = (%+v, %v, %v), want %+v", byName, ok, err, s)
	}
	byID, ok, err := c.FindByID(s.Key)
	if err != nil || !ok || byID.Name != specialName {
		t.Fatalf("FindByID(%s) = (%+v, %v, %v), want %+v", s.Key, byID, ok, err, s)
	}
	if _, ok, err := c.FindByID("$9999-1"); err != nil || ok {
		t.Fatalf("FindByID(missing) = (%v, %v), want (false, nil)", ok, err)
	}
}

func TestRename(t *testing.T) {
	c, sock, tmpDir := isolatedTmux(t)

	runIsolatedTmux(t, sock, tmpDir, "-f", "/dev/null", "new-session", "-d", "-s", "alpha", "--", "sleep", "60")
	alpha, ok, err := c.Find("alpha")
	if err != nil || !ok {
		t.Fatalf("Find(alpha) = %+v, %v, %v", alpha, ok, err)
	}
	beta, err := c.New("beta")
	if err != nil {
		t.Fatalf("New(beta): %v", err)
	}
	pidBefore := strings.TrimSpace(runIsolatedTmux(t, sock, tmpDir, "display-message", "-p", "-t", alpha.TmuxID+":", "#{pane_pid}"))
	if pidBefore == "" {
		t.Fatal("empty pane_pid before rename")
	}

	// Invalid names -> ErrInvalidName (checked before existence).
	for _, bad := range []string{"", "has space", "a.b", "a:b", "中文", strings.Repeat("a", 33)} {
		if err := c.Rename("$9999-1", bad); !errors.Is(err, tmux.ErrInvalidName) {
			t.Errorf("Rename(missing, %q) = %v, want ErrInvalidName", bad, err)
		}
	}

	// Missing id -> ErrNotFound.
	if err := c.Rename("$9999-1", "valid-name"); !errors.Is(err, tmux.ErrNotFound) {
		t.Fatalf("Rename(missing) = %v, want ErrNotFound", err)
	}

	// Duplicate name -> ErrExists.
	if err := c.Rename(alpha.Key, beta.Name); !errors.Is(err, tmux.ErrExists) {
		t.Fatalf("Rename(alpha -> beta) = %v, want ErrExists", err)
	}

	// Same name -> succeeds without error.
	if err := c.Rename(alpha.Key, "alpha"); err != nil {
		t.Fatalf("Rename(alpha -> alpha) = %v, want nil", err)
	}

	// Rename ok: name changes, key/tmuxID and pane_pid stay unchanged.
	if err := c.Rename(alpha.Key, "alpha-renamed"); err != nil {
		t.Fatalf("Rename(alpha -> alpha-renamed) = %v", err)
	}
	after, ok, err := c.FindByID(alpha.Key)
	if err != nil || !ok || after.Name != "alpha-renamed" || after.TmuxID != alpha.TmuxID {
		t.Fatalf("after rename FindByID = (%+v, %v, %v)", after, ok, err)
	}
	if _, ok, err := c.Find("alpha"); err != nil || ok {
		t.Fatalf("old name alpha still exists: ok=%v err=%v", ok, err)
	}
	pidAfter := strings.TrimSpace(runIsolatedTmux(t, sock, tmpDir, "display-message", "-p", "-t", alpha.TmuxID+":", "#{pane_pid}"))
	if pidAfter != pidBefore {
		t.Fatalf("pane_pid changed across rename: before=%s after=%s", pidBefore, pidAfter)
	}

	// Leading hyphen name is valid and must not be parsed as a flag by tmux.
	if err := c.Rename(alpha.Key, "-leading-dash"); err != nil {
		t.Fatalf("Rename to -leading-dash: %v", err)
	}
	afterDash, ok, err := c.FindByID(alpha.Key)
	if err != nil || !ok || afterDash.Name != "-leading-dash" {
		t.Fatalf("after leading-dash rename = (%+v, %v, %v)", afterDash, ok, err)
	}
}

func TestKillByID(t *testing.T) {
	c, _, _ := isolatedTmux(t)

	s1, err := c.New("one")
	if err != nil {
		t.Fatal(err)
	}
	s2, err := c.New("two")
	if err != nil {
		t.Fatal(err)
	}

	// Neither exists -> ErrNotFound.
	if err := c.KillByID("ghost", "$999-1"); !errors.Is(err, tmux.ErrNotFound) {
		t.Fatalf("KillByID(neither) = %v, want ErrNotFound", err)
	}

	// Name belongs to another session -> ErrSessionChanged, both survive.
	if err := c.KillByID("one", s2.Key); !errors.Is(err, tmux.ErrSessionChanged) {
		t.Fatalf("KillByID(mismatched) = %v, want ErrSessionChanged", err)
	}
	if _, ok, _ := c.FindByID(s1.Key); !ok {
		t.Fatal("s1 disappeared after mismatched KillByID")
	}
	if _, ok, _ := c.FindByID(s2.Key); !ok {
		t.Fatal("s2 disappeared after mismatched KillByID")
	}

	// Name gone, id exists -> ErrSessionChanged, id survives.
	if err := c.KillByID("old-name", s1.Key); !errors.Is(err, tmux.ErrSessionChanged) {
		t.Fatalf("KillByID(name gone, id exists) = %v, want ErrSessionChanged", err)
	}
	if _, ok, _ := c.FindByID(s1.Key); !ok {
		t.Fatal("s1 disappeared after name-gone KillByID")
	}

	// Name exists, id gone -> ErrSessionChanged, name survives.
	if err := c.KillByID("one", "$999-1"); !errors.Is(err, tmux.ErrSessionChanged) {
		t.Fatalf("KillByID(name exists, id gone) = %v, want ErrSessionChanged", err)
	}
	if _, ok, _ := c.FindByID(s1.Key); !ok {
		t.Fatal("s1 disappeared after id-gone KillByID")
	}

	// Matching name and id -> kills s1, leaves s2.
	if err := c.KillByID("one", s1.Key); err != nil {
		t.Fatalf("KillByID(matching) = %v", err)
	}
	if _, ok, _ := c.FindByID(s1.Key); ok {
		t.Fatal("s1 should have been killed")
	}
	if _, ok, _ := c.FindByID(s2.Key); !ok {
		t.Fatal("s2 should still exist")
	}
}
