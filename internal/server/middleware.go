package server

import (
	"encoding/json"
	"net/http"
	"strings"

	"web-terminal/internal/auth"
)

const (
	cspHeaderValue  = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'"
	maxAPIBodyBytes = 64 << 10 // 64 KiB

	voiceTranscribePath = "/api/voice/transcribe"
	maxVoiceBodyBytes   = 4 << 20 // 4 MiB; 2 min of 16 kHz mono 16-bit WAV is ~3.84 MB
)

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func securityHeadersMiddleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		h := w.Header()
		h.Set("Content-Security-Policy", cspHeaderValue)
		h.Set("X-Content-Type-Options", "nosniff")
		if strings.HasPrefix(r.URL.Path, "/api/") {
			h.Set("Cache-Control", "no-store")
		}
		next.ServeHTTP(w, r)
	})
}

func isWebSocketUpgrade(r *http.Request) bool {
	for _, v := range r.Header.Values("Upgrade") {
		for _, tok := range strings.Split(v, ",") {
			if strings.EqualFold(strings.TrimSpace(tok), "websocket") {
				return true
			}
		}
	}
	return false
}

func originCheckMiddleware(expectedOrigin string, next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		needsOrigin := (r.Method != http.MethodGet && r.Method != http.MethodHead) || isWebSocketUpgrade(r)
		if needsOrigin {
			origins := r.Header.Values("Origin")
			if len(origins) != 1 || origins[0] != expectedOrigin {
				writeJSON(w, http.StatusForbidden, map[string]string{"error": "forbidden"})
				return
			}
		}
		next.ServeHTTP(w, r)
	})
}

func apiBodyLimitMiddleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == voiceTranscribePath {
			r.Body = http.MaxBytesReader(w, r.Body, maxVoiceBodyBytes)
		} else if strings.HasPrefix(r.URL.Path, "/api/") {
			r.Body = http.MaxBytesReader(w, r.Body, maxAPIBodyBytes)
		}
		next.ServeHTTP(w, r)
	})
}

// RequireAuth wraps next so that requests without a valid login cookie receive
// 401 {"error":"unauthorized"}.
func RequireAuth(mgr *auth.Manager, next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if mgr == nil || !mgr.Valid(auth.TokenFromRequest(r)) {
			writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "unauthorized"})
			return
		}
		next.ServeHTTP(w, r)
	})
}

func (s *Server) requireAuth(next http.Handler) http.Handler {
	return RequireAuth(s.auth, next)
}
