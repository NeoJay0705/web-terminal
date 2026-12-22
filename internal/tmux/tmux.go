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
	"sync"
	"time"
)

const cmdTimeout = 15 * time.Second

var (
	// ErrInvalidName indicates a requested new session name does not match
	// ^[A-Za-z0-9_-]{1,32}$.
	ErrInvalidName = errors.New("invalid session name")

	// ErrExists indicates a session with the requested name already exists.
	ErrExists = errors.New("session already exists")

	// ErrNotFound indicates no matching session exists.
	ErrNotFound = errors.New("session not found")

	// ErrSessionChanged indicates a session's name and id no longer refer to
	// the same tmux session.
	ErrSessionChanged = errors.New("session changed")

	validNameRe = regexp.MustCompile(`^[A-Za-z0-9_-]{1,32}$`)
)

const sessionListFormat = "#{session_name}\t#{session_windows}\t#{session_attached}\t#{session_id}\t#{session_created}"

// Session describes one tmux session reported by list-sessions.
type Session struct {
	TmuxID   string
	Key      string
	Name     string
	Created  int64
	Windows  int
	Attached int
}

// Client invokes the tmux binary against either the user's default socket
// (Socket == "") or a named socket via -L Socket.
type Client struct {
	Socket string

	histMu        sync.Mutex
	histTimerSec  int           // 0 uses defaultTallTimerSec (10 s)
	histReadLimit time.Duration // 0 uses defaultTallReadLimit (2.5 s)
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
	return c.runCtx(context.Background(), sub...)
}

func (c *Client) runCtx(ctx context.Context, sub ...string) (string, string, error) {
	runCtx, cancel := context.WithTimeout(ctx, cmdTimeout)
	defer cancel()

	cmd := exec.CommandContext(runCtx, "tmux", c.baseArgs(sub...)...)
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

func parseSessionLine(line string) (Session, error) {
	// Parse from the right in case a pre-existing session name contains a tab.
	i4 := strings.LastIndexByte(line, '\t')
	if i4 < 0 {
		return Session{}, fmt.Errorf("tmux list-sessions: unexpected output line %q", line)
	}
	i3 := strings.LastIndexByte(line[:i4], '\t')
	if i3 < 0 {
		return Session{}, fmt.Errorf("tmux list-sessions: unexpected output line %q", line)
	}
	i2 := strings.LastIndexByte(line[:i3], '\t')
	if i2 < 0 {
		return Session{}, fmt.Errorf("tmux list-sessions: unexpected output line %q", line)
	}
	i1 := strings.LastIndexByte(line[:i2], '\t')
	if i1 < 0 {
		return Session{}, fmt.Errorf("tmux list-sessions: unexpected output line %q", line)
	}
	name := line[:i1]
	windows, err := strconv.Atoi(line[i1+1 : i2])
	if err != nil {
		return Session{}, fmt.Errorf("tmux list-sessions: parse windows in %q: %w", line, err)
	}
	attached, err := strconv.Atoi(line[i2+1 : i3])
	if err != nil {
		return Session{}, fmt.Errorf("tmux list-sessions: parse attached in %q: %w", line, err)
	}
	tmuxID := line[i3+1 : i4]
	if !strings.HasPrefix(tmuxID, "$") || len(tmuxID) < 2 {
		return Session{}, fmt.Errorf("tmux list-sessions: parse session_id in %q", line)
	}
	created, err := strconv.ParseInt(line[i4+1:], 10, 64)
	if err != nil {
		return Session{}, fmt.Errorf("tmux list-sessions: parse created in %q: %w", line, err)
	}
	return Session{
		TmuxID:   tmuxID,
		Key:      fmt.Sprintf("%s-%d", tmuxID, created),
		Name:     name,
		Created:  created,
		Windows:  windows,
		Attached: attached,
	}, nil
}

// List returns all tmux sessions on the configured socket. If no tmux server
// is running, it returns an empty non-nil slice and a nil error.
func (c *Client) List() ([]Session, error) {
	stdout, stderr, err := c.run(
		"list-sessions",
		"-F", sessionListFormat,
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
		sess, err := parseSessionLine(line)
		if err != nil {
			return nil, err
		}
		sessions = append(sessions, sess)
	}
	return sessions, nil
}

// Find returns the session with the exact given name by inspecting List().
func (c *Client) Find(name string) (Session, bool, error) {
	if name == "" {
		return Session{}, false, nil
	}
	sessions, err := c.List()
	if err != nil {
		return Session{}, false, err
	}
	for _, s := range sessions {
		if s.Name == name {
			return s, true, nil
		}
	}
	return Session{}, false, nil
}

// FindByID returns the session with the exact given stable session id
// (<session_id>-<session_created>) by inspecting List().
func (c *Client) FindByID(id string) (Session, bool, error) {
	if id == "" {
		return Session{}, false, nil
	}
	sessions, err := c.List()
	if err != nil {
		return Session{}, false, err
	}
	for _, s := range sessions {
		if s.Key == id {
			return s, true, nil
		}
	}
	return Session{}, false, nil
}

// Exists reports whether name equals exactly one listed session name.
func (c *Client) Exists(name string) (bool, error) {
	_, ok, err := c.Find(name)
	return ok, err
}

func (c *Client) existsTmuxID(tmuxID string) (bool, error) {
	if tmuxID == "" {
		return false, nil
	}
	sessions, err := c.List()
	if err != nil {
		return false, err
	}
	for _, s := range sessions {
		if s.TmuxID == tmuxID {
			return true, nil
		}
	}
	return false, nil
}

// New creates a detached tmux session starting in $HOME and returns it.
// If name is empty, tmux chooses the name automatically.
func (c *Client) New(name string) (Session, error) {
	if name != "" {
		if !validNameRe.MatchString(name) {
			return Session{}, ErrInvalidName
		}
		exists, err := c.Exists(name)
		if err != nil {
			return Session{}, err
		}
		if exists {
			return Session{}, ErrExists
		}
	}

	home, err := os.UserHomeDir()
	if err != nil {
		return Session{}, fmt.Errorf("determine home directory: %w", err)
	}

	args := []string{"new-session", "-d"}
	if name != "" {
		args = append(args, "-s", name)
	}
	args = append(args, "-c", home, "-P", "-F", sessionListFormat)

	stdout, stderr, err := c.run(args...)
	if err != nil {
		var exitErr *exec.ExitError
		if errors.As(err, &exitErr) && strings.Contains(stderr, "duplicate session") {
			return Session{}, ErrExists
		}
		return Session{}, fmt.Errorf("tmux new-session: %w: %s", err, strings.TrimSpace(stderr))
	}
	return parseSessionLine(strings.TrimRight(stdout, "\r\n"))
}

// Rename renames the session identified by id to newName. Renaming to its
// current name succeeds without error.
func (c *Client) Rename(id, newName string) error {
	if !validNameRe.MatchString(newName) {
		return ErrInvalidName
	}
	sess, ok, err := c.FindByID(id)
	if err != nil {
		return err
	}
	if !ok {
		return ErrNotFound
	}
	if sess.Name == newName {
		return nil
	}

	_, stderr, err := c.run("rename-session", "-t", sess.TmuxID, "--", newName)
	if err != nil {
		var exitErr *exec.ExitError
		if errors.As(err, &exitErr) {
			if strings.Contains(stderr, "duplicate session") {
				return ErrExists
			}
			if strings.Contains(stderr, "can't find session") || isNoServerErr(err, stderr) {
				return ErrNotFound
			}
		}
		return fmt.Errorf("tmux rename-session: %w: %s", err, strings.TrimSpace(stderr))
	}
	return nil
}

func (c *Client) killTmuxID(tmuxID string) error {
	_, stderr, err := c.run("kill-session", "-t", tmuxID)
	if err != nil {
		var exitErr *exec.ExitError
		if errors.As(err, &exitErr) && (strings.Contains(stderr, "can't find session") || isNoServerErr(err, stderr)) {
			return ErrNotFound
		}
		return fmt.Errorf("tmux kill-session: %w: %s", err, strings.TrimSpace(stderr))
	}
	return nil
}

// Kill kills the session with the exact given name.
func (c *Client) Kill(name string) error {
	sess, ok, err := c.Find(name)
	if err != nil {
		return err
	}
	if !ok {
		return ErrNotFound
	}
	return c.killTmuxID(sess.TmuxID)
}

// KillByID kills a session only when name and id refer to the exact same
// session in a single List() snapshot. If neither exists it returns
// ErrNotFound; in all other mismatch cases it returns ErrSessionChanged
// without killing anything.
func (c *Client) KillByID(name, id string) error {
	sessions, err := c.List()
	if err != nil {
		return err
	}
	var byName, byID Session
	var hasName, hasID bool
	for _, s := range sessions {
		if name != "" && s.Name == name {
			byName = s
			hasName = true
		}
		if id != "" && s.Key == id {
			byID = s
			hasID = true
		}
	}
	if !hasName && !hasID {
		return ErrNotFound
	}
	if !hasName || !hasID || byName.Key != byID.Key {
		return ErrSessionChanged
	}
	return c.killTmuxID(byID.TmuxID)
}

// History captures up to 10000 lines of scrollback from the active pane of the
// session identified by tmuxID (for example "$3").
func (c *Client) History(tmuxID string) (string, error) {
	exists, err := c.existsTmuxID(tmuxID)
	if err != nil {
		return "", err
	}
	if !exists {
		return "", ErrNotFound
	}

	stdout, stderr, err := c.run("capture-pane", "-p", "-J", "-S", "-10000", "-t", tmuxID+":")
	if err != nil {
		var exitErr *exec.ExitError
		if errors.As(err, &exitErr) && (strings.Contains(stderr, "can't find session") || isNoServerErr(err, stderr)) {
			return "", ErrNotFound
		}
		return "", fmt.Errorf("tmux capture-pane: %w: %s", err, strings.TrimSpace(stderr))
	}
	return stdout, nil
}

// AttachCmd builds the exec.Cmd to attach to the session identified by tmuxID
// (for example "$3") inside a PTY.
func (c *Client) AttachCmd(tmuxID string) *exec.Cmd {
	cmd := exec.Command("tmux", c.baseArgs("attach-session", "-t", tmuxID)...)
	cmd.Env = cleanEnv("TERM=xterm-256color")
	return cmd
}

type paneWheelState struct {
	mouseAny    int
	mouseSGR    int
	inMode      int
	width       int
	height      int
	alternateOn int
	historySize int
}

func parsePaneWheelState(out string) (paneWheelState, bool) {
	fields := strings.Fields(out)
	if len(fields) != 7 {
		return paneWheelState{}, false
	}
	var vals [7]int
	for i, f := range fields {
		v, err := strconv.Atoi(f)
		if err != nil {
			return paneWheelState{}, false
		}
		vals[i] = v
	}
	return paneWheelState{
		mouseAny:    vals[0],
		mouseSGR:    vals[1],
		inMode:      vals[2],
		width:       vals[3],
		height:      vals[4],
		alternateOn: vals[5],
		historySize: vals[6],
	}, true
}

func buildWheelSendKeysArgs(tmuxID string, up bool, n, width, height int) []string {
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
	args = append(args, "send-keys", "-t", tmuxID+":", "-H")
	for range n {
		args = append(args, oneHex...)
	}
	return args
}

// Wheel handles a wheel gesture on the active pane of the session identified
// by tmuxID (for example "$3"). When SGR mouse reporting is active and the
// pane is not in a tmux mode, it forwards n SGR mouse-wheel events and returns
// scrollback=false. When no mouse reporting is active, the pane is not in
// alternate screen or a tmux mode, the direction is up, and scrollback history
// exists, it sends nothing to the program and returns scrollback=true. In all
// other states it does nothing and returns scrollback=false.
func (c *Client) Wheel(tmuxID string, up bool, n int) (bool, error) {
	if tmuxID == "" || n <= 0 {
		return false, nil
	}
	stdout, stderr, err := c.run(
		"display-message", "-p", "-t", tmuxID+":",
		"#{mouse_any_flag} #{mouse_sgr_flag} #{pane_in_mode} #{pane_width} #{pane_height} #{alternate_on} #{history_size}",
	)
	if err != nil {
		return false, fmt.Errorf("tmux display-message: %w: %s", err, strings.TrimSpace(stderr))
	}
	st, ok := parsePaneWheelState(stdout)
	if !ok {
		return false, nil
	}
	if st.mouseAny == 1 && st.mouseSGR == 1 && st.inMode == 0 && st.width > 0 && st.height > 0 {
		args := buildWheelSendKeysArgs(tmuxID, up, n, st.width, st.height)
		_, stderr, err = c.run(args...)
		if err != nil {
			return false, fmt.Errorf("tmux send-keys: %w: %s", err, strings.TrimSpace(stderr))
		}
		return false, nil
	}
	if st.mouseAny == 0 && st.alternateOn == 0 && st.inMode == 0 && up && st.historySize > 0 {
		return true, nil
	}
	return false, nil
}
