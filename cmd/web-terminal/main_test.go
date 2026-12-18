package main

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestCheckNotRoot(t *testing.T) {
	if err := checkNotRoot(func() int { return 0 }); err == nil {
		t.Fatal("euid 0 must be refused")
	}
	if err := checkNotRoot(func() int { return 1000 }); err != nil {
		t.Fatalf("euid 1000: %v", err)
	}
}

func TestServeRefusesRoot(t *testing.T) {
	t.Setenv("XDG_CONFIG_HOME", t.TempDir())
	var out, errb bytes.Buffer
	// Nonexistent socket & missing password: root check must come first.
	code := run([]string{"serve", "--tailscaled-socket", "/nonexistent/ts.sock"}, func() int { return 0 }, &out, &errb)
	if code == 0 || !strings.Contains(errb.String(), "root") {
		t.Fatalf("code=%d stderr=%q", code, errb.String())
	}
}

func TestServeMissingPasswordExitsWithMessage(t *testing.T) {
	t.Setenv("XDG_CONFIG_HOME", t.TempDir())
	var out, errb bytes.Buffer
	code := run([]string{"serve", "--tailscaled-socket", "/nonexistent/ts.sock"}, func() int { return 1000 }, &out, &errb)
	if code == 0 {
		t.Fatalf("expected non-zero exit when password.json is missing")
	}
	if !strings.Contains(errb.String(), "web-terminal passwd") {
		t.Fatalf("expected message mentioning 'web-terminal passwd', got stderr=%q", errb.String())
	}
}

func TestPasswdRefusesRoot(t *testing.T) {
	t.Setenv("XDG_CONFIG_HOME", t.TempDir())
	var out, errb bytes.Buffer
	code := runWithIO(
		[]string{"passwd"},
		func() int { return 0 },
		strings.NewReader("a-very-long-password-123\n"),
		ttyReader{isTTY: func() bool { return false }},
		&out,
		&errb,
	)
	if code == 0 || !strings.Contains(errb.String(), "root") {
		t.Fatalf("code=%d stderr=%q", code, errb.String())
	}
}

func TestPasswdRejectsCLIArg(t *testing.T) {
	t.Setenv("XDG_CONFIG_HOME", t.TempDir())
	var out, errb bytes.Buffer
	code := runWithIO(
		[]string{"passwd", "should-never-be-accepted"},
		func() int { return 1000 },
		strings.NewReader(""),
		ttyReader{isTTY: func() bool { return false }},
		&out,
		&errb,
	)
	if code == 0 {
		t.Fatal("expected non-zero exit when password passed as CLI arg")
	}
}

func TestPasswdRejectsShortPassword(t *testing.T) {
	xdg := t.TempDir()
	t.Setenv("XDG_CONFIG_HOME", xdg)
	for _, short := range []string{"short\n", "12345678901\n", "十一字密碼不夠長喔喔喔\n"} {
		var out, errb bytes.Buffer
		code := runWithIO(
			[]string{"passwd"},
			func() int { return 1000 },
			strings.NewReader(short),
			ttyReader{isTTY: func() bool { return false }},
			&out,
			&errb,
		)
		if code == 0 {
			t.Errorf("short password %q should have been rejected", short)
		}
		if !strings.Contains(errb.String(), "12") {
			t.Errorf("stderr should mention minimum length 12, got %q", errb.String())
		}
	}
	if _, err := os.Stat(filepath.Join(xdg, "web-terminal", "password.json")); !os.IsNotExist(err) {
		t.Fatalf("password.json should not exist after rejected attempts")
	}
}

func TestPasswdNonTTYPermissionsAndDistinctSaltHash(t *testing.T) {
	xdg := t.TempDir()
	t.Setenv("XDG_CONFIG_HOME", xdg)

	runOnce := func() (salt, hash, epoch string) {
		var out, errb bytes.Buffer
		code := runWithIO(
			[]string{"passwd"},
			func() int { return 1000 },
			strings.NewReader("same-strong-password-123\n"),
			ttyReader{isTTY: func() bool { return false }},
			&out,
			&errb,
		)
		if code != 0 {
			t.Fatalf("passwd failed: code=%d stderr=%q", code, errb.String())
		}
		dir := filepath.Join(xdg, "web-terminal")
		di, err := os.Stat(dir)
		if err != nil {
			t.Fatal(err)
		}
		if perm := di.Mode().Perm(); perm != 0o700 {
			t.Fatalf("state dir perm = %04o, want 0700", perm)
		}
		pwPath := filepath.Join(dir, "password.json")
		fi, err := os.Stat(pwPath)
		if err != nil {
			t.Fatal(err)
		}
		if perm := fi.Mode().Perm(); perm != 0o600 {
			t.Fatalf("password.json perm = %04o, want 0600", perm)
		}
		data, err := os.ReadFile(pwPath)
		if err != nil {
			t.Fatal(err)
		}
		var rec struct {
			Salt  string `json:"salt"`
			Hash  string `json:"hash"`
			Epoch string `json:"epoch"`
		}
		if err := json.Unmarshal(data, &rec); err != nil {
			t.Fatal(err)
		}
		return rec.Salt, rec.Hash, rec.Epoch
	}

	s1, h1, e1 := runOnce()
	s2, h2, e2 := runOnce()
	if s1 == "" || h1 == "" || e1 == "" {
		t.Fatal("empty salt/hash/epoch")
	}
	if s1 == s2 || h1 == h2 || e1 == e2 {
		t.Fatal("two runs with same password must produce distinct salt, hash, and epoch")
	}
}

func TestPasswdTTY(t *testing.T) {
	xdg := t.TempDir()
	t.Setenv("XDG_CONFIG_HOME", xdg)

	// Mismatch rejected.
	inputs := [][]byte{[]byte("correct-horse-battery"), []byte("different-horse-battery")}
	idx := 0
	var out, errb bytes.Buffer
	code := runWithIO(
		[]string{"passwd"},
		func() int { return 1000 },
		strings.NewReader(""),
		ttyReader{
			isTTY: func() bool { return true },
			readPassword: func() ([]byte, error) {
				b := inputs[idx]
				idx++
				return b, nil
			},
		},
		&out,
		&errb,
	)
	if code == 0 || !strings.Contains(errb.String(), "match") {
		t.Fatalf("mismatch: code=%d stderr=%q", code, errb.String())
	}

	// Matching prompts succeed.
	inputs = [][]byte{[]byte("correct-horse-battery"), []byte("correct-horse-battery")}
	idx = 0
	out.Reset()
	errb.Reset()
	code = runWithIO(
		[]string{"passwd"},
		func() int { return 1000 },
		strings.NewReader(""),
		ttyReader{
			isTTY: func() bool { return true },
			readPassword: func() ([]byte, error) {
				b := inputs[idx]
				idx++
				return b, nil
			},
		},
		&out,
		&errb,
	)
	if code != 0 {
		t.Fatalf("matching TTY passwd failed: code=%d stderr=%q", code, errb.String())
	}
}

func TestUnknownCommand(t *testing.T) {
	var out, errb bytes.Buffer
	if code := run([]string{"unknown-cmd"}, func() int { return 1000 }, &out, &errb); code == 0 {
		t.Fatal("expected non-zero exit")
	}
	if code := run(nil, func() int { return 1000 }, &out, &errb); code == 0 {
		t.Fatal("expected non-zero exit")
	}
}

func TestServeAcceptsTmuxSocketFlag(t *testing.T) {
	t.Setenv("XDG_CONFIG_HOME", t.TempDir())
	var out, errb bytes.Buffer
	// Should parse --tmux-socket cleanly and proceed to missing-password error (exit 1, not flag error 2).
	code := run([]string{"serve", "--tmux-socket", "wt-test-flag", "--tailscaled-socket", "/nonexistent/ts.sock"}, func() int { return 1000 }, &out, &errb)
	if code != 1 || !strings.Contains(errb.String(), "web-terminal passwd") {
		t.Fatalf("code=%d stderr=%q, want exit 1 with password message", code, errb.String())
	}
}

func TestServeAcceptsAgyFlag(t *testing.T) {
	t.Setenv("XDG_CONFIG_HOME", t.TempDir())
	var out, errb bytes.Buffer
	code := run([]string{"serve", "--agy", "", "--tailscaled-socket", "/nonexistent/ts.sock"}, func() int { return 1000 }, &out, &errb)
	if code != 1 || !strings.Contains(errb.String(), "web-terminal passwd") {
		t.Fatalf("code=%d stderr=%q, want exit 1 with password message (flag accepted)", code, errb.String())
	}
}

func TestResolveAgy(t *testing.T) {
	var logs []string
	logf := func(format string, args ...any) { logs = append(logs, format) }

	if got := resolveAgy("", logf); got != "" || len(logs) != 0 {
		t.Fatalf("empty flag: got %q, logs %v; want disabled silently", got, logs)
	}
	if got := resolveAgy("/nonexistent/dir/agy", logf); got != "" || len(logs) != 1 {
		t.Fatalf("missing agy: got %q, logs %v; want disabled with one log", got, logs)
	}
	if got := resolveAgy("wt-no-such-agy-binary", logf); got != "" || len(logs) != 2 {
		t.Fatalf("missing agy on PATH: got %q, logs %v", got, logs)
	}

	dir := t.TempDir()
	fake := filepath.Join(dir, "agy")
	if err := os.WriteFile(fake, []byte("#!/bin/sh\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	if got := resolveAgy(fake, logf); got != fake {
		t.Fatalf("explicit path: got %q", got)
	}
	t.Setenv("PATH", dir)
	if got := resolveAgy("agy", logf); got != fake {
		t.Fatalf("PATH lookup: got %q, want %q", got, fake)
	}
}

func TestResolveAgyRelativePath(t *testing.T) {
	dir := t.TempDir()
	fake := filepath.Join(dir, "agy")
	if err := os.WriteFile(fake, []byte("#!/bin/sh\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	t.Chdir(dir)

	var logs []string
	logf := func(format string, args ...any) { logs = append(logs, format) }

	got := resolveAgy("./agy", logf)
	if !filepath.IsAbs(got) {
		t.Fatalf("relative path: got %q, want absolute path", got)
	}
	wantAbs, err := filepath.Abs("./agy")
	if err != nil {
		t.Fatal(err)
	}
	if got != wantAbs {
		t.Fatalf("relative path: got %q, want %q", got, wantAbs)
	}
	fiGot, err := os.Stat(got)
	if err != nil {
		t.Fatalf("stat(%q): %v", got, err)
	}
	fiFake, err := os.Stat(fake)
	if err != nil {
		t.Fatalf("stat(%q): %v", fake, err)
	}
	if !os.SameFile(fiGot, fiFake) {
		t.Fatalf("%q does not point to %q", got, fake)
	}
	if len(logs) != 0 {
		t.Fatalf("unexpected logs: %v", logs)
	}
}
