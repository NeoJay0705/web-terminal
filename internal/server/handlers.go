package server

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"

	"web-terminal/internal/auth"
	"web-terminal/internal/tlsgate"
	"web-terminal/internal/tmux"
)

func (s *Server) handleLogin(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Password string `json:"password"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		var maxErr *http.MaxBytesError
		if errors.As(err, &maxErr) {
			writeJSON(w, http.StatusRequestEntityTooLarge, map[string]string{"error": "request body too large"})
			return
		}
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid request"})
		return
	}

	res, err := s.auth.Login(body.Password)
	if err != nil {
		s.logf("login error: %v", err)
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "internal error"})
		return
	}
	if res.RateLimited {
		writeJSON(w, http.StatusTooManyRequests, map[string]int{"retry_after_s": res.RetryAfterSec})
		return
	}
	if res.Invalid {
		writeJSON(w, http.StatusUnauthorized, map[string]int{"remaining": res.Remaining})
		return
	}

	http.SetCookie(w, auth.Cookie(res.Token))
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) handleLogout(w http.ResponseWriter, r *http.Request) {
	if err := s.auth.Logout(auth.TokenFromRequest(r)); err != nil {
		s.logf("logout error: %v", err)
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "internal error"})
		return
	}
	http.SetCookie(w, auth.ClearCookie())
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) handleMe(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{"pq": tlsgate.PQLabel(r.TLS), "voice": s.voice != nil})
}

type sessionResponse struct {
	ID      string `json:"id"`
	Name    string `json:"name"`
	Windows int    `json:"windows"`
	Others  int    `json:"others"`
}

func (s *Server) handleListSessions(w http.ResponseWriter, r *http.Request) {
	list, err := s.tmux.List()
	if err != nil {
		s.logf("list sessions error: %v", err)
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "internal error"})
		return
	}
	list = s.order.Apply(list)

	tokHash := hashToken(auth.TokenFromRequest(r))
	out := make([]sessionResponse, 0, len(list))
	for _, sess := range list {
		others := sess.Attached - s.attachedCount(sess.Key, tokHash)
		if others < 0 {
			others = 0
		}
		out = append(out, sessionResponse{
			ID:      sess.Key,
			Name:    sess.Name,
			Windows: sess.Windows,
			Others:  others,
		})
	}
	writeJSON(w, http.StatusOK, out)
}

func (s *Server) handleCreateSession(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Name string `json:"name"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil && !errors.Is(err, io.EOF) {
		var maxErr *http.MaxBytesError
		if errors.As(err, &maxErr) {
			writeJSON(w, http.StatusRequestEntityTooLarge, map[string]string{"error": "request body too large"})
			return
		}
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid request"})
		return
	}

	created, err := s.tmux.New(body.Name)
	if err != nil {
		switch {
		case errors.Is(err, tmux.ErrInvalidName):
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid name"})
		case errors.Is(err, tmux.ErrExists):
			writeJSON(w, http.StatusConflict, map[string]string{"error": "exists"})
		default:
			s.logf("create session error: %v", err)
			writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "internal error"})
		}
		return
	}

	writeJSON(w, http.StatusCreated, map[string]string{"id": created.Key, "name": created.Name})
}

func decodeStrictJSON(r *http.Request, dst any) error {
	dec := json.NewDecoder(r.Body)
	if err := dec.Decode(dst); err != nil {
		return err
	}
	if err := dec.Decode(&struct{}{}); !errors.Is(err, io.EOF) {
		return errors.New("trailing data")
	}
	return nil
}

func (s *Server) handleRenameSession(w http.ResponseWriter, r *http.Request) {
	var body struct {
		ID   string `json:"id"`
		Name string `json:"name"`
	}
	if err := decodeStrictJSON(r, &body); err != nil {
		var maxErr *http.MaxBytesError
		if errors.As(err, &maxErr) {
			writeJSON(w, http.StatusRequestEntityTooLarge, map[string]string{"error": "request body too large"})
			return
		}
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid request"})
		return
	}

	if err := s.tmux.Rename(body.ID, body.Name); err != nil {
		switch {
		case errors.Is(err, tmux.ErrInvalidName):
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid name"})
		case errors.Is(err, tmux.ErrNotFound):
			writeJSON(w, http.StatusNotFound, map[string]string{"error": "not found"})
		case errors.Is(err, tmux.ErrExists):
			writeJSON(w, http.StatusConflict, map[string]string{"error": "exists"})
		default:
			s.logf("rename session %q error: %v", body.ID, err)
			writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "internal error"})
		}
		return
	}

	s.notifyRename(body.ID, body.Name)
	writeJSON(w, http.StatusOK, map[string]string{"id": body.ID, "name": body.Name})
}

func (s *Server) handlePutSessionOrder(w http.ResponseWriter, r *http.Request) {
	var body struct {
		IDs []string `json:"ids"`
	}
	if err := decodeStrictJSON(r, &body); err != nil {
		var maxErr *http.MaxBytesError
		if errors.As(err, &maxErr) {
			writeJSON(w, http.StatusRequestEntityTooLarge, map[string]string{"error": "request body too large"})
			return
		}
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid request"})
		return
	}

	if err := s.order.Set(body.IDs, s.tmux.List); err != nil {
		if errors.Is(err, errInvalidOrder) {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid order"})
			return
		}
		s.logf("save session order error: %v", err)
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "internal error"})
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) handleDeleteSession(w http.ResponseWriter, r *http.Request) {
	name := r.PathValue("name")
	id := r.URL.Query().Get("id")
	var err error
	if id != "" {
		err = s.tmux.KillByID(name, id)
	} else {
		err = s.tmux.Kill(name)
	}
	if err != nil {
		switch {
		case errors.Is(err, tmux.ErrNotFound):
			writeJSON(w, http.StatusNotFound, map[string]string{"error": "not found"})
		case errors.Is(err, tmux.ErrSessionChanged):
			writeJSON(w, http.StatusConflict, map[string]string{"error": "session changed"})
		default:
			s.logf("delete session %q error: %v", name, err)
			writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "internal error"})
		}
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) handleSessionHistory(w http.ResponseWriter, r *http.Request) {
	name := r.PathValue("name")
	sess, ok, err := s.tmux.Find(name)
	if err != nil {
		s.logf("history %q error: %v", name, err)
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "internal error"})
		return
	}
	if !ok {
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "not found"})
		return
	}
	hist, err := s.tmux.History(sess.TmuxID)
	if err != nil {
		if errors.Is(err, tmux.ErrNotFound) {
			writeJSON(w, http.StatusNotFound, map[string]string{"error": "not found"})
			return
		}
		s.logf("history %q error: %v", name, err)
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "internal error"})
		return
	}
	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	w.WriteHeader(http.StatusOK)
	_, _ = io.WriteString(w, hist)
}

func (s *Server) handlePostSessionHistory(w http.ResponseWriter, r *http.Request) {
	name := r.PathValue("name")
	id := r.URL.Query().Get("id")

	var (
		sess tmux.Session
		ok   bool
		err  error
	)
	if id != "" {
		sess, ok, err = s.tmux.FindByID(id)
	} else {
		sess, ok, err = s.tmux.Find(name)
	}
	if err != nil {
		s.logf("post history (%q, %q) error: %v", name, id, err)
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "internal error"})
		return
	}
	if !ok {
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "not found"})
		return
	}
	hist, err := s.tmux.FullHistory(r.Context(), sess.TmuxID)
	if err != nil {
		if errors.Is(err, tmux.ErrNotFound) {
			writeJSON(w, http.StatusNotFound, map[string]string{"error": "not found"})
			return
		}
		if r.Context().Err() != nil {
			return
		}
		s.logf("post history (%q, %q) error: %v", name, id, err)
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "internal error"})
		return
	}
	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	w.WriteHeader(http.StatusOK)
	_, _ = io.WriteString(w, hist)
}
