package server

import (
	"context"
	"errors"
	"io"
	"net/http"
	"time"

	"web-terminal/internal/voice"
)

// voiceRequestTimeout bounds one transcription. It starts after the request
// body has been read, so a slow upload does not eat into it.
const voiceRequestTimeout = 30 * time.Second

func (s *Server) handleVoiceTranscribe(w http.ResponseWriter, r *http.Request) {
	sens, err := voice.ParseSensitivity(r.URL.Query().Get("sens"))
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "bad_request"})
		return
	}

	wav, err := io.ReadAll(r.Body)
	if err != nil {
		var maxErr *http.MaxBytesError
		if errors.As(err, &maxErr) {
			writeJSON(w, http.StatusRequestEntityTooLarge, map[string]string{"error": "too_large"})
			return
		}
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "bad_audio"})
		return
	}

	ctx, cancel := context.WithTimeout(r.Context(), voiceRequestTimeout)
	defer cancel()
	t0 := time.Now()
	text, err := s.voice.Transcribe(ctx, wav, sens)
	if err != nil {
		status, code := voiceError(err)
		// Log only the duration and the error class, never audio or text.
		s.logf("voice transcribe: %s in %s", code, time.Since(t0).Round(time.Millisecond))
		writeJSON(w, status, map[string]string{"error": code})
		return
	}
	s.logf("voice transcribe: ok in %s", time.Since(t0).Round(time.Millisecond))
	writeJSON(w, http.StatusOK, map[string]string{"text": text})
}

func voiceError(err error) (int, string) {
	switch {
	case errors.Is(err, voice.ErrBadAudio):
		return http.StatusBadRequest, "bad_audio"
	case errors.Is(err, voice.ErrNoSpeech):
		return http.StatusUnprocessableEntity, "no_speech"
	case errors.Is(err, voice.ErrQuota):
		return http.StatusTooManyRequests, "quota"
	case errors.Is(err, voice.ErrTimeout), errors.Is(err, context.DeadlineExceeded):
		return http.StatusGatewayTimeout, "timeout"
	default:
		return http.StatusBadGateway, "failed"
	}
}
