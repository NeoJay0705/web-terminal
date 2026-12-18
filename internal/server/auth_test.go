package server_test

import (
	"bytes"
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"web-terminal/internal/auth"
	"web-terminal/internal/server"
	"web-terminal/internal/tlsgate"
	"web-terminal/internal/tsapi"
	"web-terminal/internal/tsapi/tsapitest"
	"web-terminal/web"
)

const wantCSP = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'"

type testClock struct {
	mu sync.Mutex
	t  time.Time
}

func newTestClock() *testClock {
	return &testClock{t: time.Date(2026, 12, 18, 12, 0, 0, 0, time.UTC)}
}

func (c *testClock) Now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.t
}

func (c *testClock) Advance(d time.Duration) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.t = c.t.Add(d)
}

type testHarness struct {
	baseURL  string
	origin   string
	stateDir string
	clock    *testClock
	fake     *tsapitest.Fake
	roots    *x509.CertPool
	client   *http.Client
	mgr      *auth.Manager
}

func startTestServer(t *testing.T, password string, peers ...tsapitest.Peer) *testHarness {
	t.Helper()
	return startTestServerVoice(t, password, nil, peers...)
}

func startTestServerVoice(t *testing.T, password string, v server.Voice, peers ...tsapitest.Peer) *testHarness {
	t.Helper()
	f, roots := setup(t, []string{"127.0.0.1"})
	if len(peers) > 0 {
		f.SetStatus(tsapitest.OK(tsapitest.StatusBody(5, host+".", []string{"127.0.0.1"}, peers...)))
	}
	clk := newTestClock()
	mgr, dir := setupAuth(t, password, clk.Now)

	ctx, cancel := context.WithCancel(context.Background())
	srv, err := server.New(ctx, server.Options{
		Port:   0,
		API:    tsapi.New(f.Socket),
		Static: web.Static(),
		Auth:   mgr,
		Logf:   t.Logf,
		Voice:  v,
	})
	if err != nil {
		cancel()
		t.Fatal(err)
	}
	done := make(chan error, 1)
	go func() { done <- srv.Serve(ctx) }()
	t.Cleanup(func() {
		cancel()
		select {
		case err := <-done:
			if err != nil {
				t.Errorf("Serve shutdown error: %v", err)
			}
		case <-time.After(10 * time.Second):
			t.Errorf("Serve shutdown timed out")
		}
	})

	addr := srv.Addrs()[0].(*net.TCPAddr)
	client := &http.Client{
		Timeout: 5 * time.Second,
		Transport: &http.Transport{
			TLSClientConfig: &tls.Config{RootCAs: roots, ServerName: host},
		},
	}
	t.Cleanup(client.CloseIdleConnections)

	return &testHarness{
		baseURL:  "https://" + addr.String(),
		origin:   fmt.Sprintf("https://%s:%d", host, addr.Port),
		stateDir: dir,
		clock:    clk,
		fake:     f,
		roots:    roots,
		client:   client,
		mgr:      mgr,
	}
}

func (h *testHarness) postLogin(t *testing.T, pw string, origin string) *http.Response {
	t.Helper()
	b, _ := json.Marshal(map[string]string{"password": pw})
	req, err := http.NewRequest(http.MethodPost, h.baseURL+"/api/login", bytes.NewReader(b))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Content-Type", "application/json")
	if origin != "" {
		req.Header.Set("Origin", origin)
	}
	resp, err := h.client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	return resp
}

func (h *testHarness) getMe(t *testing.T, cookie *http.Cookie) *http.Response {
	t.Helper()
	req, err := http.NewRequest(http.MethodGet, h.baseURL+"/api/me", nil)
	if err != nil {
		t.Fatal(err)
	}
	if cookie != nil {
		req.AddCookie(cookie)
	}
	resp, err := h.client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	return resp
}

func findAuthCookie(t *testing.T, resp *http.Response) (*http.Cookie, string) {
	t.Helper()
	for _, raw := range resp.Header.Values("Set-Cookie") {
		if strings.HasPrefix(raw, auth.CookieName+"=") {
			for _, c := range resp.Cookies() {
				if c.Name == auth.CookieName {
					return c, raw
				}
			}
		}
	}
	return nil, ""
}

func TestLoginCookieLogoutAndSessionsMode(t *testing.T) {
	const pw = "correct-horse-battery"
	h := startTestServer(t, pw)

	// Unauthenticated /api/me -> 401 {"error":"unauthorized"}.
	resp := h.getMe(t, nil)
	body, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("unauth /api/me status = %d, want 401", resp.StatusCode)
	}
	var errResp map[string]string
	if err := json.Unmarshal(body, &errResp); err != nil || errResp["error"] != "unauthorized" {
		t.Fatalf("unauth /api/me body = %q, want {\"error\":\"unauthorized\"}", body)
	}

	// Successful login -> 204 + cookie with exact required attributes.
	resp = h.postLogin(t, pw, h.origin)
	resp.Body.Close()
	if resp.StatusCode != http.StatusNoContent {
		t.Fatalf("login status = %d, want 204", resp.StatusCode)
	}
	cookie, rawSetCookie := findAuthCookie(t, resp)
	if cookie == nil || cookie.Value == "" {
		t.Fatalf("missing login cookie; Set-Cookie=%v", resp.Header.Values("Set-Cookie"))
	}
	if cookie.Path != "/" || !cookie.Secure || !cookie.HttpOnly || cookie.SameSite != http.SameSiteStrictMode || cookie.MaxAge != 2592000 || cookie.Domain != "" {
		t.Fatalf("unexpected cookie attributes: %+v (raw=%q)", cookie, rawSetCookie)
	}
	for _, attr := range []string{"Path=/", "Secure", "HttpOnly", "SameSite=Strict", "Max-Age=2592000"} {
		if !strings.Contains(rawSetCookie, attr) {
			t.Errorf("Set-Cookie %q missing %q", rawSetCookie, attr)
		}
	}

	// Verify sessions.json mode is 0600.
	fi, err := os.Stat(filepath.Join(h.stateDir, "sessions.json"))
	if err != nil {
		t.Fatal(err)
	}
	if perm := fi.Mode().Perm(); perm != 0o600 {
		t.Fatalf("sessions.json perm = %04o, want 0600", perm)
	}

	// Authenticated /api/me -> 200 {"pq":"PQ-TLS"}.
	resp = h.getMe(t, cookie)
	body, _ = io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("auth /api/me status = %d, want 200", resp.StatusCode)
	}
	var me map[string]any
	if err := json.Unmarshal(body, &me); err != nil || me["pq"] != "PQ-TLS" || me["voice"] != false {
		t.Fatalf("/api/me body = %q, want pq=PQ-TLS", body)
	}

	// Logout without cookie -> 401.
	req, _ := http.NewRequest(http.MethodPost, h.baseURL+"/api/logout", nil)
	req.Header.Set("Origin", h.origin)
	resp, err = h.client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("unauth logout status = %d, want 401", resp.StatusCode)
	}

	// Logout with valid cookie -> 204 + cleared cookie (Max-Age=0).
	req, _ = http.NewRequest(http.MethodPost, h.baseURL+"/api/logout", nil)
	req.Header.Set("Origin", h.origin)
	req.AddCookie(cookie)
	resp, err = h.client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusNoContent {
		t.Fatalf("logout status = %d, want 204", resp.StatusCode)
	}
	cleared, rawClear := findAuthCookie(t, resp)
	if cleared == nil || cleared.Value != "" {
		t.Fatalf("expected cleared cookie, got %+v (raw=%q)", cleared, rawClear)
	}
	for _, attr := range []string{"Path=/", "Secure", "HttpOnly", "SameSite=Strict", "Max-Age=0"} {
		if !strings.Contains(rawClear, attr) {
			t.Errorf("clear Set-Cookie %q missing %q", rawClear, attr)
		}
	}

	// Old token must now be rejected.
	resp = h.getMe(t, cookie)
	resp.Body.Close()
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("/api/me after logout status = %d, want 401", resp.StatusCode)
	}
}

func TestLoginRateLimitCooldownHTTP(t *testing.T) {
	const pw = "correct-horse-battery"
	h := startTestServer(t, pw)

	for _, wantRem := range []int{4, 3, 2, 1} {
		resp := h.postLogin(t, "wrong-password-attempt", h.origin)
		body, _ := io.ReadAll(resp.Body)
		resp.Body.Close()
		if resp.StatusCode != http.StatusUnauthorized {
			t.Fatalf("attempt rem=%d: status = %d, want 401", wantRem, resp.StatusCode)
		}
		var d map[string]int
		if err := json.Unmarshal(body, &d); err != nil || d["remaining"] != wantRem {
			t.Fatalf("body = %q, want remaining=%d", body, wantRem)
		}
	}

	// 5th wrong password -> 429 {"retry_after_s": 900}.
	resp := h.postLogin(t, "wrong-password-attempt", h.origin)
	body, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.StatusCode != http.StatusTooManyRequests {
		t.Fatalf("5th failure status = %d, want 429", resp.StatusCode)
	}
	var d map[string]int
	if err := json.Unmarshal(body, &d); err != nil || d["retry_after_s"] != 900 {
		t.Fatalf("5th failure body = %q, want retry_after_s=900", body)
	}

	// During cooldown even the correct password gets 429.
	h.clock.Advance(3 * time.Minute)
	resp = h.postLogin(t, pw, h.origin)
	body, _ = io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.StatusCode != http.StatusTooManyRequests {
		t.Fatalf("during cooldown status = %d, want 429", resp.StatusCode)
	}
	d = nil
	if err := json.Unmarshal(body, &d); err != nil || d["retry_after_s"] != 720 {
		t.Fatalf("during cooldown body = %q, want retry_after_s=720", body)
	}

	// After 15 minutes total, login succeeds.
	h.clock.Advance(12 * time.Minute)
	resp = h.postLogin(t, pw, h.origin)
	resp.Body.Close()
	if resp.StatusCode != http.StatusNoContent {
		t.Fatalf("after cooldown status = %d, want 204", resp.StatusCode)
	}
}

func TestTokenExpiryAfter30Days(t *testing.T) {
	const pw = "correct-horse-battery"
	h := startTestServer(t, pw)

	resp := h.postLogin(t, pw, h.origin)
	cookie, _ := findAuthCookie(t, resp)
	resp.Body.Close()
	if resp.StatusCode != http.StatusNoContent || cookie == nil {
		t.Fatalf("login failed: status=%d", resp.StatusCode)
	}

	h.clock.Advance(30*24*time.Hour - time.Second)
	resp = h.getMe(t, cookie)
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("1s before expiry: status = %d, want 200", resp.StatusCode)
	}

	h.clock.Advance(time.Second)
	resp = h.getMe(t, cookie)
	resp.Body.Close()
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("at 30d expiry: status = %d, want 401", resp.StatusCode)
	}
}

func TestPasswdRevokesTokensWithoutServerRestart(t *testing.T) {
	const pw1 = "first-strong-password"
	const pw2 = "second-strong-password"
	h := startTestServer(t, pw1)

	resp := h.postLogin(t, pw1, h.origin)
	cookie, _ := findAuthCookie(t, resp)
	resp.Body.Close()
	if resp.StatusCode != http.StatusNoContent || cookie == nil {
		t.Fatalf("login failed: status=%d", resp.StatusCode)
	}

	resp = h.getMe(t, cookie)
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("before passwd change: status = %d, want 200", resp.StatusCode)
	}

	// Run SetPassword (same as `web-terminal passwd`) while server is running.
	if err := auth.SetPassword(h.stateDir, pw2); err != nil {
		t.Fatal(err)
	}

	resp = h.getMe(t, cookie)
	resp.Body.Close()
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("after passwd change: status = %d, want 401", resp.StatusCode)
	}

	// Logging in with the new password works without restarting the server.
	resp = h.postLogin(t, pw2, h.origin)
	cookie2, _ := findAuthCookie(t, resp)
	resp.Body.Close()
	if resp.StatusCode != http.StatusNoContent || cookie2 == nil {
		t.Fatalf("login with new password failed: status=%d", resp.StatusCode)
	}
	resp = h.getMe(t, cookie2)
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("with new token: status = %d, want 200", resp.StatusCode)
	}
}

func TestMePQLabelRealTLS(t *testing.T) {
	const pw = "correct-horse-battery"
	// Peer has Tailscale PQ protocol so config A is selected, allowing both
	// ML-KEM hybrid (PQ-TLS) and classic X25519 (PQ-TS) TLS handshakes.
	h := startTestServer(t, pw, tsapitest.Peer{
		Key:      "nodekey:p",
		Protocol: tlsgate.PQTailscaleProtocol,
	})

	resp := h.postLogin(t, pw, h.origin)
	cookie, _ := findAuthCookie(t, resp)
	resp.Body.Close()
	if resp.StatusCode != http.StatusNoContent || cookie == nil {
		t.Fatalf("login failed: %d", resp.StatusCode)
	}

	cases := []struct {
		name   string
		curves []tls.CurveID
		wantPQ string
	}{
		{"ML-KEM hybrid -> PQ-TLS", []tls.CurveID{tls.X25519MLKEM768}, "PQ-TLS"},
		{"X25519 over PQ Tailscale -> PQ-TS", []tls.CurveID{tls.X25519}, "PQ-TS"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			cli := &http.Client{
				Timeout: 5 * time.Second,
				Transport: &http.Transport{
					TLSClientConfig: &tls.Config{
						RootCAs:          h.roots,
						ServerName:       host,
						CurvePreferences: tc.curves,
					},
				},
			}
			defer cli.CloseIdleConnections()

			req, _ := http.NewRequest(http.MethodGet, h.baseURL+"/api/me", nil)
			req.AddCookie(cookie)
			resp, err := cli.Do(req)
			if err != nil {
				t.Fatal(err)
			}
			body, _ := io.ReadAll(resp.Body)
			resp.Body.Close()
			if resp.StatusCode != http.StatusOK {
				t.Fatalf("status = %d, want 200", resp.StatusCode)
			}
			var got map[string]any
			if err := json.Unmarshal(body, &got); err != nil || got["pq"] != tc.wantPQ {
				t.Fatalf("body = %q, want pq=%q", body, tc.wantPQ)
			}
		})
	}
}

func TestOriginCheckMiddleware(t *testing.T) {
	const pw = "correct-horse-battery"
	h := startTestServer(t, pw)

	// POST without Origin -> 403.
	resp := h.postLogin(t, pw, "")
	resp.Body.Close()
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("POST without Origin: status = %d, want 403", resp.StatusCode)
	}

	// POST with wrong Origins -> 403.
	wrongOrigins := []string{
		"https://evil.example.ts.net:8443",
		"http://" + strings.TrimPrefix(h.origin, "https://"),
		h.origin + "/",
		"https://" + host,
		"null",
	}
	for _, bad := range wrongOrigins {
		resp := h.postLogin(t, pw, bad)
		resp.Body.Close()
		if resp.StatusCode != http.StatusForbidden {
			t.Errorf("POST Origin=%q: status = %d, want 403", bad, resp.StatusCode)
		}
	}

	// POST with correct Origin passes.
	resp = h.postLogin(t, pw, h.origin)
	resp.Body.Close()
	if resp.StatusCode != http.StatusNoContent {
		t.Fatalf("POST correct Origin: status = %d, want 204", resp.StatusCode)
	}

	// DELETE without Origin or wrong Origin -> 403.
	for _, origin := range []string{"", "https://evil.example.ts.net:8443"} {
		req, _ := http.NewRequest(http.MethodDelete, h.baseURL+"/api/sessions/foo", nil)
		if origin != "" {
			req.Header.Set("Origin", origin)
		}
		resp, err := h.client.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		if resp.StatusCode != http.StatusForbidden {
			t.Errorf("DELETE Origin=%q: status = %d, want 403", origin, resp.StatusCode)
		}
	}

	// GET with Upgrade: websocket and missing/wrong Origin -> 403.
	for _, tc := range []struct {
		upgrade string
		origin  string
	}{
		{"websocket", ""},
		{"websocket", "https://evil.example.ts.net:8443"},
		{"WebSocket", ""},
	} {
		req, _ := http.NewRequest(http.MethodGet, h.baseURL+"/", nil)
		req.Header.Set("Upgrade", tc.upgrade)
		if tc.origin != "" {
			req.Header.Set("Origin", tc.origin)
		}
		resp, err := h.client.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		if resp.StatusCode != http.StatusForbidden {
			t.Errorf("GET Upgrade=%q Origin=%q: status = %d, want 403", tc.upgrade, tc.origin, resp.StatusCode)
		}
	}

	// GET with Upgrade: websocket and exact Origin passes Origin check.
	req, _ := http.NewRequest(http.MethodGet, h.baseURL+"/", nil)
	req.Header.Set("Upgrade", "websocket")
	req.Header.Set("Origin", h.origin)
	resp, err := h.client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET Upgrade=websocket with correct Origin: status = %d, want 200", resp.StatusCode)
	}
}

func TestSecurityHeadersWebmanifestAndBodyLimit(t *testing.T) {
	const pw = "correct-horse-battery"
	h := startTestServer(t, pw)

	checkCommonHeaders := func(t *testing.T, label string, hdr http.Header, wantNoStore bool) {
		t.Helper()
		if got := hdr.Get("Content-Security-Policy"); got != wantCSP {
			t.Errorf("%s CSP = %q, want %q", label, got, wantCSP)
		}
		if got := hdr.Get("X-Content-Type-Options"); got != "nosniff" {
			t.Errorf("%s X-Content-Type-Options = %q, want nosniff", label, got)
		}
		if got := hdr.Get("Strict-Transport-Security"); got != "" {
			t.Errorf("%s must not set HSTS, got %q", label, got)
		}
		if got := hdr.Get("Referrer-Policy"); got != "" {
			t.Errorf("%s must not set Referrer-Policy, got %q", label, got)
		}
		gotCC := hdr.Get("Cache-Control")
		if wantNoStore && gotCC != "no-store" {
			t.Errorf("%s Cache-Control = %q, want no-store", label, gotCC)
		}
		if !wantNoStore && gotCC != "" {
			t.Errorf("%s unexpected Cache-Control = %q", label, gotCC)
		}
	}

	// Static page.
	resp, err := h.client.Get(h.baseURL + "/")
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	checkCommonHeaders(t, "static /", resp.Header, false)

	// Webmanifest MIME type.
	resp, err = h.client.Get(h.baseURL + "/manifest.webmanifest")
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("manifest.webmanifest status = %d, want 200", resp.StatusCode)
	}
	if ct := resp.Header.Get("Content-Type"); !strings.HasPrefix(ct, "application/manifest+json") {
		t.Errorf("manifest.webmanifest Content-Type = %q, want application/manifest+json", ct)
	}
	checkCommonHeaders(t, "static manifest", resp.Header, false)

	// API 401 response.
	resp = h.getMe(t, nil)
	resp.Body.Close()
	checkCommonHeaders(t, "api 401", resp.Header, true)

	// API 403 response (Origin check failure).
	resp = h.postLogin(t, pw, "")
	resp.Body.Close()
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403, got %d", resp.StatusCode)
	}
	checkCommonHeaders(t, "api 403", resp.Header, true)

	// API 64 KB body limit.
	huge := `{"password":"` + strings.Repeat("a", 70*1024) + `"}`
	req, _ := http.NewRequest(http.MethodPost, h.baseURL+"/api/login", strings.NewReader(huge))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Origin", h.origin)
	resp, err = h.client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusRequestEntityTooLarge {
		t.Fatalf("oversized body status = %d, want 413", resp.StatusCode)
	}
	checkCommonHeaders(t, "api 413", resp.Header, true)
}

func TestRequireAuthHelper(t *testing.T) {
	mgr, _ := setupAuth(t, "correct-horse-battery", nil)
	res, err := mgr.Login("correct-horse-battery")
	if err != nil || res.Token == "" {
		t.Fatalf("login failed: %v", err)
	}

	h := server.RequireAuth(mgr, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))

	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/test", nil))
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("without cookie: status = %d, want 401", rec.Code)
	}

	rec = httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/api/test", nil)
	req.AddCookie(auth.Cookie(res.Token))
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("with valid cookie: status = %d, want 200", rec.Code)
	}
}
