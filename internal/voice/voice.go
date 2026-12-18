package voice

import (
	"context"
	"errors"
	"fmt"
)

// Error classes returned by Service.Transcribe (use errors.Is).
var (
	ErrBadAudio = errors.New("voice: bad audio")
	ErrNoSpeech = errors.New("voice: no speech")
	ErrQuota    = errors.New("voice: quota exhausted")
	ErrTimeout  = errors.New("voice: timeout")
	ErrFailed   = errors.New("voice: recognition failed")
)

// Transcriber turns a (trimmed) 16 kHz mono WAV file into text.
// *Worker implements it.
type Transcriber interface {
	Transcribe(ctx context.Context, wav []byte) (string, error)
}

// Service validates and trims uploaded audio before handing it to a backend.
type Service struct {
	backend Transcriber
}

// NewService returns a Service that sends speech to backend.
func NewService(backend Transcriber) *Service { return &Service{backend: backend} }

// Transcribe parses wav, trims silence with sens, and — only if speech is
// present — asks the backend for a transcript.
func (s *Service) Transcribe(ctx context.Context, wav []byte, sens Sensitivity) (string, error) {
	samples, err := ParseWAV(wav)
	if err != nil {
		return "", err
	}
	trimmed, speech := Trim(samples, sens)
	if !speech {
		return "", fmt.Errorf("%w: no speech detected", ErrNoSpeech)
	}
	return s.backend.Transcribe(ctx, EncodeWAV(trimmed))
}
