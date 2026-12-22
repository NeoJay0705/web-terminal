package server

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/coder/websocket"
	"github.com/creack/pty"

	"web-terminal/internal/auth"
	"web-terminal/internal/tmux"
)

const (
	wsReadLimit = 64 << 10 // 64 KiB

	wsStatusUnauthorized websocket.StatusCode = 4401
	wsStatusSessionEnded websocket.StatusCode = 4404

	wsDefaultCols = 80
	wsDefaultRows = 24
	wsMinDim      = 1
	wsMaxDim      = 1000

	wsMinWheel = 1
	wsMaxWheel = 10

	procExitTimeout = 3 * time.Second
)

func hashToken(token string) string {
	sum := sha256.Sum256([]byte(token))
	return hex.EncodeToString(sum[:])
}

func (s *Server) incAttach(session, tokenHash string) {
	s.attachMu.Lock()
	s.attached[attachKey{session: session, tokenHash: tokenHash}]++
	s.attachMu.Unlock()
}

func (s *Server) decAttach(session, tokenHash string) {
	k := attachKey{session: session, tokenHash: tokenHash}
	s.attachMu.Lock()
	if n := s.attached[k]; n <= 1 {
		delete(s.attached, k)
	} else {
		s.attached[k] = n - 1
	}
	s.attachMu.Unlock()
}

func (s *Server) attachedCount(session, tokenHash string) int {
	s.attachMu.Lock()
	n := s.attached[attachKey{session: session, tokenHash: tokenHash}]
	s.attachMu.Unlock()
	return n
}

func (s *Server) registerRename(sessionID string) chan string {
	ch := make(chan string, 1)
	s.attachMu.Lock()
	if s.renameSubs[sessionID] == nil {
		s.renameSubs[sessionID] = make(map[chan string]struct{})
	}
	s.renameSubs[sessionID][ch] = struct{}{}
	s.attachMu.Unlock()
	return ch
}

func (s *Server) unregisterRename(sessionID string, ch chan string) {
	s.attachMu.Lock()
	if subs := s.renameSubs[sessionID]; subs != nil {
		delete(subs, ch)
		if len(subs) == 0 {
			delete(s.renameSubs, sessionID)
		}
	}
	s.attachMu.Unlock()
}

func (s *Server) notifyRename(sessionID, newName string) {
	s.attachMu.Lock()
	subs := make([]chan string, 0, len(s.renameSubs[sessionID]))
	for ch := range s.renameSubs[sessionID] {
		subs = append(subs, ch)
	}
	s.attachMu.Unlock()

	for _, ch := range subs {
		// Capacity 1: drop an unread older name so the latest name wins.
		for {
			select {
			case ch <- newName:
				goto next
			default:
				select {
				case <-ch:
				default:
				}
			}
		}
	next:
	}
}

func parseDim(raw string, def int) uint16 {
	if raw == "" {
		return uint16(def)
	}
	n, err := strconv.Atoi(raw)
	if err != nil {
		return uint16(def)
	}
	return clampDim(n)
}

func clampDim(n int) uint16 {
	if n < wsMinDim {
		return wsMinDim
	}
	if n > wsMaxDim {
		return wsMaxDim
	}
	return uint16(n)
}

type wsControl struct {
	Type string          `json:"t"`
	Cols *int            `json:"cols"`
	Rows *int            `json:"rows"`
	Dir  string          `json:"dir"`
	N    json.RawMessage `json:"n"`
}

func parseWheel(dir string, rawN json.RawMessage) (up bool, n int, ok bool) {
	switch dir {
	case "up":
		up = true
	case "down":
		up = false
	default:
		return false, 0, false
	}
	raw := strings.TrimSpace(string(rawN))
	if raw == "" {
		return false, 0, false
	}
	val, err := strconv.Atoi(raw)
	if err != nil || val < wsMinWheel || val > wsMaxWheel {
		return false, 0, false
	}
	return up, val, true
}

func (s *Server) handleWS(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	sessionName := q.Get("session")

	var (
		sess     tmux.Session
		ok       bool
		err      error
		renameCh chan string
	)
	if id := q.Get("id"); id != "" {
		// The id alone decides: another session may have taken the name. Subscribe
		// before the lookup so that a rename in between is not lost.
		renameCh = s.registerRename(id)
		defer s.unregisterRename(id, renameCh)
		sess, ok, err = s.tmux.FindByID(id)
	} else {
		sess, ok, err = s.tmux.Find(sessionName)
	}
	if err != nil {
		s.logf("ws check session %q: %v", sessionName, err)
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "internal error"})
		return
	}
	if !ok {
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "not found"})
		return
	}
	sessionID := sess.Key
	tmuxID := sess.TmuxID
	currentName := sess.Name

	cols := parseDim(q.Get("cols"), wsDefaultCols)
	rows := parseDim(q.Get("rows"), wsDefaultRows)

	// Keep coder/websocket default origin verification (our middleware already ran).
	conn, err := websocket.Accept(w, r, nil)
	if err != nil {
		return
	}
	conn.SetReadLimit(wsReadLimit)

	s.wsWG.Add(1)
	defer s.wsWG.Done()

	token := auth.TokenFromRequest(r)
	tokenHash := hashToken(token)

	// Track attachment before starting tmux and decrement only after tmux is
	// reaped, avoiding transient over-counting in GET /api/sessions.
	s.incAttach(sessionID, tokenHash)
	defer s.decAttach(sessionID, tokenHash)

	if renameCh == nil {
		renameCh = s.registerRename(sessionID)
		defer s.unregisterRename(sessionID, renameCh)
	}

	ioCtx := s.baseCtx
	sendSessionName := func(name string) error {
		payload, err := json.Marshal(struct {
			Type string `json:"t"`
			Name string `json:"name"`
		}{Type: "session", Name: name})
		if err != nil {
			return err
		}
		return conn.Write(ioCtx, websocket.MessageText, payload)
	}
	// Found by id under another name: tell the page at once. A failed write also
	// fails the read loop below, which ends the connection.
	if currentName != sessionName {
		_ = sendSessionName(currentName)
	}

	cmd := s.tmux.AttachCmd(tmuxID)
	ptmx, err := pty.StartWithSize(cmd, &pty.Winsize{Cols: cols, Rows: rows})
	if err != nil {
		s.logf("ws pty start %q (%s): %v", sessionName, tmuxID, err)
		_ = conn.Close(websocket.StatusInternalError, "pty start failed")
		return
	}

	procExited := make(chan struct{})
	go func() {
		_ = cmd.Wait()
		close(procExited)
	}()

	var closePTYOnce sync.Once
	closePTY := func() {
		closePTYOnce.Do(func() {
			_ = ptmx.Close()
		})
	}

	var reapOnce sync.Once
	reapProc := func() {
		reapOnce.Do(func() {
			closePTY()
			select {
			case <-procExited:
				return
			default:
			}
			// creack/pty opens /dev/ptmx in blocking mode on Linux, so
			// ptmx.Close() may wait for a blocked Read() before closing the
			// underlying fd. Sending SIGHUP delivers the same hangup signal to
			// tmux so it detaches cleanly (keeping the session) and closes the
			// slave side immediately.
			if cmd.Process != nil {
				_ = cmd.Process.Signal(syscall.SIGHUP)
			}
			select {
			case <-procExited:
			case <-time.After(procExitTimeout):
				if cmd.Process != nil {
					_ = cmd.Process.Kill()
				}
				<-procExited
			}
		})
	}

	// PTY -> WebSocket binary frames (blocking writes provide natural backpressure).
	ptyReadDone := make(chan struct{})
	go func() {
		defer close(ptyReadDone)
		buf := make([]byte, 32*1024)
		send := true
		for {
			n, rerr := ptmx.Read(buf)
			if n > 0 && send {
				// After a failed write keep reading and discard: a tmux client
				// blocked on its output might not read its input.
				send = conn.Write(ioCtx, websocket.MessageBinary, buf[:n]) == nil
			}
			if rerr != nil {
				return
			}
		}
	}()

	// Server-side idle timeout: close normally if no message of any kind arrives.
	idleTimeout := s.idleTimeout
	var timerMu sync.Mutex
	timerStopped := false
	idleTimer := time.AfterFunc(idleTimeout, func() {
		_ = conn.Close(websocket.StatusNormalClosure, "idle timeout")
	})
	resetIdle := func() {
		timerMu.Lock()
		if !timerStopped {
			idleTimer.Reset(idleTimeout)
		}
		timerMu.Unlock()
	}
	stopIdle := func() {
		timerMu.Lock()
		timerStopped = true
		idleTimer.Stop()
		timerMu.Unlock()
	}

	// WebSocket -> PTY binary data + JSON text control messages.
	wsReadDone := make(chan struct{})
	go func() {
		defer close(wsReadDone)
		for {
			msgType, data, rerr := conn.Read(ioCtx)
			if rerr != nil {
				return
			}
			resetIdle()

			switch msgType {
			case websocket.MessageBinary:
				if len(data) > 0 {
					// If PTY write fails because tmux exited, let procExited
					// send the proper 4404/1000 close status.
					_, _ = ptmx.Write(data)
				}
			case websocket.MessageText:
				var ctrl wsControl
				if err := json.Unmarshal(data, &ctrl); err != nil {
					continue // ignore malformed control
				}
				switch ctrl.Type {
				case "resize":
					if ctrl.Cols != nil && ctrl.Rows != nil {
						_ = pty.Setsize(ptmx, &pty.Winsize{
							Cols: clampDim(*ctrl.Cols),
							Rows: clampDim(*ctrl.Rows),
						})
					}
				case "ping":
					if !s.auth.Valid(token) {
						stopIdle()
						_ = conn.Close(wsStatusUnauthorized, "unauthorized")
						return
					}
					if werr := conn.Write(ioCtx, websocket.MessageText, []byte(`{"t":"pong"}`)); werr != nil {
						return
					}
				case "wheel":
					if up, n, ok := parseWheel(ctrl.Dir, ctrl.N); ok {
						if scrollback, err := s.tmux.Wheel(tmuxID, up, n); err == nil && scrollback {
							if werr := conn.Write(ioCtx, websocket.MessageText, []byte(`{"t":"scrollback"}`)); werr != nil {
								return
							}
						}
					}
				default:
					// ignore unknown control
				}
			}
		}
	}()

	defer func() {
		stopIdle()
		_ = conn.CloseNow()
		waitInputRead(ioCtx, cmd.Process.Pid, wsReadDone, procExited)
		reapProc()
		<-ptyReadDone
		<-wsReadDone
	}()

	authCheckInterval := s.authCheckInterval
	if authCheckInterval <= 0 {
		authCheckInterval = DefaultWSAuthCheckInterval
	}
	authTicker := time.NewTicker(authCheckInterval)
	defer authTicker.Stop()

	for {
		select {
		case <-wsReadDone:
			// Client disconnected, ping failed auth (4401), or idle timeout fired (1000).
			return
		case newName := <-renameCh:
			if newName != currentName {
				currentName = newName
				if werr := sendSessionName(newName); werr != nil {
					return
				}
			}
		case <-procExited:
			stopIdle()
			// Drain any final PTY output before sending the WebSocket close frame.
			select {
			case <-ptyReadDone:
			case <-time.After(500 * time.Millisecond):
				closePTY()
			}
			_, stillExists, err := s.tmux.FindByID(sessionID)
			if err == nil && !stillExists {
				_ = conn.Close(wsStatusSessionEnded, "session ended")
			} else {
				_ = conn.Close(websocket.StatusNormalClosure, "")
			}
			return
		case <-authTicker.C:
			if !s.auth.Valid(token) {
				stopIdle()
				_ = conn.Close(wsStatusUnauthorized, "unauthorized")
				return
			}
			if cur, ok, err := s.tmux.FindByID(sessionID); err == nil && ok && cur.Name != currentName {
				currentName = cur.Name
				if werr := sendSessionName(cur.Name); werr != nil {
					return
				}
			}
		case <-ioCtx.Done():
			stopIdle()
			_ = conn.Close(websocket.StatusGoingAway, "server shutting down")
			return
		}
	}
}
