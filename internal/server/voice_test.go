package server_test

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"strings"
	"sync"
	"testing"
	"time"

	"web-terminal/internal/voice"
)

// fakeWorker stands in for the agy worker behind the real voice.Service.
type fakeWorker struct {
	mu       sync.Mutex
	calls    int
	lastLen  int
	deadline time.Time
	text     string
	err      error
}

func (f *fakeWorker) Transcribe(ctx context.Context, wav []byte) (string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.calls++
	f.lastLen = len(wav)
	f.deadline, _ = ctx.Deadline()
	return f.text, f.err
}

func (f *fakeWorker) callCount() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.calls
}

// errVoice is a server.Voice returning a fixed error (bypasses Service).
type errVoice struct{ err error }

func (e errVoice) Transcribe(context.Context, []byte, voice.Sensitivity) (string, error) {
	return "", e.err
}

// recordingVoice records calls and the sensitivity passed to server.Voice.
type recordingVoice struct {
	mu       sync.Mutex
	calls    int
	lastSens voice.Sensitivity
	text     string
}

func (r *recordingVoice) Transcribe(_ context.Context, _ []byte, sens voice.Sensitivity) (string, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.calls++
	r.lastSens = sens
	return r.text, nil
}

func (r *recordingVoice) snapshot() (int, voice.Sensitivity) {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.calls, r.lastSens
}

func toneWAV(seconds float64) []byte {
	n := int(seconds * voice.SampleRate)
	s := make([]int16, n)
	peak := math.Pow(10, -20.0/20) * math.Sqrt2 * 32768
	for i := range s {
		s[i] = int16(peak * math.Sin(2*math.Pi*440*float64(i)/voice.SampleRate))
	}
	return voice.EncodeWAV(s)
}

func silenceWAV(seconds float64) []byte {
	return voice.EncodeWAV(make([]int16, int(seconds*voice.SampleRate)))
}

func loginCookie(t *testing.T, h *testHarness, pw string) *http.Cookie {
	t.Helper()
	resp := h.postLogin(t, pw, h.origin)
	resp.Body.Close()
	c, _ := findAuthCookie(t, resp)
	if resp.StatusCode != http.StatusNoContent || c == nil {
		t.Fatalf("login failed: %d", resp.StatusCode)
	}
	return c
}

func postVoice(t *testing.T, h *testHarness, cookie *http.Cookie, origin string, body []byte) (int, string) {
	t.Helper()
	return postVoiceQuery(t, h, cookie, origin, "", body)
}

func postVoiceQuery(t *testing.T, h *testHarness, cookie *http.Cookie, origin, query string, body []byte) (int, string) {
	t.Helper()
	u := h.baseURL + "/api/voice/transcribe"
	if query != "" {
		u += "?" + query
	}
	req, err := http.NewRequest(http.MethodPost, u, bytes.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Content-Type", "audio/wav")
	if origin != "" {
		req.Header.Set("Origin", origin)
	}
	if cookie != nil {
		req.AddCookie(cookie)
	}
	resp, err := h.client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	b, _ := io.ReadAll(resp.Body)
	return resp.StatusCode, strings.TrimSpace(string(b))
}

func TestVV3VoiceEndpoint(t *testing.T) {
	const pw = "correct-horse-battery"
	fw := &fakeWorker{text: "你好 world"}
	h := startTestServerVoice(t, pw, voice.NewService(fw))
	cookie := loginCookie(t, h, pw)

	t.Run("unauthenticated is 401", func(t *testing.T) {
		code, body := postVoice(t, h, nil, h.origin, toneWAV(1))
		if code != http.StatusUnauthorized || body != `{"error":"unauthorized"}` {
			t.Fatalf("got %d %s", code, body)
		}
		if fw.callCount() != 0 {
			t.Fatal("worker called without auth")
		}
	})

	t.Run("origin check applies", func(t *testing.T) {
		code, _ := postVoice(t, h, cookie, "", toneWAV(1))
		if code != http.StatusForbidden {
			t.Fatalf("status = %d, want 403", code)
		}
		if fw.callCount() != 0 {
			t.Fatal("worker called without Origin")
		}
	})

	t.Run("2 minute WAV passes the body limit", func(t *testing.T) {
		wav := toneWAV(120)
		if len(wav) < 3_800_000 || len(wav) >= 4<<20 {
			t.Fatalf("test setup: wav is %d bytes", len(wav))
		}
		before := fw.callCount()
		code, body := postVoice(t, h, cookie, h.origin, wav)
		if code != http.StatusOK {
			t.Fatalf("got %d %s", code, body)
		}
		var got map[string]string
		if err := json.Unmarshal([]byte(body), &got); err != nil || got["text"] != "你好 world" {
			t.Fatalf("body = %s", body)
		}
		if fw.callCount() != before+1 || fw.lastLen < 3_000_000 {
			t.Fatalf("worker calls=%d lastLen=%d", fw.callCount(), fw.lastLen)
		}
		// The 30 s limit is applied (and starts after the body was read).
		if rem := time.Until(fw.deadline); rem < 25*time.Second || rem > 30*time.Second {
			t.Fatalf("remaining deadline = %s, want ~30 s", rem)
		}
	})

	t.Run("over 4 MiB is 413", func(t *testing.T) {
		before := fw.callCount()
		code, body := postVoice(t, h, cookie, h.origin, make([]byte, 4<<20+1024))
		if code != http.StatusRequestEntityTooLarge || body != `{"error":"too_large"}` {
			t.Fatalf("got %d %s", code, body)
		}
		if fw.callCount() != before {
			t.Fatal("worker called for an oversized body")
		}
	})

	t.Run("no speech is 422 and the worker is not called", func(t *testing.T) {
		before := fw.callCount()
		code, body := postVoice(t, h, cookie, h.origin, silenceWAV(3))
		if code != http.StatusUnprocessableEntity || body != `{"error":"no_speech"}` {
			t.Fatalf("got %d %s", code, body)
		}
		if fw.callCount() != before {
			t.Fatal("worker called although there was no speech")
		}
	})

	t.Run("bad audio is 400", func(t *testing.T) {
		before := fw.callCount()
		for name, body := range map[string][]byte{
			"garbage": []byte("definitely not a wav"),
			"empty":   {},
			"44.1kHz": func() []byte { b := toneWAV(1); b[24], b[25], b[26] = 0x44, 0xac, 0; return b }(),
			"cut":     toneWAV(1)[:5000],
		} {
			code, resp := postVoice(t, h, cookie, h.origin, body)
			if code != http.StatusBadRequest || resp != `{"error":"bad_audio"}` {
				t.Fatalf("%s: got %d %s", name, code, resp)
			}
		}
		if fw.callCount() != before {
			t.Fatal("worker called for bad audio")
		}
	})

	t.Run("other /api/ routes keep the 64 KiB limit", func(t *testing.T) {
		huge := `{"password":"` + strings.Repeat("a", 70*1024) + `"}`
		req, _ := http.NewRequest(http.MethodPost, h.baseURL+"/api/login", strings.NewReader(huge))
		req.Header.Set("Origin", h.origin)
		resp, err := h.client.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		if resp.StatusCode != http.StatusRequestEntityTooLarge {
			t.Fatalf("status = %d, want 413", resp.StatusCode)
		}
		// A voice-sized body on another path is also refused.
		req, _ = http.NewRequest(http.MethodPost, h.baseURL+"/api/sessions", strings.NewReader(`{"name":"`+strings.Repeat("a", 200*1024)+`"}`))
		req.Header.Set("Origin", h.origin)
		req.AddCookie(cookie)
		resp, err = h.client.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		if resp.StatusCode != http.StatusRequestEntityTooLarge {
			t.Fatalf("/api/sessions big body status = %d, want 413", resp.StatusCode)
		}
	})
}

func TestVV3VoiceErrorMapping(t *testing.T) {
	const pw = "correct-horse-battery"
	cases := []struct {
		name string
		err  error
		code int
		body string
	}{
		{"quota", fmt.Errorf("%w: x", voice.ErrQuota), 429, `{"error":"quota"}`},
		{"timeout", fmt.Errorf("%w: x", voice.ErrTimeout), 504, `{"error":"timeout"}`},
		{"context deadline", context.DeadlineExceeded, 504, `{"error":"timeout"}`},
		{"failed", fmt.Errorf("%w: x", voice.ErrFailed), 502, `{"error":"failed"}`},
		{"unclassified", errors.New("boom"), 502, `{"error":"failed"}`},
		{"empty transcript", fmt.Errorf("%w: x", voice.ErrNoSpeech), 422, `{"error":"no_speech"}`},
		{"bad audio", fmt.Errorf("%w: x", voice.ErrBadAudio), 400, `{"error":"bad_audio"}`},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			// Real Service in front of a failing worker: the worker error passes through.
			h := startTestServerVoice(t, pw, voice.NewService(&fakeWorker{err: tc.err}))
			cookie := loginCookie(t, h, pw)
			code, body := postVoice(t, h, cookie, h.origin, toneWAV(1))
			if code != tc.code || body != tc.body {
				t.Fatalf("got %d %s, want %d %s", code, body, tc.code, tc.body)
			}
		})
	}
}

func TestVV3MeReportsVoice(t *testing.T) {
	const pw = "correct-horse-battery"
	for _, enabled := range []bool{true, false} {
		var h *testHarness
		if enabled {
			h = startTestServerVoice(t, pw, voice.NewService(&fakeWorker{}))
		} else {
			h = startTestServer(t, pw)
		}
		cookie := loginCookie(t, h, pw)
		resp := h.getMe(t, cookie)
		body, _ := io.ReadAll(resp.Body)
		resp.Body.Close()
		var me map[string]any
		if err := json.Unmarshal(body, &me); err != nil {
			t.Fatal(err)
		}
		if me["voice"] != enabled {
			t.Fatalf("enabled=%v: /api/me = %s", enabled, body)
		}
		if _, ok := me["pq"].(string); !ok {
			t.Fatalf("pq missing: %s", body)
		}
		if !enabled {
			// Route is not registered when voice is disabled.
			code, _ := postVoice(t, h, cookie, h.origin, toneWAV(1))
			if code == http.StatusOK || code == http.StatusUnauthorized {
				t.Fatalf("disabled voice route answered %d", code)
			}
		}
	}
}

func TestVV3cVoiceSensitivity(t *testing.T) {
	const pw = "correct-horse-battery"
	rv := &recordingVoice{text: "ok"}
	h := startTestServerVoice(t, pw, rv)
	cookie := loginCookie(t, h, pw)
	wav := toneWAV(1)

	valid := []struct {
		name  string
		query string
		want  voice.Sensitivity
	}{
		{"missing sens defaults to normal", "", voice.SensNormal},
		{"empty sens defaults to normal", "sens=", voice.SensNormal},
		{"explicit normal", "sens=normal", voice.SensNormal},
		{"high", "sens=high", voice.SensHigh},
		{"low", "sens=low", voice.SensLow},
	}
	for _, tc := range valid {
		t.Run(tc.name, func(t *testing.T) {
			before, _ := rv.snapshot()
			code, body := postVoiceQuery(t, h, cookie, h.origin, tc.query, wav)
			if code != http.StatusOK || body != `{"text":"ok"}` {
				t.Fatalf("got %d %s", code, body)
			}
			calls, got := rv.snapshot()
			if calls != before+1 || got != tc.want {
				t.Fatalf("calls=%d (want %d), sens=%q (want %q)", calls, before+1, got, tc.want)
			}
		})
	}

	for _, bad := range []string{"sens=bogus", "sens=HIGH", "sens=medium"} {
		t.Run("invalid "+bad, func(t *testing.T) {
			before, _ := rv.snapshot()
			code, body := postVoiceQuery(t, h, cookie, h.origin, bad, wav)
			if code != http.StatusBadRequest || body != `{"error":"bad_request"}` {
				t.Fatalf("got %d %s, want 400 bad_request", code, body)
			}
			if calls, _ := rv.snapshot(); calls != before {
				t.Fatalf("voice called on invalid sens (%d -> %d)", before, calls)
			}
		})
	}
}
