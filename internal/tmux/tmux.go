// Package tmux wraps the tmux CLI for listing, creating, killing, capturing,
// and attaching to sessions without invoking a shell.
package tmux

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"regexp"
	"strconv"
	"strings"
	"time"
)

const cmdTimeout = 15 * time.Second

var (
	// ErrInvalidName indicates a requested new session name does not match
	// ^[A-Za-z0-9_-]{1,32}$.
	ErrInvalidName = errors.New("invalid session name")

	// ErrExists indicates a session with the requested name already exists.
	ErrExists = errors.New("session already exists")

	// ErrNotFound indicates no session with the exact requested name exists.
	ErrNotFound = errors.New("session not found")

	validNameRe = regexp.MustCompile(`^[A-Za-z0-9_-]{1,32}$`)
)

// Session describes one tmux session reported by list-sessions.
type Session struct {
	Name     string
	Windows  int
	Attached int
}

// Client invokes the tmux binary against either the user's default socket
// (Socket == "") or a named socket via -L Socket.
type Client struct {
	Socket string
}

// baseArgs returns the global tmux flags preceding the subcommand.
func (c *Client) baseArgs(sub ...string) []string {
	args := make([]string, 0, len(sub)+3)
	if c != nil && c.Socket != "" {
		args = append(args, "-L", c.Socket)
	}
	args = append(args, "-u")
	args = append(args, sub...)
	return args
}

// cleanEnv returns os.Environ() with TMUX and TMUX_PANE removed (so tmux
// targets the intended socket rather than an outer TMUX env var). If extra
// KEY=VAL entries are provided, existing keys with those names are replaced.
func cleanEnv(extra ...string) []string {
	drop := map[string]bool{
		"TMUX":      true,
		"TMUX_PANE": true,
	}
	for _, kv := range extra {
		if k, _, ok := strings.Cut(kv, "="); ok {
			drop[k] = true
		}
	}
	env := os.Environ()
	out := make([]string, 0, len(env)+len(extra))
	for _, kv := range env {
		if k, _, ok := strings.Cut(kv, "="); ok && drop[k] {
			continue
		}
		out = append(out, kv)
	}
	out = append(out, extra...)
	return out
}

func (c *Client) run(sub ...string) (string, string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), cmdTimeout)
	defer cancel()

	cmd := exec.CommandContext(ctx, "tmux", c.baseArgs(sub...)...)
	cmd.Env = cleanEnv()
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	err := cmd.Run()
	return stdout.String(), stderr.String(), err
}

func isNoServerErr(err error, stderr string) bool {
	var exitErr *exec.ExitError
	if !errors.As(err, &exitErr) {
		return false
	}
	return strings.Contains(stderr, "no server running on") ||
		strings.Contains(stderr, "error connecting to")
}

// List returns all tmux sessions on the configured socket. If no tmux server
// is running, it returns an empty non-nil slice and a nil error.
func (c *Client) List() ([]Session, error) {
	stdout, stderr, err := c.run(
		"list-sessions",
		"-F", "#{session_name}\t#{session_windows}\t#{session_attached}",
	)
	if err != nil {
		if isNoServerErr(err, stderr) {
			return []Session{}, nil
		}
		return nil, fmt.Errorf("tmux list-sessions: %w: %s", err, strings.TrimSpace(stderr))
	}

	sessions := make([]Session, 0)
	for _, line := range strings.Split(stdout, "\n") {
		if line == "" {
			continue
		}
		// Parse from the right in case a pre-existing session name contains a tab.
		i2 := strings.LastIndexByte(line, '\t')
		if i2 < 0 {
			return nil, fmt.Errorf("tmux list-sessions: unexpected output line %q", line)
		}
		i1 := strings.LastIndexByte(line[:i2], '\t')
		if i1 < 0 {
			return nil, fmt.Errorf("tmux list-sessions: unexpected output line %q", line)
		}
		name := line[:i1]
		windows, err := strconv.Atoi(line[i1+1 : i2])
		if err != nil {
			return nil, fmt.Errorf("tmux list-sessions: parse windows in %q: %w", line, err)
		}
		attached, err := strconv.Atoi(line[i2+1:])
		if err != nil {
			return nil, fmt.Errorf("tmux list-sessions: parse attached in %q: %w", line, err)
		}
		sessions = append(sessions, Session{
			Name:     name,
			Windows:  windows,
			Attached: attached,
		})
	}
	return sessions, nil
}

// Exists reports whether name equals exactly one listed session name.
func (c *Client) Exists(name string) (bool, error) {
	if name == "" {
		return false, nil
	}
	sessions, err := c.List()
	if err != nil {
		return false, err
	}
	for _, s := range sessions {
		if s.Name == name {
			return true, nil
		}
	}
	return false, nil
}

// New creates a detached tmux session starting in $HOME and returns its name.
// If name is empty, tmux chooses the name automatically.
func (c *Client) New(name string) (string, error) {
	if name != "" {
		if !validNameRe.MatchString(name) {
			return "", ErrInvalidName
		}
		exists, err := c.Exists(name)
		if err != nil {
			return "", err
		}
		if exists {
			return "", ErrExists
		}
	}

	home, err := os.UserHomeDir()
	if err != nil {
		return "", fmt.Errorf("determine home directory: %w", err)
	}

	args := []string{"new-session", "-d"}
	if name != "" {
		args = append(args, "-s", name)
	}
	args = append(args, "-c", home, "-P", "-F", "#{session_name}")

	stdout, stderr, err := c.run(args...)
	if err != nil {
		var exitErr *exec.ExitError
		if errors.As(err, &exitErr) && strings.Contains(stderr, "duplicate session") {
			return "", ErrExists
		}
		return "", fmt.Errorf("tmux new-session: %w: %s", err, strings.TrimSpace(stderr))
	}
	return strings.TrimRight(stdout, "\r\n"), nil
}

// Kill kills the session with the exact given name.
func (c *Client) Kill(name string) error {
	exists, err := c.Exists(name)
	if err != nil {
		return err
	}
	if !exists {
		return ErrNotFound
	}

	_, stderr, err := c.run("kill-session", "-t", "="+name)
	if err != nil {
		var exitErr *exec.ExitError
		if errors.As(err, &exitErr) && (strings.Contains(stderr, "can't find session") || isNoServerErr(err, stderr)) {
			return ErrNotFound
		}
		return fmt.Errorf("tmux kill-session: %w: %s", err, strings.TrimSpace(stderr))
	}
	return nil
}

// History captures up to 10000 lines of scrollback from the active pane of the
// exact named session.
func (c *Client) History(name string) (string, error) {
	exists, err := c.Exists(name)
	if err != nil {
		return "", err
	}
	if !exists {
		return "", ErrNotFound
	}

	stdout, stderr, err := c.run("capture-pane", "-p", "-J", "-S", "-10000", "-t", "="+name+":")
	if err != nil {
		var exitErr *exec.ExitError
		if errors.As(err, &exitErr) && (strings.Contains(stderr, "can't find session") || isNoServerErr(err, stderr)) {
			return "", ErrNotFound
		}
		return "", fmt.Errorf("tmux capture-pane: %w: %s", err, strings.TrimSpace(stderr))
	}
	return stdout, nil
}

// AttachCmd builds the exec.Cmd to attach to the exact named session inside a PTY.
func (c *Client) AttachCmd(name string) *exec.Cmd {
	cmd := exec.Command("tmux", c.baseArgs("attach-session", "-t", "="+name)...)
	cmd.Env = cleanEnv("TERM=xterm-256color")
	return cmd
}

type paneWheelState struct {
	mouseAny int
	mouseSGR int
	inMode   int
	width    int
	height   int
}

func parsePaneWheelState(out string) (paneWheelState, bool) {
	fields := strings.Fields(out)
	if len(fields) != 5 {
		return paneWheelState{}, false
	}
	var vals [5]int
	for i, f := range fields {
		v, err := strconv.Atoi(f)
		if err != nil {
			return paneWheelState{}, false
		}
		vals[i] = v
	}
	return paneWheelState{
		mouseAny: vals[0],
		mouseSGR: vals[1],
		inMode:   vals[2],
		width:    vals[3],
		height:   vals[4],
	}, true
}

func buildWheelSendKeysArgs(name string, up bool, n, width, height int) []string {
	btn := 65
	if up {
		btn = 64
	}
	x := width/2 + 1
	y := height/2 + 1
	seq := fmt.Sprintf("\x1b[<%d;%d;%dM", btn, x, y)
	oneHex := make([]string, len(seq))
	for i := 0; i < len(seq); i++ {
		oneHex[i] = fmt.Sprintf("%02x", seq[i])
	}
	args := make([]string, 0, 4+len(oneHex)*n)
	args = append(args, "send-keys", "-t", "="+name+":", "-H")
	for range n {
		args = append(args, oneHex...)
	}
	return args
}

// Wheel sends n SGR mouse-wheel events (up or down) to the active pane of the
// exact named session, only when the pane's program has enabled mouse
// reporting with SGR encoding and the pane is not in a tmux mode (such as
// copy-mode).
func (c *Client) Wheel(name string, up bool, n int) error {
	if name == "" || n <= 0 {
		return nil
	}
	stdout, stderr, err := c.run(
		"display-message", "-p", "-t", "="+name+":",
		"#{mouse_any_flag} #{mouse_sgr_flag} #{pane_in_mode} #{pane_width} #{pane_height}",
	)
	if err != nil {
		return fmt.Errorf("tmux display-message: %w: %s", err, strings.TrimSpace(stderr))
	}
	st, ok := parsePaneWheelState(stdout)
	if !ok || st.mouseAny != 1 || st.mouseSGR != 1 || st.inMode != 0 || st.width <= 0 || st.height <= 0 {
		return nil
	}
	args := buildWheelSendKeysArgs(name, up, n, st.width, st.height)
	_, stderr, err = c.run(args...)
	if err != nil {
		return fmt.Errorf("tmux send-keys: %w: %s", err, strings.TrimSpace(stderr))
	}
	return nil
}
