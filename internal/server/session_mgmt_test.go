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
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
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

func startServerOnExistingEnv(
	t *testing.T,
	password string,
	sock, tmuxTmpDir, stateDir string,
	authCheckInterval time.Duration,
	logf func(string, ...any),
) *tmuxHarness {
	t.Helper()
	f, roots := setup(t, []string{"127.0.0.1"})
	clk := newTestClock()
	if _, err := os.Stat(filepath.Join(stateDir, "password.json")); os.IsNotExist(err) {
		if err := auth.SetPassword(stateDir, password); err != nil {
			t.Fatal(err)
		}
	}
	mgr, err := auth.NewManager(stateDir, clk.Now)
	if err != nil {
		t.Fatal(err)
	}
	if logf == nil {
		logf = t.Logf
	}

	ctx, cancel := context.WithCancel(context.Background())
	srv, err := server.New(ctx, server.Options{
		Port:              0,
		API:               tsapi.New(f.Socket),
		Static:            web.Static(),
		Auth:              mgr,
		Tmux:              &tmux.Client{Socket: sock},
		StateDir:          stateDir,
		AuthCheckInterval: authCheckInterval,
		Logf:              logf,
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
			stateDir: stateDir,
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
	}
}

func newIsolatedTmuxEnv(t *testing.T) (sock, tmuxTmpDir string) {
	t.Helper()
	// Use a short temp dir so tmux's Unix socket path stays well under 108 bytes
	// even inside deeply nested subtests.
	var err error
	tmuxTmpDir, err = os.MkdirTemp("", "wt-tmux-*")
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv("TMUX_TMPDIR", tmuxTmpDir)
	var rb [8]byte
	if _, err := rand.Read(rb[:]); err != nil {
		t.Fatal(err)
	}
	sock = "wt-test-" + hex.EncodeToString(rb[:])
	t.Cleanup(func() {
		cmd := exec.Command("tmux", "-L", sock, "kill-server")
		cmd.Env = cleanTmuxEnv(tmuxTmpDir)
		_ = cmd.Run()
		_ = os.RemoveAll(tmuxTmpDir)
	})
	return sock, tmuxTmpDir
}

func (h *tmuxHarness) doRawAPI(t *testing.T, method, path string, cookie *http.Cookie, origin string, rawBody string) (*http.Response, []byte) {
	t.Helper()
	var bodyReader io.Reader
	if rawBody != "" {
		bodyReader = strings.NewReader(rawBody)
	}
	req, err := http.NewRequest(method, h.baseURL+path, bodyReader)
	if err != nil {
		t.Fatal(err)
	}
	if rawBody != "" {
		req.Header.Set("Content-Type", "application/json")
	}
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
	data, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	return resp, data
}

func (h *tmuxHarness) listSessions(t *testing.T, cookie *http.Cookie) []apiSession {
	t.Helper()
	resp, body := h.doAPI(t, http.MethodGet, "/api/sessions", cookie, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET /api/sessions status=%d body=%q", resp.StatusCode, body)
	}
	var list []apiSession
	if err := json.Unmarshal(body, &list); err != nil {
		t.Fatalf("unmarshal sessions: %v (%q)", err, body)
	}
	return list
}

func (h *tmuxHarness) createSession(t *testing.T, cookie *http.Cookie, name string) (string, string) {
	t.Helper()
	resp, body := h.doAPI(t, http.MethodPost, "/api/sessions", cookie, map[string]string{"name": name})
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("POST /api/sessions(%q) status=%d body=%q", name, resp.StatusCode, body)
	}
	var out struct {
		ID   string `json:"id"`
		Name string `json:"name"`
	}
	if err := json.Unmarshal(body, &out); err != nil || out.ID == "" || out.Name == "" {
		t.Fatalf("POST /api/sessions(%q) body=%q", name, body)
	}
	return out.ID, out.Name
}

func sessionNames(list []apiSession) []string {
	names := make([]string, len(list))
	for i, s := range list {
		names[i] = s.Name
	}
	return names
}

func TestSessionsAPI_Rename(t *testing.T) {
	const pw = "correct-horse-battery"
	h := startTmuxTestServer(t, pw, 0)
	cookie := h.loginCookie(t, pw)

	// Start a session running a long-lived process so we can verify pane_pid is unchanged.
	h.mustRunTmux(t, "-f", "/dev/null", "new-session", "-d", "-s", "work", "--", "sleep", "60")
	otherID, _ := h.createSession(t, cookie, "other")

	list := h.listSessions(t, cookie)
	var workID string
	for _, s := range list {
		if s.Name == "work" {
			workID = s.ID
		}
	}
	if workID == "" || otherID == "" {
		t.Fatalf("missing session ids: list=%+v", list)
	}
	tmuxID, _, _ := strings.Cut(workID, "-")
	pidBefore := strings.TrimSpace(h.mustRunTmux(t, "display-message", "-p", "-t", tmuxID+":", "#{pane_pid}"))

	// 1. Rename ok -> 200 {id, name}, pane_pid unchanged.
	resp, body := h.doAPI(t, http.MethodPatch, "/api/sessions/work", cookie, map[string]string{
		"id":   workID,
		"name": "work-v2",
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("PATCH ok status=%d body=%q, want 200", resp.StatusCode, body)
	}
	var renamed map[string]string
	if err := json.Unmarshal(body, &renamed); err != nil || renamed["id"] != workID || renamed["name"] != "work-v2" {
		t.Fatalf("PATCH ok body=%q, want id=%q name=work-v2", body, workID)
	}
	pidAfter := strings.TrimSpace(h.mustRunTmux(t, "display-message", "-p", "-t", tmuxID+":", "#{pane_pid}"))
	if pidAfter != pidBefore {
		t.Fatalf("pane_pid changed: before=%s after=%s", pidBefore, pidAfter)
	}

	// 2. Rename uses id even if URL {name} is stale.
	resp, body = h.doAPI(t, http.MethodPatch, "/api/sessions/stale-name", cookie, map[string]string{
		"id":   workID,
		"name": "work-v3",
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("PATCH stale url status=%d body=%q, want 200", resp.StatusCode, body)
	}

	// 3. Same name -> 200 without error.
	resp, body = h.doAPI(t, http.MethodPatch, "/api/sessions/work-v3", cookie, map[string]string{
		"id":   workID,
		"name": "work-v3",
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("PATCH same name status=%d body=%q, want 200", resp.StatusCode, body)
	}

	// 4. Invalid name -> 400 {"error":"invalid name"}.
	for _, bad := range []string{"", "bad name", "a:b", "a.b", strings.Repeat("x", 33)} {
		resp, body := h.doAPI(t, http.MethodPatch, "/api/sessions/work-v3", cookie, map[string]string{
			"id":   workID,
			"name": bad,
		})
		if resp.StatusCode != http.StatusBadRequest {
			t.Errorf("PATCH invalid %q status=%d, want 400", bad, resp.StatusCode)
		}
		var errObj map[string]string
		if err := json.Unmarshal(body, &errObj); err != nil || errObj["error"] != "invalid name" {
			t.Errorf("PATCH invalid %q body=%q, want invalid name", bad, body)
		}
	}

	// 5. Duplicate name -> 409 {"error":"exists"}.
	resp, body = h.doAPI(t, http.MethodPatch, "/api/sessions/work-v3", cookie, map[string]string{
		"id":   workID,
		"name": "other",
	})
	if resp.StatusCode != http.StatusConflict {
		t.Fatalf("PATCH dup status=%d body=%q, want 409", resp.StatusCode, body)
	}
	var errObj map[string]string
	if err := json.Unmarshal(body, &errObj); err != nil || errObj["error"] != "exists" {
		t.Fatalf("PATCH dup body=%q, want exists", body)
	}

	// 6. Missing session id -> 404 {"error":"not found"}.
	resp, body = h.doAPI(t, http.MethodPatch, "/api/sessions/work-v3", cookie, map[string]string{
		"id":   "$9999-1",
		"name": "fresh",
	})
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("PATCH missing status=%d body=%q, want 404", resp.StatusCode, body)
	}
	errObj = nil
	if err := json.Unmarshal(body, &errObj); err != nil || errObj["error"] != "not found" {
		t.Fatalf("PATCH missing body=%q, want not found", body)
	}
}

func TestSessionsAPI_OrderPersistenceAndLifecycle(t *testing.T) {
	const pw = "correct-horse-battery"
	sock, tmuxTmpDir := newIsolatedTmuxEnv(t)
	stateDir := filepath.Join(t.TempDir(), "web-terminal")

	h1 := startServerOnExistingEnv(t, pw, sock, tmuxTmpDir, stateDir, 0, nil)
	cookie1 := h1.loginCookie(t, pw)

	idA, _ := h1.createSession(t, cookie1, "alpha")
	idB, _ := h1.createSession(t, cookie1, "beta")
	idC, _ := h1.createSession(t, cookie1, "gamma")

	// PUT order listing gamma then alpha (omitting beta, plus a nonexistent id).
	resp, body := h1.doAPI(t, http.MethodPut, "/api/sessions/order", cookie1, map[string]any{
		"ids": []string{idC, "$9999-1", idA},
	})
	if resp.StatusCode != http.StatusNoContent {
		t.Fatalf("PUT order status=%d body=%q, want 204", resp.StatusCode, body)
	}

	// Nonexistent id dropped; omitted beta appended in its current order.
	got := sessionNames(h1.listSessions(t, cookie1))
	want := []string{"gamma", "alpha", "beta"}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("order after PUT = %v, want %v", got, want)
	}

	// Verify file permissions (0600), directory permissions (0700), and JSON contents.
	dirInfo, err := os.Stat(stateDir)
	if err != nil {
		t.Fatal(err)
	}
	if perm := dirInfo.Mode().Perm(); perm != 0o700 {
		t.Fatalf("stateDir perm = %04o, want 0700", perm)
	}
	orderPath := filepath.Join(stateDir, "session-order.json")
	fi, err := os.Stat(orderPath)
	if err != nil {
		t.Fatal(err)
	}
	if perm := fi.Mode().Perm(); perm != 0o600 {
		t.Fatalf("session-order.json perm = %04o, want 0600", perm)
	}
	rawOrderBefore, err := os.ReadFile(orderPath)
	if err != nil {
		t.Fatal(err)
	}
	var saved struct {
		Version int      `json:"version"`
		IDs     []string `json:"ids"`
	}
	if err := json.Unmarshal(rawOrderBefore, &saved); err != nil {
		t.Fatalf("unmarshal order file: %v (%q)", err, rawOrderBefore)
	}
	if saved.Version != 1 || !reflect.DeepEqual(saved.IDs, []string{idC, idA, idB}) {
		t.Fatalf("saved order = %+v, want version=1 ids=%v", saved, []string{idC, idA, idB})
	}

	// Start a NEW server instance pointing at the same stateDir and tmux socket.
	h2 := startServerOnExistingEnv(t, pw, sock, tmuxTmpDir, stateDir, 0, nil)
	cookie2 := h2.loginCookie(t, pw)

	got = sessionNames(h2.listSessions(t, cookie2))
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("order on new server instance = %v, want %v", got, want)
	}

	// New session appears last.
	_, _ = h2.createSession(t, cookie2, "delta")
	got = sessionNames(h2.listSessions(t, cookie2))
	want = []string{"gamma", "alpha", "beta", "delta"}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("order with new session = %v, want %v", got, want)
	}

	// Rename keeps order and does not touch session-order.json.
	resp, body = h2.doAPI(t, http.MethodPatch, "/api/sessions/alpha", cookie2, map[string]string{
		"id":   idA,
		"name": "alpha-new",
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("PATCH rename status=%d body=%q", resp.StatusCode, body)
	}
	got = sessionNames(h2.listSessions(t, cookie2))
	want = []string{"gamma", "alpha-new", "beta", "delta"}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("order after rename = %v, want %v", got, want)
	}
	rawOrderAfter, err := os.ReadFile(orderPath)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(rawOrderBefore, rawOrderAfter) {
		t.Fatalf("session-order.json changed on rename:\nbefore=%s\nafter=%s", rawOrderBefore, rawOrderAfter)
	}

	// Closed session is gone and the others stay in order.
	resp, _ = h2.doAPI(t, http.MethodDelete, "/api/sessions/alpha-new?id="+url.QueryEscape(idA), cookie2, nil)
	if resp.StatusCode != http.StatusNoContent {
		t.Fatalf("DELETE alpha-new status=%d, want 204", resp.StatusCode)
	}
	got = sessionNames(h2.listSessions(t, cookie2))
	want = []string{"gamma", "beta", "delta"}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("order after delete = %v, want %v", got, want)
	}
}

func TestSessionsAPI_OrderValidation400(t *testing.T) {
	const pw = "correct-horse-battery"
	h := startTmuxTestServer(t, pw, 0)
	cookie := h.loginCookie(t, pw)

	badBodies := []struct {
		name string
		body string
	}{
		{"empty_body", ""},
		{"malformed_json", "{"},
		{"trailing_data", `{"ids":[]}{}`},
		{"missing_ids", `{}`},
		{"null_ids", `{"ids":null}`},
		{"ids_not_array", `{"ids":"$0-1"}`},
		{"ids_non_string", `{"ids":[123]}`},
		{"empty_id", `{"ids":[""]}`},
		{"missing_created", `{"ids":["$0"]}`},
		{"missing_dollar", `{"ids":["0-123"]}`},
		{"non_digit_tmux_id", `{"ids":["$a-123"]}`},
		{"non_digit_created", `{"ids":["$0-abc"]}`},
		{"empty_tmux_id", `{"ids":["$-123"]}`},
		{"extra_dash", `{"ids":["$0-1-2"]}`},
		{"leading_space", `{"ids":[" $0-1"]}`},
		{"trailing_space", `{"ids":["$0-1 "]}`},
		{"duplicate_id", `{"ids":["$0-1","$1-2","$0-1"]}`},
	}

	// Add 501 distinct valid ids (> 500 limit).
	overLimit := make([]string, 501)
	for i := range overLimit {
		overLimit[i] = fmt.Sprintf("$%d-1000", i)
	}
	overJSON, _ := json.Marshal(map[string]any{"ids": overLimit})
	badBodies = append(badBodies, struct {
		name string
		body string
	}{"over_500_ids", string(overJSON)})

	for _, tc := range badBodies {
		t.Run(tc.name, func(t *testing.T) {
			resp, body := h.doRawAPI(t, http.MethodPut, "/api/sessions/order", cookie, h.origin, tc.body)
			if resp.StatusCode != http.StatusBadRequest {
				t.Fatalf("PUT %s status=%d body=%q, want 400", tc.name, resp.StatusCode, body)
			}
		})
	}

	// Boundary: exactly 500 distinct valid ids is accepted (204).
	atLimit := make([]string, 500)
	for i := range atLimit {
		atLimit[i] = fmt.Sprintf("$%d-1000", i)
	}
	atJSON, _ := json.Marshal(map[string]any{"ids": atLimit})
	resp, body := h.doRawAPI(t, http.MethodPut, "/api/sessions/order", cookie, h.origin, string(atJSON))
	if resp.StatusCode != http.StatusNoContent {
		t.Fatalf("PUT 500 ids status=%d body=%q, want 204", resp.StatusCode, body)
	}
}

func TestSessionsAPI_OrderDamagedFileAndUnknownVersion(t *testing.T) {
	const pw = "correct-horse-battery"

	cases := []struct {
		name    string
		content string
	}{
		{"damaged_json", "{not valid json"},
		{"unknown_version", `{"version":99,"ids":["$0-1"]}`},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			sock, tmuxTmpDir := newIsolatedTmuxEnv(t)
			stateDir := filepath.Join(t.TempDir(), "web-terminal")
			if err := os.MkdirAll(stateDir, 0o700); err != nil {
				t.Fatal(err)
			}
			orderPath := filepath.Join(stateDir, "session-order.json")
			if err := os.WriteFile(orderPath, []byte(tc.content), 0o600); err != nil {
				t.Fatal(err)
			}

			var logMu sync.Mutex
			var orderLogs []string
			logf := func(format string, args ...any) {
				msg := fmt.Sprintf(format, args...)
				t.Log(msg)
				if strings.Contains(msg, "session order") {
					logMu.Lock()
					orderLogs = append(orderLogs, msg)
					logMu.Unlock()
				}
			}

			h := startServerOnExistingEnv(t, pw, sock, tmuxTmpDir, stateDir, 0, logf)
			cookie := h.loginCookie(t, pw)

			idA, _ := h.createSession(t, cookie, "one")
			idB, _ := h.createSession(t, cookie, "two")

			// Multiple GETs succeed and only logged once at startup.
			_ = h.listSessions(t, cookie)
			_ = h.listSessions(t, cookie)
			logMu.Lock()
			gotLogs := len(orderLogs)
			logMu.Unlock()
			if gotLogs != 1 {
				t.Fatalf("session order log count = %d, want 1 (%v)", gotLogs, orderLogs)
			}

			// Next PUT overwrites the damaged file cleanly.
			resp, body := h.doAPI(t, http.MethodPut, "/api/sessions/order", cookie, map[string]any{
				"ids": []string{idB, idA},
			})
			if resp.StatusCode != http.StatusNoContent {
				t.Fatalf("PUT after damaged file status=%d body=%q, want 204", resp.StatusCode, body)
			}
			if got := sessionNames(h.listSessions(t, cookie)); !reflect.DeepEqual(got, []string{"two", "one"}) {
				t.Fatalf("order after PUT = %v, want [two one]", got)
			}
			raw, err := os.ReadFile(orderPath)
			if err != nil {
				t.Fatal(err)
			}
			var saved struct {
				Version int      `json:"version"`
				IDs     []string `json:"ids"`
			}
			if err := json.Unmarshal(raw, &saved); err != nil || saved.Version != 1 || !reflect.DeepEqual(saved.IDs, []string{idB, idA}) {
				t.Fatalf("overwritten file = %q, want version=1 ids=%v", raw, []string{idB, idA})
			}
		})
	}
}

func TestSessionsAPI_OrderWriteFailureKeepsOldOrder(t *testing.T) {
	const pw = "correct-horse-battery"
	h := startTmuxTestServer(t, pw, 0)
	cookie := h.loginCookie(t, pw)

	idA, _ := h.createSession(t, cookie, "first")
	idB, _ := h.createSession(t, cookie, "second")

	// Establish initial saved order [second, first].
	resp, body := h.doAPI(t, http.MethodPut, "/api/sessions/order", cookie, map[string]any{
		"ids": []string{idB, idA},
	})
	if resp.StatusCode != http.StatusNoContent {
		t.Fatalf("initial PUT status=%d body=%q, want 204", resp.StatusCode, body)
	}

	// Replace session-order.json with a directory so os.Rename fails with EISDIR.
	orderPath := filepath.Join(h.stateDir, "session-order.json")
	if err := os.Remove(orderPath); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(orderPath, 0o700); err != nil {
		t.Fatal(err)
	}

	// Attempt to change order to [first, second] -> must return 500.
	resp, _ = h.doAPI(t, http.MethodPut, "/api/sessions/order", cookie, map[string]any{
		"ids": []string{idA, idB},
	})
	if resp.StatusCode != http.StatusInternalServerError {
		t.Fatalf("failing PUT status=%d, want 500", resp.StatusCode)
	}

	// In-memory order must stay [second, first].
	if got := sessionNames(h.listSessions(t, cookie)); !reflect.DeepEqual(got, []string{"second", "first"}) {
		t.Fatalf("order after failed write = %v, want [second first]", got)
	}
}

func TestSessionsAPI_DeleteWithID(t *testing.T) {
	const pw = "correct-horse-battery"
	h := startTmuxTestServer(t, pw, 0)
	cookie := h.loginCookie(t, pw)

	idMatch, _ := h.createSession(t, cookie, "match")
	idA, _ := h.createSession(t, cookie, "alpha")
	idB, _ := h.createSession(t, cookie, "beta")
	_, _ = h.createSession(t, cookie, "legacy")

	// 1. Matching name and id -> 204, killed.
	resp, body := h.doAPI(t, http.MethodDelete, "/api/sessions/match?id="+url.QueryEscape(idMatch), cookie, nil)
	if resp.StatusCode != http.StatusNoContent {
		t.Fatalf("DELETE matching status=%d body=%q, want 204", resp.StatusCode, body)
	}
	for _, s := range h.listSessions(t, cookie) {
		if s.ID == idMatch {
			t.Fatalf("matched session %s still exists", idMatch)
		}
	}

	// 2. Name now belongs to another session: rename alpha -> alpha-moved, beta -> alpha.
	resp, body = h.doAPI(t, http.MethodPatch, "/api/sessions/alpha", cookie, map[string]string{"id": idA, "name": "alpha-moved"})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("rename alpha -> alpha-moved: %d %q", resp.StatusCode, body)
	}
	resp, body = h.doAPI(t, http.MethodPatch, "/api/sessions/beta", cookie, map[string]string{"id": idB, "name": "alpha"})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("rename beta -> alpha: %d %q", resp.StatusCode, body)
	}

	// Stale DELETE name=alpha with id=idA -> 409 {"error":"session changed"}, both survive.
	resp, body = h.doAPI(t, http.MethodDelete, "/api/sessions/alpha?id="+url.QueryEscape(idA), cookie, nil)
	if resp.StatusCode != http.StatusConflict {
		t.Fatalf("DELETE name-reassigned status=%d body=%q, want 409", resp.StatusCode, body)
	}
	var errObj map[string]string
	if err := json.Unmarshal(body, &errObj); err != nil || errObj["error"] != "session changed" {
		t.Fatalf("DELETE name-reassigned body=%q, want session changed", body)
	}
	seen := map[string]bool{}
	for _, s := range h.listSessions(t, cookie) {
		seen[s.ID] = true
	}
	if !seen[idA] || !seen[idB] {
		t.Fatalf("both sessions must survive 409; seen=%v", seen)
	}

	// 3. Name gone, id still exists -> 409 {"error":"session changed"}, session survives.
	resp, body = h.doAPI(t, http.MethodDelete, "/api/sessions/beta?id="+url.QueryEscape(idB), cookie, nil)
	if resp.StatusCode != http.StatusConflict {
		t.Fatalf("DELETE name-gone status=%d body=%q, want 409", resp.StatusCode, body)
	}
	errObj = nil
	if err := json.Unmarshal(body, &errObj); err != nil || errObj["error"] != "session changed" {
		t.Fatalf("DELETE name-gone body=%q, want session changed", body)
	}
	seen = map[string]bool{}
	for _, s := range h.listSessions(t, cookie) {
		seen[s.ID] = true
	}
	if !seen[idB] {
		t.Fatalf("session %s must survive name-gone 409", idB)
	}

	// 4. Name exists, id gone -> 409 {"error":"session changed"}, session survives.
	resp, body = h.doAPI(t, http.MethodDelete, "/api/sessions/alpha?id=$9999-1", cookie, nil)
	if resp.StatusCode != http.StatusConflict {
		t.Fatalf("DELETE id-gone status=%d body=%q, want 409", resp.StatusCode, body)
	}

	// 5. Neither exists -> 404.
	resp, _ = h.doAPI(t, http.MethodDelete, "/api/sessions/no-such?id=$9999-1", cookie, nil)
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("DELETE neither status=%d, want 404", resp.StatusCode)
	}

	// 6. No id -> closes by name (legacy behaviour).
	resp, _ = h.doAPI(t, http.MethodDelete, "/api/sessions/legacy", cookie, nil)
	if resp.StatusCode != http.StatusNoContent {
		t.Fatalf("DELETE legacy no-id status=%d, want 204", resp.StatusCode)
	}
	for _, s := range h.listSessions(t, cookie) {
		if s.Name == "legacy" {
			t.Fatal("legacy session should have been deleted")
		}
	}
}

func waitSessionRenameMsg(t *testing.T, conn *websocket.Conn, wantName string, timeout time.Duration) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	for {
		typ, data, err := conn.Read(ctx)
		if err != nil {
			t.Fatalf("waiting for session rename %q: %v", wantName, err)
		}
		if typ == websocket.MessageText {
			var msg struct {
				Type string `json:"t"`
				Name string `json:"name"`
			}
			if err := json.Unmarshal(data, &msg); err == nil && msg.Type == "session" {
				if msg.Name == wantName {
					return
				}
				t.Fatalf("got unexpected session rename %q, want %q", msg.Name, wantName)
			}
		}
	}
}

func assertCanType(t *testing.T, conn *websocket.Conn, marker string) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	// Split the echo token so the echoed command line does not match the output marker.
	cmd := fmt.Sprintf("printf '%%s-OK\\n' %s\r", marker)
	if err := conn.Write(ctx, websocket.MessageBinary, []byte(cmd)); err != nil {
		t.Fatalf("ws write %q: %v", marker, err)
	}
	want := marker + "-OK"
	var buf bytes.Buffer
	for {
		typ, data, err := conn.Read(ctx)
		if err != nil {
			t.Fatalf("ws read waiting for %q: %v (got %q)", want, err, buf.String())
		}
		if typ == websocket.MessageBinary {
			buf.Write(data)
			if strings.Contains(buf.String(), want) {
				return
			}
		}
	}
}

func TestWebSocket_RenameNotice(t *testing.T) {
	const pw = "correct-horse-battery"
	h := startTmuxTestServerWithIntervals(t, pw, 0, 100*time.Millisecond)
	cookie1 := h.loginCookie(t, pw)
	cookie2 := h.loginCookie(t, pw)

	h.mustRunTmux(t, "-f", "/dev/null", "new-session", "-d", "-s", "orig")
	list := h.listSessions(t, cookie1)
	if len(list) != 1 || list[0].Name != "orig" {
		t.Fatalf("initial list = %+v", list)
	}
	sessID := list[0].ID
	tmuxID, _, _ := strings.Cut(sessID, "-")

	conn1, _, err := h.dialWS(t, "/ws?session=orig&cols=80&rows=24", cookie1, h.origin)
	if err != nil {
		t.Fatalf("dialWS 1: %v", err)
	}
	defer conn1.CloseNow()
	conn2, _, err := h.dialWS(t, "/ws?session=orig&cols=80&rows=24", cookie2, h.origin)
	if err != nil {
		t.Fatalf("dialWS 2: %v", err)
	}
	defer conn2.CloseNow()

	// Wait until tmux reports 2 attached clients.
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		out, err := h.runTmux(t, "list-clients", "-t", tmuxID, "-F", "#{client_pid}")
		if err == nil && len(strings.Fields(out)) == 2 {
			break
		}
		time.Sleep(30 * time.Millisecond)
	}

	// 1. Rename via PATCH -> both clients receive {"t":"session","name":"via-patch"}.
	resp, body := h.doAPI(t, http.MethodPatch, "/api/sessions/orig", cookie1, map[string]string{
		"id":   sessID,
		"name": "via-patch",
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("PATCH status=%d body=%q", resp.StatusCode, body)
	}
	waitSessionRenameMsg(t, conn1, "via-patch", 5*time.Second)
	waitSessionRenameMsg(t, conn2, "via-patch", 5*time.Second)

	// Others count stays right after rename (attachKey tracks session id).
	for label, c := range map[string]*http.Cookie{"cookie1": cookie1, "cookie2": cookie2} {
		l := h.listSessions(t, c)
		if len(l) != 1 || l[0].Name != "via-patch" || l[0].Others != 1 {
			t.Fatalf("%s list after PATCH = %+v, want name=via-patch others=1", label, l)
		}
	}

	// Both clients can still type.
	assertCanType(t, conn1, "PATCH-C1")
	assertCanType(t, conn2, "PATCH-C2")

	// 2. External rename via direct `tmux rename-session` -> both clients receive notice.
	h.mustRunTmux(t, "rename-session", "-t", tmuxID, "via-tmux")
	waitSessionRenameMsg(t, conn1, "via-tmux", 5*time.Second)
	waitSessionRenameMsg(t, conn2, "via-tmux", 5*time.Second)

	// Others count still right, and both clients can still type.
	for label, c := range map[string]*http.Cookie{"cookie1": cookie1, "cookie2": cookie2} {
		l := h.listSessions(t, c)
		if len(l) != 1 || l[0].Name != "via-tmux" || l[0].Others != 1 {
			t.Fatalf("%s list after tmux rename = %+v, want name=via-tmux others=1", label, l)
		}
	}
	assertCanType(t, conn1, "TMUX-C1")
	assertCanType(t, conn2, "TMUX-C2")

	// 3. External detach after rename closes with 1000 (not 4404), proving the
	// post-exit existence check uses session id rather than the original name.
	_ = conn2.Close(websocket.StatusNormalClosure, "done")
	deadline = time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		out, err := h.runTmux(t, "list-clients", "-t", tmuxID, "-F", "#{client_pid}")
		if err == nil && len(strings.Fields(out)) == 1 {
			break
		}
		time.Sleep(30 * time.Millisecond)
	}
	h.mustRunTmux(t, "detach-client", "-s", tmuxID)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	for {
		_, _, err := conn1.Read(ctx)
		if err != nil {
			if code := websocket.CloseStatus(err); code != websocket.StatusNormalClosure {
				t.Fatalf("close status after detach of renamed session = %d (err=%v), want 1000", code, err)
			}
			break
		}
	}

	// 4. Killing the renamed session sends 4404.
	conn3, _, err := h.dialWS(t, "/ws?session=via-tmux&cols=80&rows=24", cookie1, h.origin)
	if err != nil {
		t.Fatalf("dialWS 3: %v", err)
	}
	defer conn3.CloseNow()
	waitWSClientAttached(t, h, "via-tmux")
	h.mustRunTmux(t, "kill-session", "-t", tmuxID)
	for {
		_, _, err := conn3.Read(ctx)
		if err != nil {
			if code := websocket.CloseStatus(err); code != 4404 {
				t.Fatalf("close status after kill = %d (err=%v), want 4404", code, err)
			}
			break
		}
	}
}

func TestWebSocket_RenameNoticeImmediateOnPatch(t *testing.T) {
	const pw = "correct-horse-battery"
	// Use a re-check interval far longer than the wait so the notice must come
	// directly from PATCH's notifyRename rather than the periodic ticker.
	h := startTmuxTestServerWithIntervals(t, pw, 0, time.Minute)
	cookie1 := h.loginCookie(t, pw)
	cookie2 := h.loginCookie(t, pw)

	h.mustRunTmux(t, "-f", "/dev/null", "new-session", "-d", "-s", "orig")
	list := h.listSessions(t, cookie1)
	if len(list) != 1 || list[0].Name != "orig" {
		t.Fatalf("initial list = %+v", list)
	}
	sessID := list[0].ID
	tmuxID, _, _ := strings.Cut(sessID, "-")

	conn1, _, err := h.dialWS(t, "/ws?session=orig&cols=80&rows=24", cookie1, h.origin)
	if err != nil {
		t.Fatalf("dialWS 1: %v", err)
	}
	defer conn1.CloseNow()
	conn2, _, err := h.dialWS(t, "/ws?session=orig&cols=80&rows=24", cookie2, h.origin)
	if err != nil {
		t.Fatalf("dialWS 2: %v", err)
	}
	defer conn2.CloseNow()

	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		out, err := h.runTmux(t, "list-clients", "-t", tmuxID, "-F", "#{client_pid}")
		if err == nil && len(strings.Fields(out)) == 2 {
			break
		}
		time.Sleep(30 * time.Millisecond)
	}

	resp, body := h.doAPI(t, http.MethodPatch, "/api/sessions/orig", cookie1, map[string]string{
		"id":   sessID,
		"name": "via-patch-fast",
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("PATCH status=%d body=%q", resp.StatusCode, body)
	}
	waitSessionRenameMsg(t, conn1, "via-patch-fast", 2*time.Second)
	waitSessionRenameMsg(t, conn2, "via-patch-fast", 2*time.Second)
}

func TestNewEndpointsAuthOriginAndCSP(t *testing.T) {
	const pw = "correct-horse-battery"
	h := startTmuxTestServer(t, pw, 0)
	cookie := h.loginCookie(t, pw)

	id, _ := h.createSession(t, cookie, "sec-sess")

	endpoints := []struct {
		name   string
		method string
		path   string
		body   string
	}{
		{"PATCH_rename", http.MethodPatch, "/api/sessions/sec-sess", fmt.Sprintf(`{"id":%q,"name":"renamed"}`, id)},
		{"PUT_order", http.MethodPut, "/api/sessions/order", fmt.Sprintf(`{"ids":[%q]}`, id)},
		{"DELETE_with_id", http.MethodDelete, "/api/sessions/sec-sess?id=" + url.QueryEscape(id), ""},
	}

	for _, ep := range endpoints {
		t.Run(ep.name, func(t *testing.T) {
			// Without login (with valid Origin) -> 401 + exact CSP.
			resp, _ := h.doRawAPI(t, ep.method, ep.path, nil, h.origin, ep.body)
			if resp.StatusCode != http.StatusUnauthorized {
				t.Errorf("%s unauth status = %d, want 401", ep.name, resp.StatusCode)
			}
			if got := resp.Header.Get("Content-Security-Policy"); got != wantCSP {
				t.Errorf("%s unauth CSP = %q, want %q", ep.name, got, wantCSP)
			}

			// Wrong Origin (with valid login cookie) -> 403 + exact CSP.
			resp, _ = h.doRawAPI(t, ep.method, ep.path, cookie, "https://evil.example.ts.net:8443", ep.body)
			if resp.StatusCode != http.StatusForbidden {
				t.Errorf("%s wrong Origin status = %d, want 403", ep.name, resp.StatusCode)
			}
			if got := resp.Header.Get("Content-Security-Policy"); got != wantCSP {
				t.Errorf("%s wrong Origin CSP = %q, want %q", ep.name, got, wantCSP)
			}

			// Missing Origin (with valid login cookie) -> 403 + exact CSP.
			resp, _ = h.doRawAPI(t, ep.method, ep.path, cookie, "", ep.body)
			if resp.StatusCode != http.StatusForbidden {
				t.Errorf("%s missing Origin status = %d, want 403", ep.name, resp.StatusCode)
			}
			if got := resp.Header.Get("Content-Security-Policy"); got != wantCSP {
				t.Errorf("%s missing Origin CSP = %q, want %q", ep.name, got, wantCSP)
			}
		})
	}

	// Session must still exist untouched after all rejected requests.
	list := h.listSessions(t, cookie)
	if len(list) != 1 || list[0].ID != id || list[0].Name != "sec-sess" {
		t.Fatalf("session was mutated by rejected requests: %+v", list)
	}
}

// With ?id= the id alone decides which session /ws attaches to.
func TestWebSocket_AttachByID(t *testing.T) {
	const pw = "correct-horse-battery"
	// The default 10 s name check is too slow to satisfy the 3 s waits below.
	h := startTmuxTestServer(t, pw, 0)
	cookie := h.loginCookie(t, pw)

	h.mustRunTmux(t, "-f", "/dev/null", "new-session", "-d", "-s", "orig")
	id := h.listSessions(t, cookie)[0].ID
	h.mustRunTmux(t, "rename-session", "-t", "=orig", "moved")
	h.mustRunTmux(t, "new-session", "-d", "-s", "orig") // another session takes the old name

	byID := func(id string) string { return "/ws?session=orig&id=" + url.QueryEscape(id) + "&cols=80&rows=24" }
	pane := func(name string) string { return h.mustRunTmux(t, "capture-pane", "-p", "-t", "="+name+":") }

	t.Run("RenamedSession", func(t *testing.T) {
		conn, _, err := h.dialWS(t, byID(id), cookie, h.origin)
		if err != nil {
			t.Fatalf("dialWS: %v", err)
		}
		defer conn.CloseNow()
		waitSessionRenameMsg(t, conn, "moved", 3*time.Second)
		assertCanType(t, conn, "BYID")
		if got := pane("moved"); !strings.Contains(got, "BYID-OK") {
			t.Errorf("renamed session did not receive the input: %q", got)
		}
		if got := pane("orig"); strings.Contains(got, "BYID") {
			t.Errorf("the session that took the old name received input: %q", got)
		}
	})

	t.Run("WithoutIDByName", func(t *testing.T) {
		for _, path := range []string{"/ws?session=orig", "/ws?session=orig&id="} {
			conn, _, err := h.dialWS(t, path, cookie, h.origin)
			if err != nil {
				t.Fatalf("dialWS %s: %v", path, err)
			}
			wsSyncPing(t, conn) // fails on a session message
			assertCanType(t, conn, "BYNAME")
			if got := pane("orig"); !strings.Contains(got, "BYNAME-OK") {
				t.Errorf("%s did not reach the session of that name: %q", path, got)
			}
			conn.CloseNow()
		}
	})

	t.Run("UnknownIDNoFallback", func(t *testing.T) {
		conn, resp, err := h.dialWS(t, byID("$999-1"), cookie, h.origin)
		if err == nil {
			conn.CloseNow()
			t.Fatal("unknown id with an existing name was attached")
		}
		if resp == nil || resp.StatusCode != http.StatusNotFound {
			t.Fatalf("unknown id resp = %v (err=%v), want 404", resp, err)
		}
	})

	t.Run("RefusedLikeBefore", func(t *testing.T) {
		for _, tc := range []struct {
			name   string
			cookie *http.Cookie
			origin string
			want   int
		}{
			{"no login", nil, h.origin, http.StatusUnauthorized},
			{"foreign Origin", cookie, "https://evil.example.ts.net:8443", http.StatusForbidden},
			{"no Origin", cookie, "", http.StatusForbidden},
		} {
			conn, resp, err := h.dialWS(t, byID(id), tc.cookie, tc.origin)
			if err == nil {
				conn.CloseNow()
				t.Errorf("%s: upgrade succeeded", tc.name)
				continue
			}
			if resp == nil || resp.StatusCode != tc.want {
				t.Errorf("%s: resp = %v (err=%v), want %d", tc.name, resp, err, tc.want)
			}
		}
	})
}
