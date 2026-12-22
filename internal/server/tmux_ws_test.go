package server_test

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/tls"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/coder/websocket"

	"web-terminal/internal/auth"
	"web-terminal/internal/server"
	"web-terminal/internal/tmux"
	"web-terminal/internal/tsapi"
	"web-terminal/web"
)

type tmuxHarness struct {
	*testHarness
	wsBaseURL  string
	hostClient *http.Client
	sock       string
	tmuxTmpDir string
	shutdown   func() // stops the server and waits for it; runs at cleanup too
}

func cleanTmuxEnv(tmuxTmpDir string) []string {
	var env []string
	for _, kv := range os.Environ() {
		if strings.HasPrefix(kv, "TMUX=") ||
			strings.HasPrefix(kv, "TMUX_PANE=") ||
			strings.HasPrefix(kv, "TMUX_TMPDIR=") {
			continue
		}
		env = append(env, kv)
	}
	return append(env, "TMUX_TMPDIR="+tmuxTmpDir)
}

func startTmuxTestServer(t *testing.T, password string, idleTimeout time.Duration) *tmuxHarness {
	t.Helper()
	return startTmuxTestServerWithIntervals(t, password, idleTimeout, 0)
}

func startTmuxTestServerWithIntervals(t *testing.T, password string, idleTimeout, authCheckInterval time.Duration) *tmuxHarness {
	t.Helper()
	tmuxTmpDir := t.TempDir()
	t.Setenv("TMUX_TMPDIR", tmuxTmpDir)
	t.Setenv("XDG_CONFIG_HOME", t.TempDir())

	var rb [8]byte
	if _, err := rand.Read(rb[:]); err != nil {
		t.Fatal(err)
	}
	sock := "wt-test-" + hex.EncodeToString(rb[:])

	t.Cleanup(func() {
		cmd := exec.Command("tmux", "-L", sock, "kill-server")
		cmd.Env = cleanTmuxEnv(tmuxTmpDir)
		_ = cmd.Run()
	})

	f, roots := setup(t, []string{"127.0.0.1"})
	clk := newTestClock()
	mgr, dir := setupAuth(t, password, clk.Now)

	ctx, cancel := context.WithCancel(context.Background())
	srv, err := server.New(ctx, server.Options{
		Port:              0,
		API:               tsapi.New(f.Socket),
		Static:            web.Static(),
		Auth:              mgr,
		Tmux:              &tmux.Client{Socket: sock},
		StateDir:          dir,
		IdleTimeout:       idleTimeout,
		AuthCheckInterval: authCheckInterval,
		Logf:              t.Logf,
	})
	if err != nil {
		cancel()
		t.Fatal(err)
	}
	done := make(chan error, 1)
	go func() { done <- srv.Serve(ctx) }()
	shutdown := sync.OnceFunc(func() {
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
	t.Cleanup(shutdown)

	addr := srv.Addrs()[0].(*net.TCPAddr)
	targetAddr := addr.String()

	client := &http.Client{
		Timeout: 10 * time.Second,
		Transport: &http.Transport{
			TLSClientConfig: &tls.Config{RootCAs: roots, ServerName: host},
		},
	}
	t.Cleanup(client.CloseIdleConnections)

	dialer := &net.Dialer{Timeout: 5 * time.Second}
	hostClient := &http.Client{
		Timeout: 10 * time.Second,
		Transport: &http.Transport{
			TLSClientConfig: &tls.Config{RootCAs: roots, ServerName: host},
			DialContext: func(ctx context.Context, network, _ string) (net.Conn, error) {
				return dialer.DialContext(ctx, network, targetAddr)
			},
		},
	}
	t.Cleanup(hostClient.CloseIdleConnections)

	return &tmuxHarness{
		testHarness: &testHarness{
			baseURL:  "https://" + targetAddr,
			origin:   fmt.Sprintf("https://%s:%d", host, addr.Port),
			stateDir: dir,
			clock:    clk,
			fake:     f,
			roots:    roots,
			client:   client,
			mgr:      mgr,
		},
		wsBaseURL:  fmt.Sprintf("wss://%s:%d", host, addr.Port),
		hostClient: hostClient,
		sock:       sock,
		tmuxTmpDir: tmuxTmpDir,
		shutdown:   shutdown,
	}
}

func (h *tmuxHarness) runTmux(t *testing.T, args ...string) (string, error) {
	t.Helper()
	full := append([]string{"-L", h.sock, "-u"}, args...)
	cmd := exec.Command("tmux", full...)
	cmd.Env = cleanTmuxEnv(h.tmuxTmpDir)
	out, err := cmd.CombinedOutput()
	return string(out), err
}

func (h *tmuxHarness) mustRunTmux(t *testing.T, args ...string) string {
	t.Helper()
	out, err := h.runTmux(t, args...)
	if err != nil {
		t.Fatalf("tmux %v failed: %v\n%s", args, err, out)
	}
	return out
}

func (h *tmuxHarness) loginCookie(t *testing.T, pw string) *http.Cookie {
	t.Helper()
	resp := h.postLogin(t, pw, h.origin)
	c, _ := findAuthCookie(t, resp)
	resp.Body.Close()
	if resp.StatusCode != http.StatusNoContent || c == nil {
		t.Fatalf("login failed: status=%d cookie=%v", resp.StatusCode, c)
	}
	return c
}

func (h *tmuxHarness) doAPI(t *testing.T, method, path string, cookie *http.Cookie, body any) (*http.Response, []byte) {
	t.Helper()
	var bodyReader io.Reader
	if body != nil {
		b, err := json.Marshal(body)
		if err != nil {
			t.Fatal(err)
		}
		bodyReader = bytes.NewReader(b)
	}
	req, err := http.NewRequest(method, h.baseURL+path, bodyReader)
	if err != nil {
		t.Fatal(err)
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if method != http.MethodGet && method != http.MethodHead {
		req.Header.Set("Origin", h.origin)
	}
	if cookie != nil {
		req.AddCookie(cookie)
	}
	resp, err := h.client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	data, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	return resp, data
}

func (h *tmuxHarness) dialWS(t *testing.T, pathAndQuery string, cookie *http.Cookie, origin string) (*websocket.Conn, *http.Response, error) {
	t.Helper()
	hdr := http.Header{}
	if cookie != nil {
		hdr.Add("Cookie", cookie.Name+"="+cookie.Value)
	}
	if origin != "" {
		hdr.Set("Origin", origin)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	return websocket.Dial(ctx, h.wsBaseURL+pathAndQuery, &websocket.DialOptions{
		HTTPClient: h.hostClient,
		HTTPHeader: hdr,
	})
}

type apiSession struct {
	ID      string `json:"id"`
	Name    string `json:"name"`
	Windows int    `json:"windows"`
	Others  int    `json:"others"`
}

func TestSessionsAPI_NoServerAndCRUD(t *testing.T) {
	const pw = "correct-horse-battery"
	h := startTmuxTestServer(t, pw, 0)
	cookie := h.loginCookie(t, pw)

	// Unauthenticated API calls must return 401.
	for _, tc := range []struct {
		method, path string
	}{
		{http.MethodGet, "/api/sessions"},
		{http.MethodPost, "/api/sessions"},
		{http.MethodDelete, "/api/sessions/foo"},
		{http.MethodGet, "/api/sessions/foo/history"},
	} {
		resp, _ := h.doAPI(t, tc.method, tc.path, nil, nil)
		if resp.StatusCode != http.StatusUnauthorized {
			t.Errorf("unauth %s %s: status = %d, want 401", tc.method, tc.path, resp.StatusCode)
		}
	}

	// List with no tmux server running (absent socket) -> 200 [].
	resp, body := h.doAPI(t, http.MethodGet, "/api/sessions", cookie, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET /api/sessions (no server) status = %d, want 200", resp.StatusCode)
	}
	if strings.TrimSpace(string(body)) != "[]" {
		t.Fatalf("GET /api/sessions (no server) body = %q, want []", body)
	}

	// List with stale socket file ("no server running on") -> 200 [].
	sockDir := filepath.Join(h.tmuxTmpDir, fmt.Sprintf("tmux-%d", os.Getuid()))
	if err := os.MkdirAll(sockDir, 0o700); err != nil {
		t.Fatal(err)
	}
	stalePath := filepath.Join(sockDir, h.sock)
	if err := os.WriteFile(stalePath, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	resp, body = h.doAPI(t, http.MethodGet, "/api/sessions", cookie, nil)
	if resp.StatusCode != http.StatusOK || strings.TrimSpace(string(body)) != "[]" {
		t.Fatalf("GET /api/sessions (stale socket) status=%d body=%q, want 200 []", resp.StatusCode, body)
	}
	_ = os.Remove(stalePath)

	// POST invalid names -> 400 {"error":"invalid name"}.
	for _, bad := range []string{"bad name", "a:b", "a/b", strings.Repeat("x", 33)} {
		resp, body := h.doAPI(t, http.MethodPost, "/api/sessions", cookie, map[string]string{"name": bad})
		if resp.StatusCode != http.StatusBadRequest {
			t.Errorf("POST invalid %q status = %d, want 400", bad, resp.StatusCode)
		}
		var errObj map[string]string
		if err := json.Unmarshal(body, &errObj); err != nil || errObj["error"] != "invalid name" {
			t.Errorf("POST invalid %q body = %q, want {\"error\":\"invalid name\"}", bad, body)
		}
	}

	// POST named session "build" -> 201 {"id":"...","name":"build"}.
	resp, body = h.doAPI(t, http.MethodPost, "/api/sessions", cookie, map[string]string{"name": "build"})
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("POST build status = %d body=%q, want 201", resp.StatusCode, body)
	}
	var created map[string]string
	if err := json.Unmarshal(body, &created); err != nil || created["name"] != "build" || !strings.HasPrefix(created["id"], "$") {
		t.Fatalf("POST build body = %q, want id and name=build", body)
	}

	// POST duplicate "build" -> 409 {"error":"exists"}.
	resp, body = h.doAPI(t, http.MethodPost, "/api/sessions", cookie, map[string]string{"name": "build"})
	if resp.StatusCode != http.StatusConflict {
		t.Fatalf("POST dup build status = %d, want 409", resp.StatusCode)
	}
	var dupErr map[string]string
	if err := json.Unmarshal(body, &dupErr); err != nil || dupErr["error"] != "exists" {
		t.Fatalf("POST dup build body = %q, want {\"error\":\"exists\"}", body)
	}

	// POST without name -> 201 with auto-generated non-empty name.
	resp, body = h.doAPI(t, http.MethodPost, "/api/sessions", cookie, map[string]string{})
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("POST auto-name status = %d body=%q, want 201", resp.StatusCode, body)
	}
	created = nil
	if err := json.Unmarshal(body, &created); err != nil || created["name"] == "" {
		t.Fatalf("POST auto-name body = %q, want non-empty name", body)
	}
	autoName := created["name"]

	// POST "build-1" -> 201.
	resp, _ = h.doAPI(t, http.MethodPost, "/api/sessions", cookie, map[string]string{"name": "build-1"})
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("POST build-1 status = %d, want 201", resp.StatusCode)
	}

	// DELETE prefix "buil" -> 404; both build and build-1 must remain.
	resp, _ = h.doAPI(t, http.MethodDelete, "/api/sessions/buil", cookie, nil)
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("DELETE buil status = %d, want 404", resp.StatusCode)
	}

	// DELETE exact "build" -> 204; only build-1 (and autoName) remain.
	resp, _ = h.doAPI(t, http.MethodDelete, "/api/sessions/build", cookie, nil)
	if resp.StatusCode != http.StatusNoContent {
		t.Fatalf("DELETE build status = %d, want 204", resp.StatusCode)
	}

	resp, body = h.doAPI(t, http.MethodGet, "/api/sessions", cookie, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET /api/sessions status = %d", resp.StatusCode)
	}
	var list []apiSession
	if err := json.Unmarshal(body, &list); err != nil {
		t.Fatalf("unmarshal sessions: %v (%q)", err, body)
	}
	names := make(map[string]apiSession)
	for _, s := range list {
		names[s.Name] = s
	}
	if _, ok := names["build"]; ok {
		t.Fatalf("build should have been deleted; got %+v", list)
	}
	if s, ok := names["build-1"]; !ok || s.ID == "" || s.Windows < 1 || s.Others != 0 {
		t.Fatalf("build-1 missing or unexpected: %+v", list)
	}
	if _, ok := names[autoName]; !ok {
		t.Fatalf("auto-named session %q missing: %+v", autoName, list)
	}
}

func TestSessionsAPI_HistoryBeforeWebAttach(t *testing.T) {
	const pw = "correct-horse-battery"
	h := startTmuxTestServer(t, pw, 0)
	cookie := h.loginCookie(t, pw)

	// Start isolated server with -f /dev/null and history-limit 10000 before creating session.
	h.mustRunTmux(t, "-f", "/dev/null", "new-session", "-d", "-s", "cfg")
	h.mustRunTmux(t, "set-option", "-g", "history-limit", "10000")

	resp, _ := h.doAPI(t, http.MethodPost, "/api/sessions", cookie, map[string]string{"name": "logtest"})
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("create logtest status = %d", resp.StatusCode)
	}

	// Produce 1600 numbered lines including Chinese text BEFORE any web attach.
	// Split the sentinel token in printf so the echoed command line does not match it.
	loop := `for i in $(seq 1 1600); do printf 'LINE-%04d-中文歷史\n' "$i"; done; printf 'HISTORY-%s\n' EOF`
	h.mustRunTmux(t, "send-keys", "-t", "=logtest:", loop, "Enter")

	deadline := time.Now().Add(15 * time.Second)
	var histText string
	for time.Now().Before(deadline) {
		resp, body := h.doAPI(t, http.MethodGet, "/api/sessions/logtest/history", cookie, nil)
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("GET history status = %d", resp.StatusCode)
		}
		if ct := resp.Header.Get("Content-Type"); ct != "text/plain; charset=utf-8" {
			t.Fatalf("history Content-Type = %q, want text/plain; charset=utf-8", ct)
		}
		histText = string(body)
		if strings.Contains(histText, "HISTORY-EOF") {
			break
		}
		time.Sleep(100 * time.Millisecond)
	}

	for _, want := range []string{"LINE-0001-中文歷史", "LINE-1600-中文歷史", "HISTORY-EOF"} {
		if !strings.Contains(histText, want) {
			t.Fatalf("history missing %q (total bytes=%d)", want, len(histText))
		}
	}

	// Non-existent session -> 404.
	resp, _ = h.doAPI(t, http.MethodGet, "/api/sessions/does-not-exist/history", cookie, nil)
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("missing history status = %d, want 404", resp.StatusCode)
	}
}

func TestWebSocket_AttachIO_Resize_Detach(t *testing.T) {
	const pw = "correct-horse-battery"
	h := startTmuxTestServer(t, pw, 0)
	cookie := h.loginCookie(t, pw)

	h.mustRunTmux(t, "-f", "/dev/null", "new-session", "-d", "-s", "work")

	conn, resp, err := h.dialWS(t, "/ws?session=work&cols=80&rows=24", cookie, h.origin)
	if err != nil {
		t.Fatalf("dialWS failed: %v (resp=%v)", err, resp)
	}

	// Send command as binary frame and wait for output containing "測試-2".
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	// Brief pause so initial shell prompt settles, then send command.
	if err := conn.Write(ctx, websocket.MessageBinary, []byte("echo 測試-$((1+1))\r")); err != nil {
		t.Fatalf("ws write binary: %v", err)
	}

	var output bytes.Buffer
	found := false
	for !found {
		typ, data, err := conn.Read(ctx)
		if err != nil {
			t.Fatalf("ws read waiting for output: %v (got so far: %q)", err, output.String())
		}
		if typ == websocket.MessageBinary {
			output.Write(data)
			if strings.Contains(output.String(), "測試-2") {
				found = true
			}
		}
	}

	// Send unknown/malformed control frames; server must ignore them and stay alive.
	for _, msg := range []string{`not-json`, `{"t":"unknown"}`, `{"t":"resize"}`} {
		if err := conn.Write(ctx, websocket.MessageText, []byte(msg)); err != nil {
			t.Fatalf("ws write ignored ctrl %q: %v", msg, err)
		}
	}

	// Verify ping/pong.
	if err := conn.Write(ctx, websocket.MessageText, []byte(`{"t":"ping"}`)); err != nil {
		t.Fatalf("ws write ping: %v", err)
	}
	gotPong := false
	for !gotPong {
		typ, data, err := conn.Read(ctx)
		if err != nil {
			t.Fatalf("ws read waiting for pong: %v", err)
		}
		if typ == websocket.MessageText {
			var m map[string]string
			if err := json.Unmarshal(data, &m); err == nil && m["t"] == "pong" {
				gotPong = true
			}
		}
	}

	// Resize to 100x30 and assert tmux reports client_width=100.
	if err := conn.Write(ctx, websocket.MessageText, []byte(`{"t":"resize","cols":100,"rows":30}`)); err != nil {
		t.Fatalf("ws write resize: %v", err)
	}

	deadline := time.Now().Add(5 * time.Second)
	var lastWidth string
	for time.Now().Before(deadline) {
		out, err := h.runTmux(t, "list-clients", "-t", "=work", "-F", "#{client_width}")
		if err == nil {
			lastWidth = strings.TrimSpace(out)
			if lastWidth == "100" {
				break
			}
		}
		time.Sleep(50 * time.Millisecond)
	}
	if lastWidth != "100" {
		t.Fatalf("tmux client_width = %q, want 100", lastWidth)
	}

	// Close WebSocket: tmux client must detach within a few seconds and session must remain.
	_ = conn.Close(websocket.StatusNormalClosure, "bye")

	deadline = time.Now().Add(5 * time.Second)
	var clientsOut string
	for time.Now().Before(deadline) {
		out, err := h.runTmux(t, "list-clients", "-t", "=work", "-F", "#{client_pid}")
		if err == nil && strings.TrimSpace(out) == "" {
			clientsOut = ""
			break
		}
		clientsOut = strings.TrimSpace(out)
		time.Sleep(50 * time.Millisecond)
	}
	if clientsOut != "" {
		t.Fatalf("tmux clients still attached after WS close: %q", clientsOut)
	}

	// Session still exists.
	resp, body := h.doAPI(t, http.MethodGet, "/api/sessions", cookie, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET /api/sessions after close: %d", resp.StatusCode)
	}
	var list []apiSession
	if err := json.Unmarshal(body, &list); err != nil {
		t.Fatal(err)
	}
	stillThere := false
	for _, s := range list {
		if s.Name == "work" {
			stillThere = true
		}
	}
	if !stillThere {
		t.Fatalf("session 'work' disappeared after WS detach; list=%+v", list)
	}
}

func TestWebSocket_OthersCount(t *testing.T) {
	const pw = "correct-horse-battery"
	h := startTmuxTestServer(t, pw, 0)
	cookieA := h.loginCookie(t, pw)
	cookieB := h.loginCookie(t, pw)

	h.mustRunTmux(t, "-f", "/dev/null", "new-session", "-d", "-s", "shared")

	connA, _, err := h.dialWS(t, "/ws?session=shared&cols=80&rows=24", cookieA, h.origin)
	if err != nil {
		t.Fatalf("dialWS A: %v", err)
	}
	defer connA.CloseNow()

	// Wait until tmux reports 1 client attached to "shared".
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		out, err := h.runTmux(t, "list-clients", "-t", "=shared", "-F", "#{client_pid}")
		if err == nil && strings.TrimSpace(out) != "" {
			break
		}
		time.Sleep(50 * time.Millisecond)
	}

	getOthers := func(c *http.Cookie) int {
		t.Helper()
		resp, body := h.doAPI(t, http.MethodGet, "/api/sessions", c, nil)
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("GET /api/sessions status = %d", resp.StatusCode)
		}
		var list []apiSession
		if err := json.Unmarshal(body, &list); err != nil {
			t.Fatal(err)
		}
		for _, s := range list {
			if s.Name == "shared" {
				return s.Others
			}
		}
		t.Fatalf("session 'shared' not in list: %+v", list)
		return -1
	}

	if got := getOthers(cookieA); got != 0 {
		t.Fatalf("others for token A (same token as WS) = %d, want 0", got)
	}
	if got := getOthers(cookieB); got != 1 {
		t.Fatalf("others for token B (different token) = %d, want 1", got)
	}

	// After closing WS A, token B must see others=0.
	_ = connA.Close(websocket.StatusNormalClosure, "done")
	deadline = time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if getOthers(cookieB) == 0 {
			return
		}
		time.Sleep(50 * time.Millisecond)
	}
	t.Fatalf("others for token B did not return to 0 after WS A closed")
}

func TestWebSocket_PingRevalidation_4401(t *testing.T) {
	t.Run("Logout", func(t *testing.T) {
		const pw = "correct-horse-battery"
		h := startTmuxTestServer(t, pw, 0)
		cookie := h.loginCookie(t, pw)
		h.mustRunTmux(t, "-f", "/dev/null", "new-session", "-d", "-s", "s1")

		conn, _, err := h.dialWS(t, "/ws?session=s1", cookie, h.origin)
		if err != nil {
			t.Fatalf("dialWS: %v", err)
		}
		defer conn.CloseNow()

		// Logout this token while WS is open.
		resp, _ := h.doAPI(t, http.MethodPost, "/api/logout", cookie, nil)
		if resp.StatusCode != http.StatusNoContent {
			t.Fatalf("logout status = %d, want 204", resp.StatusCode)
		}

		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		if err := conn.Write(ctx, websocket.MessageText, []byte(`{"t":"ping"}`)); err != nil {
			t.Fatalf("write ping: %v", err)
		}
		for {
			_, _, err := conn.Read(ctx)
			if err != nil {
				if code := websocket.CloseStatus(err); code != 4401 {
					t.Fatalf("close status = %d (err=%v), want 4401", code, err)
				}
				return
			}
		}
	})

	t.Run("PasswordChange", func(t *testing.T) {
		const pw1 = "first-strong-password"
		const pw2 = "second-strong-password"
		h := startTmuxTestServer(t, pw1, 0)
		cookie := h.loginCookie(t, pw1)
		h.mustRunTmux(t, "-f", "/dev/null", "new-session", "-d", "-s", "s2")

		conn, _, err := h.dialWS(t, "/ws?session=s2", cookie, h.origin)
		if err != nil {
			t.Fatalf("dialWS: %v", err)
		}
		defer conn.CloseNow()

		if err := auth.SetPassword(h.stateDir, pw2); err != nil {
			t.Fatal(err)
		}

		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		if err := conn.Write(ctx, websocket.MessageText, []byte(`{"t":"ping"}`)); err != nil {
			t.Fatalf("write ping: %v", err)
		}
		for {
			_, _, err := conn.Read(ctx)
			if err != nil {
				if code := websocket.CloseStatus(err); code != 4401 {
					t.Fatalf("close status = %d (err=%v), want 4401", code, err)
				}
				return
			}
		}
	})
}

func TestWebSocket_ExternalKill_4404(t *testing.T) {
	const pw = "correct-horse-battery"
	h := startTmuxTestServer(t, pw, 0)
	cookie := h.loginCookie(t, pw)
	h.mustRunTmux(t, "-f", "/dev/null", "new-session", "-d", "-s", "doomed")

	conn, _, err := h.dialWS(t, "/ws?session=doomed", cookie, h.origin)
	if err != nil {
		t.Fatalf("dialWS: %v", err)
	}
	defer conn.CloseNow()

	// Ensure tmux client is attached before killing the session.
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		out, err := h.runTmux(t, "list-clients", "-t", "=doomed", "-F", "#{client_pid}")
		if err == nil && strings.TrimSpace(out) != "" {
			break
		}
		time.Sleep(50 * time.Millisecond)
	}

	h.mustRunTmux(t, "kill-session", "-t", "=doomed")

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	for {
		_, _, err := conn.Read(ctx)
		if err != nil {
			if code := websocket.CloseStatus(err); code != 4404 {
				t.Fatalf("close status = %d (err=%v), want 4404", code, err)
			}
			return
		}
	}
}

func TestWebSocket_PreUpgradeErrors(t *testing.T) {
	const pw = "correct-horse-battery"
	h := startTmuxTestServer(t, pw, 0)
	cookie := h.loginCookie(t, pw)
	h.mustRunTmux(t, "-f", "/dev/null", "new-session", "-d", "-s", "real")

	// 1. Upgrade without login -> 401 before upgrade.
	conn, resp, err := h.dialWS(t, "/ws?session=real", nil, h.origin)
	if err == nil {
		conn.CloseNow()
		t.Fatal("expected unauthenticated upgrade to fail")
	}
	if resp == nil || resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("unauth upgrade resp = %v (err=%v), want 401", resp, err)
	}

	// 2. Upgrade for non-existent session -> 404 before upgrade.
	conn, resp, err = h.dialWS(t, "/ws?session=nope", cookie, h.origin)
	if err == nil {
		conn.CloseNow()
		t.Fatal("expected missing-session upgrade to fail")
	}
	if resp == nil || resp.StatusCode != http.StatusNotFound {
		t.Fatalf("missing-session upgrade resp = %v (err=%v), want 404", resp, err)
	}

	// 3. Upgrade with wrong Origin -> 403 before upgrade.
	conn, resp, err = h.dialWS(t, "/ws?session=real", cookie, "https://evil.example.ts.net:8443")
	if err == nil {
		conn.CloseNow()
		t.Fatal("expected wrong-origin upgrade to fail")
	}
	if resp == nil || resp.StatusCode != http.StatusForbidden {
		t.Fatalf("wrong-origin upgrade resp = %v (err=%v), want 403", resp, err)
	}

	// 4. Upgrade with missing Origin -> 403 before upgrade.
	conn, resp, err = h.dialWS(t, "/ws?session=real", cookie, "")
	if err == nil {
		conn.CloseNow()
		t.Fatal("expected missing-origin upgrade to fail")
	}
	if resp == nil || resp.StatusCode != http.StatusForbidden {
		t.Fatalf("missing-origin upgrade resp = %v (err=%v), want 403", resp, err)
	}
}

func TestWebSocket_IdleTimeout(t *testing.T) {
	const pw = "correct-horse-battery"
	h := startTmuxTestServer(t, pw, 300*time.Millisecond)
	cookie := h.loginCookie(t, pw)
	h.mustRunTmux(t, "-f", "/dev/null", "new-session", "-d", "-s", "idle-sess")

	conn, _, err := h.dialWS(t, "/ws?session=idle-sess", cookie, h.origin)
	if err != nil {
		t.Fatalf("dialWS: %v", err)
	}
	defer conn.CloseNow()

	// Do not send any messages; server should close with normal closure (1000).
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	for {
		_, _, err := conn.Read(ctx)
		if err != nil {
			if code := websocket.CloseStatus(err); code != websocket.StatusNormalClosure {
				t.Fatalf("idle close status = %d (err=%v), want 1000", code, err)
			}
			break
		}
	}

	// Session must still exist after idle timeout disconnect.
	resp, body := h.doAPI(t, http.MethodGet, "/api/sessions", cookie, nil)
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(body), `"idle-sess"`) {
		t.Fatalf("session missing after idle timeout: status=%d body=%q", resp.StatusCode, body)
	}
}

func TestWebSocket_PeriodicRevalidation_4401(t *testing.T) {
	runCase := func(t *testing.T, sessionName string, revoke func(t *testing.T, h *tmuxHarness, cookie *http.Cookie)) {
		t.Helper()
		const pw = "first-strong-password"
		h := startTmuxTestServerWithIntervals(t, pw, 0, 200*time.Millisecond)
		cookie := h.loginCookie(t, pw)
		h.mustRunTmux(t, "-f", "/dev/null", "new-session", "-d", "-s", sessionName)

		conn, _, err := h.dialWS(t, "/ws?session="+sessionName, cookie, h.origin)
		if err != nil {
			t.Fatalf("dialWS: %v", err)
		}
		defer conn.CloseNow()

		// Wait until tmux reports the attach client is connected.
		attachDeadline := time.Now().Add(5 * time.Second)
		attached := false
		for time.Now().Before(attachDeadline) {
			out, err := h.runTmux(t, "list-clients", "-t", "="+sessionName, "-F", "#{client_pid}")
			if err == nil && strings.TrimSpace(out) != "" {
				attached = true
				break
			}
			time.Sleep(50 * time.Millisecond)
		}
		if !attached {
			t.Fatalf("tmux client did not attach to %q", sessionName)
		}

		// Continuously send binary input frames (never sending ping) every ~50ms.
		writeCtx, stopWrite := context.WithCancel(context.Background())
		writeDone := make(chan struct{})
		go func() {
			defer close(writeDone)
			tk := time.NewTicker(50 * time.Millisecond)
			defer tk.Stop()
			for {
				select {
				case <-writeCtx.Done():
					return
				case <-tk.C:
					if err := conn.Write(writeCtx, websocket.MessageBinary, []byte(" ")); err != nil {
						return
					}
				}
			}
		}()
		defer func() {
			stopWrite()
			<-writeDone
		}()

		// Revoke authentication while binary frames are flowing.
		revoke(t, h, cookie)

		readCtx, cancelRead := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancelRead()
		for {
			_, _, err := conn.Read(readCtx)
			if err != nil {
				if code := websocket.CloseStatus(err); code != 4401 {
					t.Fatalf("close status = %d (err=%v), want 4401", code, err)
				}
				break
			}
		}

		stopWrite()
		<-writeDone

		// No tmux client must remain attached.
		detachDeadline := time.Now().Add(5 * time.Second)
		var clientsOut string
		for time.Now().Before(detachDeadline) {
			out, err := h.runTmux(t, "list-clients", "-t", "="+sessionName, "-F", "#{client_pid}")
			if err == nil && strings.TrimSpace(out) == "" {
				clientsOut = ""
				break
			}
			clientsOut = strings.TrimSpace(out)
			time.Sleep(50 * time.Millisecond)
		}
		if clientsOut != "" {
			t.Fatalf("tmux clients still attached after 4401 revoke: %q", clientsOut)
		}

		// The tmux session itself must still exist.
		if out, err := h.runTmux(t, "has-session", "-t", "="+sessionName); err != nil {
			t.Fatalf("tmux session %q disappeared after 4401 revoke: %v (%s)", sessionName, err, out)
		}
	}

	t.Run("Logout", func(t *testing.T) {
		runCase(t, "periodic-logout", func(t *testing.T, h *tmuxHarness, cookie *http.Cookie) {
			if err := h.mgr.Logout(cookie.Value); err != nil {
				t.Fatalf("mgr.Logout: %v", err)
			}
		})
	})

	t.Run("PasswordChange", func(t *testing.T) {
		runCase(t, "periodic-passwd", func(t *testing.T, h *tmuxHarness, _ *http.Cookie) {
			if err := auth.SetPassword(h.stateDir, "second-strong-password"); err != nil {
				t.Fatalf("auth.SetPassword: %v", err)
			}
		})
	})

	t.Run("SessionExpiry", func(t *testing.T) {
		runCase(t, "periodic-expiry", func(_ *testing.T, h *tmuxHarness, _ *http.Cookie) {
			h.clock.Advance(auth.SessionTTL + time.Second)
		})
	})
}

func shellSingleQuote(s string) string {
	return "'" + strings.ReplaceAll(s, "'", `'\''`) + "'"
}

func startRawLoggerSession(t *testing.T, h *tmuxHarness, sessName, initSeq string, cols, rows int, wantFlags string) string {
	t.Helper()
	dir := t.TempDir()
	logPath := filepath.Join(dir, "in.log")
	readyPath := filepath.Join(dir, "ready")

	var script string
	if initSeq != "" {
		script = fmt.Sprintf(
			"stty raw -echo; exec 3>%s; printf '%s'; : > %s; exec cat >&3",
			shellSingleQuote(logPath), initSeq, shellSingleQuote(readyPath),
		)
	} else {
		script = fmt.Sprintf(
			"stty raw -echo; exec 3>%s; : > %s; exec cat >&3",
			shellSingleQuote(logPath), shellSingleQuote(readyPath),
		)
	}

	h.mustRunTmux(t,
		"-f", "/dev/null",
		"new-session", "-d", "-s", sessName,
		"-x", fmt.Sprintf("%d", cols),
		"-y", fmt.Sprintf("%d", rows),
		"--", "sh", "-c", script,
	)

	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if _, err := os.Stat(readyPath); err == nil {
			out, err := h.runTmux(t, "display-message", "-p", "-t", "="+sessName+":", "#{mouse_any_flag} #{mouse_sgr_flag} #{pane_in_mode}")
			if err == nil && strings.TrimSpace(out) == wantFlags {
				return logPath
			}
		}
		time.Sleep(20 * time.Millisecond)
	}
	out, _ := h.runTmux(t, "display-message", "-p", "-t", "="+sessName+":", "#{mouse_any_flag} #{mouse_sgr_flag} #{pane_in_mode}")
	t.Fatalf("session %q did not reach ready+flags %q (last flags=%q)", sessName, wantFlags, strings.TrimSpace(out))
	return ""
}

func waitWSClientAttached(t *testing.T, h *tmuxHarness, sessName string) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		out, err := h.runTmux(t, "list-clients", "-t", "="+sessName, "-F", "#{client_pid}")
		if err == nil && strings.TrimSpace(out) != "" {
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatalf("tmux client did not attach to %q", sessName)
}

func wsSyncPing(t *testing.T, conn *websocket.Conn) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err := conn.Write(ctx, websocket.MessageText, []byte(`{"t":"ping"}`)); err != nil {
		t.Fatalf("ws write ping: %v", err)
	}
	for {
		typ, data, err := conn.Read(ctx)
		if err != nil {
			t.Fatalf("ws read waiting for pong: %v", err)
		}
		if typ == websocket.MessageText {
			var m map[string]string
			if err := json.Unmarshal(data, &m); err == nil && m["t"] == "pong" {
				return
			}
			t.Fatalf("unexpected text frame while waiting for pong: %q", string(data))
		}
	}
}

func queryPaneSize(t *testing.T, h *tmuxHarness, sessName string) (int, int) {
	t.Helper()
	out := strings.TrimSpace(h.mustRunTmux(t, "display-message", "-p", "-t", "="+sessName+":", "#{pane_width} #{pane_height}"))
	var w, ph int
	if _, err := fmt.Sscanf(out, "%d %d", &w, &ph); err != nil || w <= 0 || ph <= 0 {
		t.Fatalf("parse pane size %q: err=%v", out, err)
	}
	return w, ph
}

func waitExactLogBytes(t *testing.T, logPath string, want []byte) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	var got []byte
	for time.Now().Before(deadline) {
		var err error
		got, err = os.ReadFile(logPath)
		if err == nil && len(got) >= len(want) {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	// Brief settle check to catch unexpected extra bytes.
	time.Sleep(80 * time.Millisecond)
	got, err := os.ReadFile(logPath)
	if err != nil {
		t.Fatalf("read log %q: %v", logPath, err)
	}
	if !bytes.Equal(got, want) {
		t.Fatalf("log bytes = %q (len=%d), want %q (len=%d)", got, len(got), want, len(want))
	}
}

func TestWebSocket_Wheel(t *testing.T) {
	const pw = "correct-horse-battery"

	t.Run("MouseSGR_UpAndDown", func(t *testing.T) {
		h := startTmuxTestServer(t, pw, 0)
		cookie := h.loginCookie(t, pw)
		logPath := startRawLoggerSession(t, h, "wheel-sgr", `\033[?1000h\033[?1006h`, 80, 24, "1 1 0")

		conn, _, err := h.dialWS(t, "/ws?session=wheel-sgr&cols=80&rows=24", cookie, h.origin)
		if err != nil {
			t.Fatalf("dialWS: %v", err)
		}
		defer conn.CloseNow()
		waitWSClientAttached(t, h, "wheel-sgr")

		pwW, pwH := queryPaneSize(t, h, "wheel-sgr")
		x := pwW/2 + 1
		y := pwH/2 + 1

		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()

		// Wheel up n=3 -> exactly 3x ESC[<64;x;yM.
		if err := conn.Write(ctx, websocket.MessageText, []byte(`{"t":"wheel","dir":"up","n":3}`)); err != nil {
			t.Fatalf("write wheel up: %v", err)
		}
		wsSyncPing(t, conn)
		wantUp := strings.Repeat(fmt.Sprintf("\x1b[<64;%d;%dM", x, y), 3)
		waitExactLogBytes(t, logPath, []byte(wantUp))

		// Wheel down n=2 -> exactly 2x ESC[<65;x;yM appended.
		if err := conn.Write(ctx, websocket.MessageText, []byte(`{"t":"wheel","dir":"down","n":2}`)); err != nil {
			t.Fatalf("write wheel down: %v", err)
		}
		wsSyncPing(t, conn)
		wantDown := strings.Repeat(fmt.Sprintf("\x1b[<65;%d;%dM", x, y), 2)
		waitExactLogBytes(t, logPath, []byte(wantUp+wantDown))
	})

	t.Run("NoBytes_MouseWithoutSGR", func(t *testing.T) {
		h := startTmuxTestServer(t, pw, 0)
		cookie := h.loginCookie(t, pw)
		logPath := startRawLoggerSession(t, h, "wheel-nosgr", `\033[?1000h`, 80, 24, "1 0 0")

		conn, _, err := h.dialWS(t, "/ws?session=wheel-nosgr&cols=80&rows=24", cookie, h.origin)
		if err != nil {
			t.Fatalf("dialWS: %v", err)
		}
		defer conn.CloseNow()
		waitWSClientAttached(t, h, "wheel-nosgr")

		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		for _, msg := range []string{
			`{"t":"wheel","dir":"up","n":3}`,
			`{"t":"wheel","dir":"down","n":2}`,
		} {
			if err := conn.Write(ctx, websocket.MessageText, []byte(msg)); err != nil {
				t.Fatalf("write %s: %v", msg, err)
			}
		}
		wsSyncPing(t, conn)
		waitExactLogBytes(t, logPath, nil)

		// Positive control: raw logger is alive and receives binary input with nothing before it.
		if err := conn.Write(ctx, websocket.MessageBinary, []byte("K")); err != nil {
			t.Fatalf("write sentinel: %v", err)
		}
		waitExactLogBytes(t, logPath, []byte("K"))
	})

	t.Run("NoBytes_PlainProgram", func(t *testing.T) {
		h := startTmuxTestServer(t, pw, 0)
		cookie := h.loginCookie(t, pw)
		logPath := startRawLoggerSession(t, h, "wheel-plain", "", 80, 24, "0 0 0")

		conn, _, err := h.dialWS(t, "/ws?session=wheel-plain&cols=80&rows=24", cookie, h.origin)
		if err != nil {
			t.Fatalf("dialWS: %v", err)
		}
		defer conn.CloseNow()
		waitWSClientAttached(t, h, "wheel-plain")

		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		for _, msg := range []string{
			`{"t":"wheel","dir":"up","n":3}`,
			`{"t":"wheel","dir":"down","n":2}`,
		} {
			if err := conn.Write(ctx, websocket.MessageText, []byte(msg)); err != nil {
				t.Fatalf("write %s: %v", msg, err)
			}
		}
		wsSyncPing(t, conn)
		waitExactLogBytes(t, logPath, nil)

		// Positive control: raw logger is alive and receives binary input with nothing before it.
		if err := conn.Write(ctx, websocket.MessageBinary, []byte("K")); err != nil {
			t.Fatalf("write sentinel: %v", err)
		}
		waitExactLogBytes(t, logPath, []byte("K"))
	})

	t.Run("NoBytes_CopyModePreserved", func(t *testing.T) {
		h := startTmuxTestServer(t, pw, 0)
		cookie := h.loginCookie(t, pw)
		logPath := startRawLoggerSession(t, h, "wheel-copy", `\033[?1000h\033[?1006h`, 80, 24, "1 1 0")

		conn, _, err := h.dialWS(t, "/ws?session=wheel-copy&cols=80&rows=24", cookie, h.origin)
		if err != nil {
			t.Fatalf("dialWS: %v", err)
		}
		defer conn.CloseNow()
		waitWSClientAttached(t, h, "wheel-copy")

		// Put the pane into copy-mode.
		h.mustRunTmux(t, "copy-mode", "-t", "=wheel-copy:")
		inMode := strings.TrimSpace(h.mustRunTmux(t, "display-message", "-p", "-t", "=wheel-copy:", "#{pane_in_mode}"))
		if inMode != "1" {
			t.Fatalf("pane_in_mode after copy-mode = %q, want 1", inMode)
		}

		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		for _, msg := range []string{
			`{"t":"wheel","dir":"up","n":3}`,
			`{"t":"wheel","dir":"down","n":2}`,
		} {
			if err := conn.Write(ctx, websocket.MessageText, []byte(msg)); err != nil {
				t.Fatalf("write %s: %v", msg, err)
			}
		}
		wsSyncPing(t, conn)
		waitExactLogBytes(t, logPath, nil)

		inModeAfter := strings.TrimSpace(h.mustRunTmux(t, "display-message", "-p", "-t", "=wheel-copy:", "#{pane_in_mode}"))
		if inModeAfter != "1" {
			t.Fatalf("pane_in_mode after wheel = %q, want 1 (copy-mode must not be cancelled)", inModeAfter)
		}
	})

	t.Run("InvalidMessages_IgnoredAndAlive", func(t *testing.T) {
		h := startTmuxTestServer(t, pw, 0)
		cookie := h.loginCookie(t, pw)
		logPath := startRawLoggerSession(t, h, "wheel-invalid", `\033[?1000h\033[?1006h`, 80, 24, "1 1 0")

		conn, _, err := h.dialWS(t, "/ws?session=wheel-invalid&cols=80&rows=24", cookie, h.origin)
		if err != nil {
			t.Fatalf("dialWS: %v", err)
		}
		defer conn.CloseNow()
		waitWSClientAttached(t, h, "wheel-invalid")

		invalid := []string{
			`{"t":"wheel","dir":"left","n":1}`,
			`{"t":"wheel","dir":"up","n":0}`,
			`{"t":"wheel","dir":"up","n":11}`,
			`{"t":"wheel","dir":"up","n":-1}`,
			`{"t":"wheel","dir":"up","n":1.5}`,
			`{"t":"wheel","dir":"up"}`,
			`{"t":"wheel","dir":"up","n":"3"}`,
			`{"t":"wheel","dir":"up","n":null}`,
			`{"t":"wheel","dir":"up","n":1.0}`,
			`{"t":"wheel","n":2}`,
			`{"t":"wheel","dir":123,"n":2}`,
		}

		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		for _, msg := range invalid {
			if err := conn.Write(ctx, websocket.MessageText, []byte(msg)); err != nil {
				t.Fatalf("write invalid %s: %v", msg, err)
			}
		}

		// Connection must still work (ping -> pong) and zero bytes must be delivered.
		wsSyncPing(t, conn)
		waitExactLogBytes(t, logPath, nil)

		// Follow-up valid wheel still works on the same connection.
		pwW, pwH := queryPaneSize(t, h, "wheel-invalid")
		want := fmt.Sprintf("\x1b[<64;%d;%dM", pwW/2+1, pwH/2+1)
		if err := conn.Write(ctx, websocket.MessageText, []byte(`{"t":"wheel","dir":"up","n":1}`)); err != nil {
			t.Fatalf("write valid follow-up wheel: %v", err)
		}
		wsSyncPing(t, conn)
		waitExactLogBytes(t, logPath, []byte(want))
	})
}
