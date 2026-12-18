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

	tokHash := hashToken(auth.TokenFromRequest(r))
	out := make([]sessionResponse, 0, len(list))
	for _, sess := range list {
		others := sess.Attached - s.attachedCount(sess.Name, tokHash)
		if others < 0 {
			others = 0
		}
		out = append(out, sessionResponse{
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

	writeJSON(w, http.StatusCreated, map[string]string{"name": created})
}

func (s *Server) handleDeleteSession(w http.ResponseWriter, r *http.Request) {
	name := r.PathValue("name")
	if err := s.tmux.Kill(name); err != nil {
		if errors.Is(err, tmux.ErrNotFound) {
			writeJSON(w, http.StatusNotFound, map[string]string{"error": "not found"})
			return
		}
		s.logf("delete session %q error: %v", name, err)
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "internal error"})
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) handleSessionHistory(w http.ResponseWriter, r *http.Request) {
	name := r.PathValue("name")
	hist, err := s.tmux.History(name)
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
