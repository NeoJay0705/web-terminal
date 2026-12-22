package tmux

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"fmt"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"
)

const (
	defaultTallTimerSec  = 10
	defaultTallReadLimit = 2500 * time.Millisecond
	tallPollInterval     = 40 * time.Millisecond
	tallWindowHeight     = 2000
	tallStableTailRows   = 60
	tallFooterCheckRows  = 12

	tallInspectFormat = "#{alternate_on}\t#{window_panes}\t#{pane_in_mode}\t#{window_id}\t#{pane_id}\t#{window_width}\t#{window_height}\t#{@wt_hist}\t#{pane_current_command}"
)

var (
	validWindowIDRe = regexp.MustCompile(`^@[0-9]+$`)
	validPaneIDRe   = regexp.MustCompile(`^%[0-9]+$`)
)

type tallWindowInfo struct {
	windowID   string
	paneID     string
	width      int
	height     int
	windowSize string
}

func (c *Client) timerSec() int {
	if c.histTimerSec > 0 {
		return c.histTimerSec
	}
	return defaultTallTimerSec
}

func (c *Client) readLimit() time.Duration {
	if c.histReadLimit > 0 {
		return c.histReadLimit
	}
	return defaultTallReadLimit
}

func isValidWindowSize(v string) bool {
	switch v {
	case "", "largest", "smallest", "manual", "latest":
		return true
	default:
		return false
	}
}

func parseTallInspect(out string) (tallWindowInfo, bool) {
	line := strings.TrimRight(out, "\r\n")
	parts := strings.Split(line, "\t")
	if len(parts) != 9 {
		return tallWindowInfo{}, false
	}
	if parts[0] != "1" || parts[1] != "1" || parts[2] != "0" {
		return tallWindowInfo{}, false
	}
	windowID, paneID := parts[3], parts[4]
	if !validWindowIDRe.MatchString(windowID) || !validPaneIDRe.MatchString(paneID) {
		return tallWindowInfo{}, false
	}
	w, err := strconv.Atoi(parts[5])
	if err != nil || w <= 0 {
		return tallWindowInfo{}, false
	}
	h, err := strconv.Atoi(parts[6])
	if err != nil || h <= 0 {
		return tallWindowInfo{}, false
	}
	if parts[7] != "" || parts[8] != "pi" {
		return tallWindowInfo{}, false
	}
	return tallWindowInfo{
		windowID: windowID,
		paneID:   paneID,
		width:    w,
		height:   h,
	}, true
}

func (c *Client) inspectTall(ctx context.Context, tmuxID string) (tallWindowInfo, bool, error) {
	stdout, _, err := c.runCtx(ctx, "display-message", "-p", "-t", tmuxID+":", tallInspectFormat)
	if err != nil {
		return tallWindowInfo{}, false, err
	}
	info, ok := parseTallInspect(stdout)
	if !ok {
		return tallWindowInfo{}, false, nil
	}
	locOut, _, err := c.runCtx(ctx, "show-options", "-wqv", "-t", info.windowID, "window-size")
	if err != nil {
		return tallWindowInfo{}, false, err
	}
	loc := strings.TrimRight(locOut, "\r\n")
	if !isValidWindowSize(loc) {
		return tallWindowInfo{}, false, nil
	}
	info.windowSize = loc
	return info, true, nil
}

func buildRestoreCmd(windowID string, width, height int, windowSize string) string {
	wsCmd := fmt.Sprintf("set-option -wu -t %s window-size", windowID)
	if windowSize != "" {
		wsCmd = fmt.Sprintf("set-option -w -t %s window-size %s", windowID, windowSize)
	}
	return fmt.Sprintf(
		"resize-window -t %s -x %d -y %d ; %s ; set-option -wu -t %s @wt_hist",
		windowID, width, height, wsCmd, windowID,
	)
}

func randomHexToken() (string, error) {
	var b [8]byte
	if _, err := rand.Read(b[:]); err != nil {
		return "", err
	}
	return hex.EncodeToString(b[:]), nil
}

// beginTall arms the safety timer and resizes the window in a single tmux
// invocation so the restore timer is guaranteed to exist before resizing.
func (c *Client) beginTall(ctx context.Context, info tallWindowInfo, token, restoreCmd string) error {
	// Double '#' is required because run-shell expands formats once before
	// invoking if-shell.
	timerCmd := fmt.Sprintf("if-shell -F -t %s '##{==:##{@wt_hist},%s}' '%s'", info.windowID, token, restoreCmd)
	_, stderr, err := c.runCtx(
		ctx,
		"set-option", "-w", "-t", info.windowID, "@wt_hist", token, ";",
		"run-shell", "-b", "-d", strconv.Itoa(c.timerSec()), "-C", timerCmd, ";",
		"resize-window", "-t", info.windowID, "-x", strconv.Itoa(info.width), "-y", strconv.Itoa(tallWindowHeight),
	)
	if err != nil {
		return fmt.Errorf("tmux begin tall: %w: %s", err, strings.TrimSpace(stderr))
	}
	return nil
}

// restoreTall runs the token-guarded restore using a fresh non-cancelled
// context so it still executes if the request context was cancelled.
func (c *Client) restoreTall(windowID, token, restoreCmd string) {
	cond := fmt.Sprintf("#{==:#{@wt_hist},%s}", token)
	_, _, _ = c.run("if-shell", "-F", "-t", windowID, cond, restoreCmd)
}

func tallCaptureParts(captured string) (head string, footerNonBlank bool, ok bool) {
	lines := strings.Split(strings.TrimSuffix(captured, "\n"), "\n")
	if len(lines) <= tallStableTailRows {
		return "", false, false
	}
	head = strings.Join(lines[:len(lines)-tallStableTailRows], "\n")
	tailStart := len(lines) - tallFooterCheckRows
	if tailStart < 0 {
		tailStart = 0
	}
	for _, row := range lines[tailStart:] {
		if strings.TrimSpace(row) != "" {
			footerNonBlank = true
			break
		}
	}
	return head, footerNonBlank, true
}

func (c *Client) pollTall(ctx context.Context, paneID string) (string, bool, error) {
	pollCtx, cancel := context.WithTimeout(ctx, c.readLimit())
	defer cancel()

	ticker := time.NewTicker(tallPollInterval)
	defer ticker.Stop()

	var prevHead string
	var hasPrev bool
	for {
		select {
		case <-pollCtx.Done():
			return "", false, pollCtx.Err()
		case <-ticker.C:
			stdout, stderr, err := c.runCtx(pollCtx, "capture-pane", "-p", "-t", paneID)
			if err != nil {
				return "", false, fmt.Errorf("tmux capture-pane: %w: %s", err, strings.TrimSpace(stderr))
			}
			head, footerNonBlank, ok := tallCaptureParts(stdout)
			if !ok || !footerNonBlank {
				hasPrev = false
				continue
			}
			if hasPrev && head == prevHead {
				return stdout, true, nil
			}
			prevHead = head
			hasPrev = true
		}
	}
}

func (c *Client) captureTall(ctx context.Context, info tallWindowInfo) (string, bool, error) {
	token, err := randomHexToken()
	if err != nil {
		return "", false, err
	}
	restoreCmd := buildRestoreCmd(info.windowID, info.width, info.height, info.windowSize)
	defer c.restoreTall(info.windowID, token, restoreCmd)

	if err := c.beginTall(ctx, info, token, restoreCmd); err != nil {
		return "", false, err
	}
	return c.pollTall(ctx, info.paneID)
}

// FullHistory returns the scrollback history of the session identified by
// tmuxID. When the active pane is running Pi in a single-pane alternate-screen
// window, it temporarily expands the window to 2000 rows to capture the full
// conversation, restores the window via a token-guarded command (backed by a
// tmux timer if this process dies), and cleans the captured text. Otherwise,
// or on timeout/error, it falls back to History.
func (c *Client) FullHistory(ctx context.Context, tmuxID string) (string, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return "", err
	}

	c.histMu.Lock()
	defer c.histMu.Unlock()

	if err := ctx.Err(); err != nil {
		return "", err
	}

	// display-message -t '$99:' returns success for a missing id, so verify
	// existence via List().
	exists, err := c.existsTmuxID(tmuxID)
	if err != nil {
		return "", err
	}
	if !exists {
		return "", ErrNotFound
	}

	info, eligible, err := c.inspectTall(ctx, tmuxID)
	if ctx.Err() != nil {
		return "", ctx.Err()
	}
	if err != nil || !eligible {
		return c.History(tmuxID)
	}

	raw, settled, err := c.captureTall(ctx, info)
	if ctx.Err() != nil {
		return "", ctx.Err()
	}
	if err == nil && settled {
		return cleanTall(raw, info.height), nil
	}
	return c.History(tmuxID)
}

func isScrollbarRune(r rune) bool {
	return r == '│' || r == '┃' || r == '█'
}

// cleanTall removes Pi's right-edge scrollbar when it spans at least 90% of
// rows consecutively from row 0, trims trailing spaces on every row, and
// collapses runs of blank rows longer than origHeight to a single blank row.
func cleanTall(text string, origHeight int) string {
	if text == "" {
		return ""
	}
	hadTrailingNewline := strings.HasSuffix(text, "\n")
	lines := strings.Split(strings.TrimSuffix(text, "\n"), "\n")

	scrollCount := 0
	for _, line := range lines {
		r, size := utf8.DecodeLastRuneInString(line)
		if size == 0 || !isScrollbarRune(r) {
			break
		}
		scrollCount++
	}
	if len(lines) > 0 && scrollCount*10 >= len(lines)*9 {
		for i := 0; i < scrollCount; i++ {
			_, size := utf8.DecodeLastRuneInString(lines[i])
			lines[i] = lines[i][:len(lines[i])-size]
		}
	}

	for i, line := range lines {
		lines[i] = strings.TrimRight(line, " ")
	}

	out := make([]string, 0, len(lines))
	blankRun := 0
	flushBlanks := func() {
		if blankRun == 0 {
			return
		}
		if blankRun > origHeight {
			out = append(out, "")
		} else {
			for range blankRun {
				out = append(out, "")
			}
		}
		blankRun = 0
	}
	for _, line := range lines {
		if line == "" {
			blankRun++
			continue
		}
		flushBlanks()
		out = append(out, line)
	}
	flushBlanks()

	res := strings.Join(out, "\n")
	if hadTrailingNewline {
		res += "\n"
	}
	return res
}
