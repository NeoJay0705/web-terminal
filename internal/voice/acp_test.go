package voice

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"
)

// testHome is the private HOME of this test binary. Whatever a test starts
// (shells, the fake agy) inherits it, so nothing can write into the user's home.
var testHome string

func TestMain(m *testing.M) {
	if os.Getenv("WT_FAKE_AGY") == "1" {
		os.Exit(fakeAgy(os.Args[1:]))
	}
	os.Exit(runIsolated(m))
}

func runIsolated(m *testing.M) int {
	dir, err := os.MkdirTemp("", "wt-home-*")
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		return 1
	}
	defer os.RemoveAll(dir)
	for k, v := range map[string]string{"HOME": dir, "HISTFILE": "/dev/null", "LESSHISTFILE": "-"} {
		if err := os.Setenv(k, v); err != nil {
			fmt.Fprintln(os.Stderr, err)
			return 1
		}
	}
	// Unset, these default to places below the private HOME.
	for _, k := range []string{"XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME"} {
		if err := os.Unsetenv(k); err != nil {
			fmt.Fprintln(os.Stderr, err)
			return 1
		}
	}
	testHome = dir
	return m.Run()
}

// A shell started by a test must not see the user's home.
func TestChildShellHomeIsPrivate(t *testing.T) {
	got, err := exec.Command("sh", "-c", `printf '%s\n' "$HOME" "$HISTFILE" "$LESSHISTFILE"`).Output()
	if err != nil {
		t.Fatal(err)
	}
	if want := testHome + "\n/dev/null\n-\n"; testHome == "" || string(got) != want {
		t.Fatalf("shell HOME, HISTFILE, LESSHISTFILE = %q, want %q (private HOME from TestMain)", got, want)
	}
}

type fakeEnv struct {
	t       *testing.T
	dir     string // records
	workdir string
	datadir string // fake agy data dir
	w       *Worker
}

// newFake starts a Worker whose agy is this test binary in fake mode.
func newFake(t *testing.T, mode string, timeout time.Duration) *fakeEnv {
	t.Helper()
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	fe := &fakeEnv{
		t:       t,
		dir:     t.TempDir(),
		workdir: filepath.Join(t.TempDir(), "voice"),
		datadir: filepath.Join(t.TempDir(), "agy-data"),
	}
	t.Setenv("GORACE", "atexit_sleep_ms=0") // race-built fake would otherwise sleep 1 s at exit
	t.Setenv("WT_FAKE_AGY", "1")
	t.Setenv("WT_FAKE_DIR", fe.dir)
	t.Setenv("WT_FAKE_DATA_DIR", fe.datadir)
	t.Setenv("WT_FAKE_MODE", mode)
	fe.w = NewWorker(WorkerConfig{
		AgyPath:        exe,
		WorkDir:        fe.workdir,
		AgyDataDir:     fe.datadir,
		RequestTimeout: timeout,
		CleanTimeout:   5 * time.Second,
		Logf:           t.Logf,
	})
	t.Cleanup(fe.w.Close)
	return fe
}

func (fe *fakeEnv) setMode(mode string) { fe.t.Setenv("WT_FAKE_MODE", mode) }

func (fe *fakeEnv) lines(name string) []string {
	b, _ := os.ReadFile(filepath.Join(fe.dir, name))
	var out []string
	for _, l := range strings.Split(string(b), "\n") {
		if strings.TrimSpace(l) != "" {
			out = append(out, l)
		}
	}
	return out
}

type recMsg struct {
	ID     json.RawMessage `json:"id"`
	Method string          `json:"method"`
	Params json.RawMessage `json:"params"`
	Error  *struct {
		Code int `json:"code"`
	} `json:"error"`
}

func (fe *fakeEnv) messages() []recMsg {
	var out []recMsg
	for _, l := range fe.lines("messages.log") {
		var m recMsg
		if err := json.Unmarshal([]byte(l), &m); err != nil {
			fe.t.Fatalf("bad recorded line: %v", err)
		}
		out = append(out, m)
	}
	return out
}

func (fe *fakeEnv) methods() []string {
	var out []string
	for _, m := range fe.messages() {
		if m.Method != "" {
			out = append(out, m.Method)
		}
	}
	return out
}

func (fe *fakeEnv) count(method string) int {
	n := 0
	for _, m := range fe.methods() {
		if m == method {
			n++
		}
	}
	return n
}

type cleanRec struct {
	Args         []string `json:"args"`
	AcpAlive     bool     `json:"acp_alive"`
	FilesExisted bool     `json:"files_existed"`
}

func (fe *fakeEnv) cleans() []cleanRec {
	var out []cleanRec
	for _, l := range fe.lines("cleans.log") {
		var c cleanRec
		if err := json.Unmarshal([]byte(l), &c); err != nil {
			fe.t.Fatal(err)
		}
		out = append(out, c)
	}
	return out
}

func (fe *fakeEnv) sids() []string {
	var out []string
	for _, l := range fe.lines("sids.log") {
		var s string
		_ = json.Unmarshal([]byte(l), &s)
		out = append(out, s)
	}
	return out
}

// finish waits for cleanup (Close takes the serialisation lock).
func (fe *fakeEnv) finish() { fe.w.Close() }

func testWAV() []byte {
	return EncodeWAV(cat(silence(500), tone(1000, -20), silence(500)))
}

func wantClean(sid string) []string { return []string{"conversations", "clean", "--yes", sid} }

func TestVV2NormalFlowOrderAndParams(t *testing.T) {
	fe := newFake(t, "normal", 5*time.Second)
	svc := NewService(fe.w)

	input := EncodeWAV(cat(silence(2000), tone(1000, -20), silence(2000)))
	samples, _ := ParseWAV(input)
	trimmed, _ := Trim(samples, SensNormal)
	wantWAV := EncodeWAV(trimmed)
	if len(wantWAV) >= len(input) {
		t.Fatal("test setup: trimming should shorten the audio")
	}

	got, err := svc.Transcribe(context.Background(), input, SensNormal)
	if err != nil || got != "你好 world" {
		t.Fatalf("Transcribe = %q, %v", got, err)
	}
	fe.finish()

	if want := []string{"initialize", "session/new", "session/set_model", "session/prompt", "session/close"}; !reflect.DeepEqual(fe.methods(), want) {
		t.Fatalf("methods = %v, want %v", fe.methods(), want)
	}

	// process start: arguments, cwd, agent definition
	starts := fe.lines("starts.log")
	if len(starts) != 1 {
		t.Fatalf("starts = %d", len(starts))
	}
	var st struct {
		Args  []string
		Cwd   string
		Agent string
	}
	_ = json.Unmarshal([]byte(starts[0]), &st)
	if want := []string{"acp", "--agent", "wt_stt", "--include-default-customizations=false", "--sandbox"}; !reflect.DeepEqual(st.Args, want) {
		t.Fatalf("args = %v", st.Args)
	}
	if st.Cwd != fe.workdir {
		t.Fatalf("cwd = %q, want %q", st.Cwd, fe.workdir)
	}
	if st.Agent != agentFile || !strings.Contains(st.Agent, "name: wt_stt") {
		t.Fatalf("agent file = %q", st.Agent)
	}
	if fi, err := os.Stat(filepath.Join(fe.workdir, ".agents", "agents", "wt_stt.md")); err != nil || fi.Mode().Perm() != 0o600 {
		t.Fatalf("agent file stat: %v %v", fi, err)
	}
	if fi, err := os.Stat(fe.workdir); err != nil || fi.Mode().Perm() != 0o700 {
		t.Fatalf("workdir perm: %v %v", fi, err)
	}

	msgs := fe.messages()
	sids := fe.sids()
	if len(sids) != 1 {
		t.Fatalf("sids = %v", sids)
	}
	sid := sids[0]
	var init struct {
		ProtocolVersion    int            `json:"protocolVersion"`
		ClientCapabilities map[string]any `json:"clientCapabilities"`
	}
	_ = json.Unmarshal(msgs[0].Params, &init)
	if init.ProtocolVersion != 1 || init.ClientCapabilities == nil {
		t.Fatalf("initialize params = %s", msgs[0].Params)
	}
	var nw struct {
		Cwd        string `json:"cwd"`
		McpServers []any  `json:"mcpServers"`
	}
	_ = json.Unmarshal(msgs[1].Params, &nw)
	if nw.Cwd != fe.workdir || nw.McpServers == nil || len(nw.McpServers) != 0 {
		t.Fatalf("session/new params = %s", msgs[1].Params)
	}
	var sm struct{ SessionID, ModelID string }
	_ = json.Unmarshal(msgs[2].Params, &sm)
	if sm.SessionID != sid || sm.ModelID != "gemini-4-hydrogen-low" {
		t.Fatalf("set_model params = %s", msgs[2].Params)
	}
	var pr struct {
		SessionID string `json:"sessionId"`
		Prompt    []struct {
			Type     string `json:"type"`
			MimeType string `json:"mimeType"`
			Data     string `json:"data"`
			Text     string `json:"text"`
		} `json:"prompt"`
	}
	_ = json.Unmarshal(msgs[3].Params, &pr)
	if pr.SessionID != sid || len(pr.Prompt) != 2 {
		t.Fatalf("prompt params = %.200s", msgs[3].Params)
	}
	if pr.Prompt[0].Type != "audio" || pr.Prompt[0].MimeType != "audio/wav" {
		t.Fatalf("prompt[0] = %+v", pr.Prompt[0])
	}
	raw, err := base64.StdEncoding.DecodeString(pr.Prompt[0].Data)
	if err != nil || string(raw) != string(wantWAV) {
		t.Fatalf("audio data is not the trimmed WAV (err=%v, %d vs %d bytes)", err, len(raw), len(wantWAV))
	}
	if pr.Prompt[1].Type != "text" || pr.Prompt[1].Text != "逐字轉寫這段語音。" {
		t.Fatalf("prompt[1] = %+v", pr.Prompt[1])
	}
	var cl struct{ SessionID string }
	_ = json.Unmarshal(msgs[4].Params, &cl)
	if cl.SessionID != sid {
		t.Fatalf("close params = %s", msgs[4].Params)
	}

	cleans := fe.cleans()
	if len(cleans) != 1 || !reflect.DeepEqual(cleans[0].Args, wantClean(sid)) {
		t.Fatalf("cleans = %+v, want exactly clean of %s", cleans, sid)
	}
	if !cleans[0].AcpAlive {
		t.Fatal("on success the process must stay alive (resident)")
	}
}

func TestVV2ProcessIsReusedAcrossRequests(t *testing.T) {
	fe := newFake(t, "normal", 5*time.Second)
	for i := 0; i < 2; i++ {
		if _, err := fe.w.Transcribe(context.Background(), testWAV()); err != nil {
			t.Fatal(err)
		}
	}
	fe.finish()
	if n := len(fe.lines("starts.log")); n != 1 {
		t.Fatalf("starts = %d, want 1 (resident process)", n)
	}
	if n := len(fe.cleans()); n != 2 {
		t.Fatalf("cleans = %d, want 2", n)
	}
}

func TestVV2StartBackgroundWarmsUp(t *testing.T) {
	fe := newFake(t, "normal", 5*time.Second)
	fe.w.StartBackground()
	deadline := time.Now().Add(5 * time.Second)
	for len(fe.lines("starts.log")) == 0 || fe.count("initialize") == 0 {
		if time.Now().After(deadline) {
			t.Fatal("background start did not happen")
		}
		time.Sleep(10 * time.Millisecond)
	}
	if _, err := fe.w.Transcribe(context.Background(), testWAV()); err != nil {
		t.Fatal(err)
	}
	fe.finish()
	if n := len(fe.lines("starts.log")); n != 1 {
		t.Fatalf("starts = %d, want 1", n)
	}
}

func TestVV2MultiChunkConcatAndWhitespace(t *testing.T) {
	fe := newFake(t, "multichunk", 5*time.Second)
	got, err := fe.w.Transcribe(context.Background(), testWAV())
	if err != nil {
		t.Fatal(err)
	}
	if want := "你好 世界 hello world"; got != want {
		t.Fatalf("text = %q, want %q", got, want)
	}
}

func TestVV2LongLineOver64KiB(t *testing.T) {
	fe := newFake(t, "bigline", 5*time.Second)
	got, err := fe.w.Transcribe(context.Background(), testWAV())
	if err != nil {
		t.Fatal(err)
	}
	if want := strings.Repeat("a", 300_000) + " end"; got != want {
		t.Fatalf("len(text) = %d, want %d", len(got), len(want))
	}
}

func TestVV2EmptyTranscriptIsNoSpeech(t *testing.T) {
	fe := newFake(t, "empty", 5*time.Second)
	_, err := fe.w.Transcribe(context.Background(), testWAV())
	if !errors.Is(err, ErrNoSpeech) {
		t.Fatalf("err = %v, want ErrNoSpeech", err)
	}
	fe.finish()
	if c := fe.cleans(); len(c) != 1 {
		t.Fatalf("cleans = %+v, want 1", c)
	}
}

func TestVV2ClientRequestGetsMethodNotFound(t *testing.T) {
	fe := newFake(t, "client_request", 5*time.Second)
	got, err := fe.w.Transcribe(context.Background(), testWAV())
	if err != nil || got != "after-permission" {
		t.Fatalf("Transcribe = %q, %v (turn must still complete)", got, err)
	}
	fe.finish()
	found := false
	for _, m := range fe.messages() {
		if string(m.ID) == `"srv-1"` {
			found = true
			if m.Error == nil || m.Error.Code != -32601 || m.Method != "" {
				t.Fatalf("reply to client request = %+v", m)
			}
		}
	}
	if !found {
		t.Fatal("no reply to the agy->client request")
	}
}

func TestVV2RPCErrorMapping(t *testing.T) {
	cases := []struct {
		msg  string
		want error
	}{
		{"Resource has been exhausted (e.g. check quota).", ErrQuota},
		{"HTTP 429 Too Many Requests", ErrQuota},
		{"RESOURCE_EXHAUSTED: try later", ErrQuota},
		{"QuOtA exceeded", ErrQuota},
		{"internal boom", ErrFailed},
	}
	for _, tc := range cases {
		t.Run(tc.msg, func(t *testing.T) {
			fe := newFake(t, "rpcerror", 5*time.Second)
			t.Setenv("WT_FAKE_ERRMSG", tc.msg)
			_, err := fe.w.Transcribe(context.Background(), testWAV())
			if !errors.Is(err, tc.want) {
				t.Fatalf("err = %v, want %v", err, tc.want)
			}
			if tc.want == ErrFailed && (errors.Is(err, ErrQuota) || errors.Is(err, ErrTimeout)) {
				t.Fatalf("err = %v has the wrong class", err)
			}
			fe.finish()
			sids := fe.sids()
			cleans := fe.cleans()
			if len(sids) != 1 || len(cleans) != 1 || !reflect.DeepEqual(cleans[0].Args, wantClean(sids[0])) {
				t.Fatalf("sids=%v cleans=%+v: clean must run once with the exact sid", sids, cleans)
			}
			if cleans[0].AcpAlive {
				t.Fatal("process must be killed and reaped before clean on failure")
			}
			if fe.count("session/close") != 0 {
				t.Fatal("session/close must not be sent to a killed process")
			}
		})
	}
}

func TestVV2StopReasonNotEndTurn(t *testing.T) {
	fe := newFake(t, "stopmax", 5*time.Second)
	text, err := fe.w.Transcribe(context.Background(), testWAV())
	if !errors.Is(err, ErrFailed) || text != "" {
		t.Fatalf("Transcribe = %q, %v; want ErrFailed", text, err)
	}
	fe.finish()
	cleans := fe.cleans()
	if len(cleans) != 1 || !reflect.DeepEqual(cleans[0].Args, wantClean(fe.sids()[0])) || cleans[0].AcpAlive {
		t.Fatalf("cleans = %+v", cleans)
	}
}

func TestVV2TimeoutKillsCleansAndRestarts(t *testing.T) {
	fe := newFake(t, "hang", 500*time.Millisecond)
	t0 := time.Now()
	_, err := fe.w.Transcribe(context.Background(), testWAV())
	if !errors.Is(err, ErrTimeout) {
		t.Fatalf("err = %v, want ErrTimeout", err)
	}
	if d := time.Since(t0); d > 3*time.Second {
		t.Fatalf("timeout took %s", d)
	}

	// The next request restarts the process.
	fe.setMode("normal")
	got, err := fe.w.Transcribe(context.Background(), testWAV())
	if err != nil || got != "你好 world" {
		t.Fatalf("second Transcribe = %q, %v", got, err)
	}
	fe.finish()

	if n := len(fe.lines("starts.log")); n != 2 {
		t.Fatalf("starts = %d, want 2 (restart after timeout)", n)
	}
	sids := fe.sids()
	cleans := fe.cleans()
	if len(sids) != 2 || len(cleans) != 2 {
		t.Fatalf("sids=%v cleans=%+v", sids, cleans)
	}
	if !reflect.DeepEqual(cleans[0].Args, wantClean(sids[0])) || cleans[0].AcpAlive {
		t.Fatalf("timeout clean = %+v, want sid %s with the process already exited", cleans[0], sids[0])
	}
	if !reflect.DeepEqual(cleans[1].Args, wantClean(sids[1])) {
		t.Fatalf("second clean = %+v", cleans[1])
	}
}

func TestVV2ClientCancelKillsAndCleans(t *testing.T) {
	fe := newFake(t, "hang", 10*time.Second)
	ctx, cancel := context.WithCancel(context.Background())
	go func() { time.Sleep(300 * time.Millisecond); cancel() }()
	_, err := fe.w.Transcribe(ctx, testWAV())
	if !errors.Is(err, ErrFailed) || errors.Is(err, ErrTimeout) {
		t.Fatalf("err = %v, want ErrFailed (not timeout)", err)
	}
	fe.finish()
	cleans := fe.cleans()
	if len(cleans) != 1 || !reflect.DeepEqual(cleans[0].Args, wantClean(fe.sids()[0])) || cleans[0].AcpAlive {
		t.Fatalf("cleans = %+v", cleans)
	}
}

func TestVV2DeathBeforePromptRetriesOnce(t *testing.T) {
	for _, mode := range []string{"die_new_once", "die_setmodel_once"} {
		t.Run(mode, func(t *testing.T) {
			fe := newFake(t, mode, 5*time.Second)
			got, err := fe.w.Transcribe(context.Background(), testWAV())
			if err != nil || got != "你好 world" {
				t.Fatalf("Transcribe = %q, %v; want the retry to succeed", got, err)
			}
			fe.finish()
			if n := len(fe.lines("starts.log")); n != 2 {
				t.Fatalf("starts = %d, want 2", n)
			}
			if n := fe.count("session/prompt"); n != 1 {
				t.Fatalf("prompt count = %d, want 1", n)
			}
			// Every session id that was handed out gets cleaned, exactly once.
			sids := fe.sids()
			var got2 []string
			for _, c := range fe.cleans() {
				got2 = append(got2, c.Args[len(c.Args)-1])
				if !reflect.DeepEqual(c.Args[:3], []string{"conversations", "clean", "--yes"}) || len(c.Args) != 4 {
					t.Fatalf("bad clean args %v", c.Args)
				}
			}
			if !reflect.DeepEqual(got2, sids) {
				t.Fatalf("cleaned %v, sids %v", got2, sids)
			}
		})
	}
}

func TestVV2DeathBeforePromptRetriesOnlyOnce(t *testing.T) {
	// A process that dies on every session/new is retried exactly once.
	fe := newFake(t, "die_new_once", 5*time.Second)
	// make "once" mean "always": every start counts as the first
	exe, _ := os.Executable()
	script := filepath.Join(t.TempDir(), "agy")
	// wrapper truncates the start log so nStart is always 1
	body := "#!/bin/sh\nif [ \"$1\" = acp ]; then rm -f \"$WT_FAKE_DIR/starts.log\"; fi\nexec " + exe + " \"$@\"\n"
	if err := os.WriteFile(script, []byte(body), 0o700); err != nil {
		t.Fatal(err)
	}
	fe.w = NewWorker(WorkerConfig{AgyPath: script, WorkDir: fe.workdir, AgyDataDir: fe.datadir, RequestTimeout: 5 * time.Second, Logf: t.Logf})
	t.Cleanup(fe.w.Close)
	_, err := fe.w.Transcribe(context.Background(), testWAV())
	if !errors.Is(err, ErrFailed) {
		t.Fatalf("err = %v, want ErrFailed after one retry", err)
	}
	fe.finish()
	if n := fe.count("session/new"); n != 2 {
		t.Fatalf("session/new count = %d, want 2 (one retry)", n)
	}
	if fe.count("session/prompt") != 0 {
		t.Fatal("prompt must not have been sent")
	}
}

func TestVV2DeathAfterPromptNoRetry(t *testing.T) {
	fe := newFake(t, "die_after_prompt", 5*time.Second)
	_, err := fe.w.Transcribe(context.Background(), testWAV())
	if !errors.Is(err, ErrFailed) {
		t.Fatalf("err = %v, want ErrFailed", err)
	}
	fe.finish()
	if n := fe.count("session/prompt"); n != 1 {
		t.Fatalf("prompt count = %d, want exactly 1 (no retry once sent)", n)
	}
	if n := len(fe.lines("starts.log")); n != 1 {
		t.Fatalf("starts = %d, want 1", n)
	}
	cleans := fe.cleans()
	if len(cleans) != 1 || !reflect.DeepEqual(cleans[0].Args, wantClean(fe.sids()[0])) || cleans[0].AcpAlive {
		t.Fatalf("cleans = %+v", cleans)
	}
}

func TestVV2MissingOrInvalidSessionIDNoClean(t *testing.T) {
	cases := map[string]struct{ mode, sid string }{
		"missing":      {"nosid", ""},
		"empty":        {"sid", ""},
		"too short":    {"sid", "abc"},
		"path":         {"sid", "../../etc/passwd"},
		"flag-like":    {"sid", "--all-conversations"},
		"space":        {"sid", "abcdefgh ijkl"},
		"semicolon":    {"sid", "abcdefgh;rm"},
		"too long":     {"sid", strings.Repeat("a", 129)},
		"newline":      {"sid", "abcdefgh\nrm"},
		"non-ASCII id": {"sid", "會話會話會話會話會話"},
	}
	for name, tc := range cases {
		t.Run(name, func(t *testing.T) {
			fe := newFake(t, tc.mode, 5*time.Second)
			t.Setenv("WT_FAKE_SID", tc.sid)
			_, err := fe.w.Transcribe(context.Background(), testWAV())
			if !errors.Is(err, ErrFailed) {
				t.Fatalf("err = %v, want ErrFailed", err)
			}
			fe.finish()
			if c := fe.cleans(); len(c) != 0 {
				t.Fatalf("clean must not run, got %+v", c)
			}
			if fe.count("session/prompt") != 0 {
				t.Fatal("prompt must not be sent without a valid session id")
			}
		})
	}
}

func TestVV2ValidSessionIDBoundaries(t *testing.T) {
	for _, sid := range []string{"abcdefgh", "A-b_C-d_9", strings.Repeat("z", 128)} {
		fe := newFake(t, "sid", 5*time.Second)
		t.Setenv("WT_FAKE_SID", sid)
		if _, err := fe.w.Transcribe(context.Background(), testWAV()); err != nil {
			t.Fatalf("sid %q: %v", sid, err)
		}
		fe.finish()
		if c := fe.cleans(); len(c) != 1 || !reflect.DeepEqual(c[0].Args, wantClean(sid)) {
			t.Fatalf("sid %q: cleans = %+v", sid, c)
		}
	}
}

func TestVV2ConcurrentRequestsAreSerialised(t *testing.T) {
	fe := newFake(t, "slow", 10*time.Second)
	var wg sync.WaitGroup
	results := make([]string, 2)
	errs := make([]error, 2)
	for i := range results {
		wg.Add(1)
		go func() {
			defer wg.Done()
			results[i], errs[i] = fe.w.Transcribe(context.Background(), testWAV())
		}()
	}
	wg.Wait()
	for _, err := range errs {
		if err != nil {
			t.Fatal(err)
		}
	}
	fe.finish()

	want := []string{"initialize",
		"session/new", "session/set_model", "session/prompt", "session/close",
		"session/new", "session/set_model", "session/prompt", "session/close"}
	if !reflect.DeepEqual(fe.methods(), want) {
		t.Fatalf("methods = %v\nwant (no interleaving) %v", fe.methods(), want)
	}
	if !((results[0] == "text-1" && results[1] == "text-2") || (results[0] == "text-2" && results[1] == "text-1")) {
		t.Fatalf("results = %v, want text-1 and text-2 (no cross-talk)", results)
	}
	if n := len(fe.cleans()); n != 2 {
		t.Fatalf("cleans = %d", n)
	}
}

func TestVV2WaitingForLockHonoursContext(t *testing.T) {
	fe := newFake(t, "slow", 10*time.Second)
	go func() { _, _ = fe.w.Transcribe(context.Background(), testWAV()) }()
	time.Sleep(50 * time.Millisecond)
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Millisecond)
	defer cancel()
	// Whatever the first request is doing, a short deadline must come back
	// quickly as a timeout rather than hanging on the lock.
	t0 := time.Now()
	_, err := fe.w.Transcribe(ctx, testWAV())
	if !errors.Is(err, ErrTimeout) {
		t.Fatalf("err = %v, want ErrTimeout", err)
	}
	if time.Since(t0) > 2*time.Second {
		t.Fatal("lock wait ignored the deadline")
	}
}

func TestVV2CloseKillsProcessAndRefusesRequests(t *testing.T) {
	fe := newFake(t, "normal", 5*time.Second)
	if _, err := fe.w.Transcribe(context.Background(), testWAV()); err != nil {
		t.Fatal(err)
	}
	fe.w.Close()
	starts := fe.lines("starts.log")
	var s struct{ Pid int }
	_ = json.Unmarshal([]byte(starts[0]), &s)
	if processAlive(s.Pid) {
		t.Fatal("agy process still alive after Close")
	}
	if _, err := fe.w.Transcribe(context.Background(), testWAV()); !errors.Is(err, ErrFailed) {
		t.Fatalf("after Close: err = %v, want ErrFailed", err)
	}
	if n := len(fe.lines("starts.log")); n != 1 {
		t.Fatalf("Close must not allow a restart (starts=%d)", n)
	}
}

func TestVV2RestartAfterIdleDeath(t *testing.T) {
	fe := newFake(t, "normal", 5*time.Second)
	if _, err := fe.w.Transcribe(context.Background(), testWAV()); err != nil {
		t.Fatal(err)
	}
	// Kill the resident process behind the Worker's back.
	fe.w.sem <- struct{}{}
	p := fe.w.proc
	_ = p.cmd.Process.Kill()
	<-p.done
	<-fe.w.sem

	if got, err := fe.w.Transcribe(context.Background(), testWAV()); err != nil || got != "你好 world" {
		t.Fatalf("Transcribe = %q, %v", got, err)
	}
	fe.finish()
	if n := len(fe.lines("starts.log")); n != 2 {
		t.Fatalf("starts = %d, want 2", n)
	}
}

func TestVV2StartFailureIsFailed(t *testing.T) {
	w := NewWorker(WorkerConfig{
		AgyPath:    "/nonexistent/agy",
		WorkDir:    filepath.Join(t.TempDir(), "v"),
		AgyDataDir: filepath.Join(t.TempDir(), "agy-data"),
		Logf:       t.Logf,
	})
	defer w.Close()
	if _, err := w.Transcribe(context.Background(), testWAV()); !errors.Is(err, ErrFailed) {
		t.Fatalf("err = %v, want ErrFailed", err)
	}
}

func seedSessionFiles(t *testing.T, dataDir, sid string) {
	t.Helper()
	files := map[string]string{
		filepath.Join(dataDir, "brain", sid, ".user_uploaded", "x.wav"): "unrelated-wav",
		filepath.Join(dataDir, "implicit", sid+".pb"):                   "unrelated-pb",
		filepath.Join(dataDir, "annotations", sid+".pbtxt"):             "unrelated-pbtxt",
	}
	for p, body := range files {
		if err := os.MkdirAll(filepath.Dir(p), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
	}
}

func assertSessionFilesGone(t *testing.T, dataDir, sid string) {
	t.Helper()
	paths := []string{
		filepath.Join(dataDir, "brain", sid),
		filepath.Join(dataDir, "implicit", sid+".pb"),
		filepath.Join(dataDir, "annotations", sid+".pbtxt"),
	}
	for _, p := range paths {
		if _, err := os.Stat(p); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("expected %s to be removed, stat err = %v", p, err)
		}
	}
}

func assertSessionFilesExist(t *testing.T, dataDir, sid string) {
	t.Helper()
	paths := []string{
		filepath.Join(dataDir, "brain", sid, ".user_uploaded", "x.wav"),
		filepath.Join(dataDir, "implicit", sid+".pb"),
		filepath.Join(dataDir, "annotations", sid+".pbtxt"),
	}
	for _, p := range paths {
		if _, err := os.Stat(p); err != nil {
			t.Fatalf("expected unrelated file %s to remain, stat err = %v", p, err)
		}
	}
}

func TestVV2RemovesLeftoverFilesAfterSuccess(t *testing.T) {
	fe := newFake(t, "normal", 5*time.Second)
	const otherSID = "other-session-0001"
	seedSessionFiles(t, fe.datadir, otherSID)

	got, err := fe.w.Transcribe(context.Background(), testWAV())
	if err != nil || got != "你好 world" {
		t.Fatalf("Transcribe = %q, %v", got, err)
	}
	fe.finish()

	sids := fe.sids()
	cleans := fe.cleans()
	if len(sids) != 1 || len(cleans) != 1 || !reflect.DeepEqual(cleans[0].Args, wantClean(sids[0])) {
		t.Fatalf("sids=%v cleans=%+v", sids, cleans)
	}
	if !cleans[0].FilesExisted {
		t.Fatal("expected per-session files to exist before conversations clean ran")
	}
	assertSessionFilesGone(t, fe.datadir, sids[0])
	assertSessionFilesExist(t, fe.datadir, otherSID)
}

func TestVV2RemovesLeftoverFilesAfterPromptError(t *testing.T) {
	fe := newFake(t, "rpcerror", 5*time.Second)
	t.Setenv("WT_FAKE_ERRMSG", "internal boom")
	const otherSID = "other-session-0002"
	seedSessionFiles(t, fe.datadir, otherSID)

	_, err := fe.w.Transcribe(context.Background(), testWAV())
	if !errors.Is(err, ErrFailed) {
		t.Fatalf("err = %v, want ErrFailed", err)
	}
	fe.finish()

	sids := fe.sids()
	cleans := fe.cleans()
	if len(sids) != 1 || len(cleans) != 1 || !reflect.DeepEqual(cleans[0].Args, wantClean(sids[0])) || cleans[0].AcpAlive {
		t.Fatalf("sids=%v cleans=%+v", sids, cleans)
	}
	if !cleans[0].FilesExisted {
		t.Fatal("expected per-session files to exist before conversations clean ran")
	}
	assertSessionFilesGone(t, fe.datadir, sids[0])
	assertSessionFilesExist(t, fe.datadir, otherSID)
}

func TestVV2RemovesLeftoverFilesAfterTimeout(t *testing.T) {
	fe := newFake(t, "hang", 500*time.Millisecond)
	const otherSID = "other-session-0003"
	seedSessionFiles(t, fe.datadir, otherSID)

	_, err := fe.w.Transcribe(context.Background(), testWAV())
	if !errors.Is(err, ErrTimeout) {
		t.Fatalf("err = %v, want ErrTimeout", err)
	}
	fe.finish()

	sids := fe.sids()
	cleans := fe.cleans()
	if len(sids) != 1 || len(cleans) != 1 || !reflect.DeepEqual(cleans[0].Args, wantClean(sids[0])) || cleans[0].AcpAlive {
		t.Fatalf("sids=%v cleans=%+v", sids, cleans)
	}
	if !cleans[0].FilesExisted {
		t.Fatal("expected per-session files to exist before conversations clean ran")
	}
	assertSessionFilesGone(t, fe.datadir, sids[0])
	assertSessionFilesExist(t, fe.datadir, otherSID)
}

func TestVV2RemovesLeftoverFilesWhenCleanCommandFails(t *testing.T) {
	fe := newFake(t, "normal", 5*time.Second)
	t.Setenv("WT_FAKE_CLEAN_FAIL", "1")
	const otherSID = "other-session-0004"
	seedSessionFiles(t, fe.datadir, otherSID)

	if _, err := fe.w.Transcribe(context.Background(), testWAV()); err != nil {
		t.Fatalf("Transcribe err = %v", err)
	}
	fe.finish()

	sids := fe.sids()
	cleans := fe.cleans()
	if len(sids) != 1 || len(cleans) != 1 || !cleans[0].FilesExisted {
		t.Fatalf("sids=%v cleans=%+v", sids, cleans)
	}
	assertSessionFilesGone(t, fe.datadir, sids[0])
	assertSessionFilesExist(t, fe.datadir, otherSID)
}

func TestVV2MissingOrInvalidSIDLeavesFilesUntouched(t *testing.T) {
	cases := map[string]struct{ mode, sid string }{
		"missing":   {"nosid", ""},
		"empty":     {"sid", ""},
		"too short": {"sid", "abc"},
		"path":      {"sid", "../../etc/passwd"},
		"flag-like": {"sid", "--all-conversations"},
	}
	for name, tc := range cases {
		t.Run(name, func(t *testing.T) {
			fe := newFake(t, tc.mode, 5*time.Second)
			t.Setenv("WT_FAKE_SID", tc.sid)
			const otherSID = "other-session-keep"
			seedSessionFiles(t, fe.datadir, otherSID)

			_, err := fe.w.Transcribe(context.Background(), testWAV())
			if !errors.Is(err, ErrFailed) {
				t.Fatalf("err = %v, want ErrFailed", err)
			}
			fe.finish()

			if c := fe.cleans(); len(c) != 0 {
				t.Fatalf("clean must not run, got %+v", c)
			}
			// Defense-in-depth: direct call with invalid sid also removes nothing.
			fe.w.removeSessionFiles(tc.sid)
			assertSessionFilesExist(t, fe.datadir, otherSID)
		})
	}
}

func TestVV2DefaultAgyDataDirAndMissingHome(t *testing.T) {
	t.Run("default_from_HOME", func(t *testing.T) {
		fe := newFake(t, "normal", 5*time.Second)
		fakeHome := t.TempDir()
		t.Setenv("HOME", fakeHome)
		defaultDataDir := filepath.Join(fakeHome, ".gemini", "antigravity-cli")
		t.Setenv("WT_FAKE_DATA_DIR", defaultDataDir)

		const otherSID = "other-session-home"
		seedSessionFiles(t, defaultDataDir, otherSID)

		exe, err := os.Executable()
		if err != nil {
			t.Fatal(err)
		}
		fe.w = NewWorker(WorkerConfig{
			AgyPath:        exe,
			WorkDir:        fe.workdir,
			AgyDataDir:     "", // intentionally empty to test default resolution under fake HOME
			RequestTimeout: 5 * time.Second,
			CleanTimeout:   5 * time.Second,
			Logf:           t.Logf,
		})
		t.Cleanup(fe.w.Close)

		if _, err := fe.w.Transcribe(context.Background(), testWAV()); err != nil {
			t.Fatalf("Transcribe err = %v", err)
		}
		fe.finish()

		sids := fe.sids()
		cleans := fe.cleans()
		if len(sids) != 1 || len(cleans) != 1 || !cleans[0].FilesExisted {
			t.Fatalf("sids=%v cleans=%+v", sids, cleans)
		}
		assertSessionFilesGone(t, defaultDataDir, sids[0])
		assertSessionFilesExist(t, defaultDataDir, otherSID)
	})

	t.Run("missing_HOME_logs_once", func(t *testing.T) {
		fe := newFake(t, "normal", 5*time.Second)
		t.Setenv("HOME", "")

		var mu sync.Mutex
		var logs []string
		logf := func(format string, args ...any) {
			mu.Lock()
			logs = append(logs, fmt.Sprintf(format, args...))
			mu.Unlock()
		}
		exe, err := os.Executable()
		if err != nil {
			t.Fatal(err)
		}
		fe.w = NewWorker(WorkerConfig{
			AgyPath:        exe,
			WorkDir:        fe.workdir,
			AgyDataDir:     "", // intentionally empty to test UserHomeDir failure with HOME=""
			RequestTimeout: 5 * time.Second,
			CleanTimeout:   5 * time.Second,
			Logf:           logf,
		})
		t.Cleanup(fe.w.Close)

		for i := 0; i < 2; i++ {
			if _, err := fe.w.Transcribe(context.Background(), testWAV()); err != nil {
				t.Fatalf("Transcribe #%d err = %v", i+1, err)
			}
		}
		fe.finish()

		mu.Lock()
		defer mu.Unlock()
		unavailCount := 0
		for _, line := range logs {
			if strings.Contains(line, "agy data dir unavailable") {
				unavailCount++
				if strings.Contains(line, "/") || strings.Contains(line, ".gemini") {
					t.Fatalf("log line leaked path: %q", line)
				}
			}
		}
		if unavailCount != 1 {
			t.Fatalf("unavailable log count = %d, want 1; logs = %v", unavailCount, logs)
		}
		// Because file removal was skipped, files written to fe.datadir by fakeAgy remain untouched.
		for _, sid := range fe.sids() {
			assertSessionFilesExist(t, fe.datadir, sid)
		}
	})
}

func TestVV2RemovalFailureLogsWithoutPathOrSID(t *testing.T) {
	fe := newFake(t, "sid", 5*time.Second)
	const sid = "known-sid-123456"
	t.Setenv("WT_FAKE_SID", sid)

	// Make implicit/<sid>.pb a non-empty directory so os.Remove fails reliably
	// even if tests run with elevated privileges.
	blocker := filepath.Join(fe.datadir, "implicit", sid+".pb", "blocker")
	if err := os.MkdirAll(filepath.Dir(blocker), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(blocker, []byte("keep"), 0o600); err != nil {
		t.Fatal(err)
	}

	var mu sync.Mutex
	var logs []string
	logf := func(format string, args ...any) {
		mu.Lock()
		logs = append(logs, fmt.Sprintf(format, args...))
		mu.Unlock()
	}
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	fe.w = NewWorker(WorkerConfig{
		AgyPath:        exe,
		WorkDir:        fe.workdir,
		AgyDataDir:     fe.datadir,
		RequestTimeout: 5 * time.Second,
		CleanTimeout:   5 * time.Second,
		Logf:           logf,
	})
	t.Cleanup(fe.w.Close)

	if _, err := fe.w.Transcribe(context.Background(), testWAV()); err != nil {
		t.Fatalf("Transcribe err = %v", err)
	}
	fe.finish()

	// brain/<sid> and annotations/<sid>.pbtxt should still have been removed.
	for _, p := range []string{
		filepath.Join(fe.datadir, "brain", sid),
		filepath.Join(fe.datadir, "annotations", sid+".pbtxt"),
	} {
		if _, err := os.Stat(p); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("expected %s to be removed, stat err = %v", p, err)
		}
	}

	mu.Lock()
	defer mu.Unlock()
	foundFail := false
	for _, line := range logs {
		if strings.Contains(line, "session file removal failed") {
			foundFail = true
			if strings.Contains(line, fe.datadir) || strings.Contains(line, sid) || strings.Contains(line, "/") {
				t.Fatalf("removal failure log leaked path or sid: %q", line)
			}
		}
	}
	if !foundFail {
		t.Fatalf("expected session file removal failure log, got %v", logs)
	}
}

// lateAnnotation waits for the post-request cleanup (it holds the lock) and
// then recreates annotations/<sid>.pbtxt, simulating agy's delayed rewrite.
func (fe *fakeEnv) lateAnnotation(sid string) string {
	fe.t.Helper()
	fe.w.sem <- struct{}{}
	defer func() { <-fe.w.sem }()
	p := filepath.Join(fe.datadir, "annotations", sid+".pbtxt")
	if err := os.MkdirAll(filepath.Dir(p), 0o700); err != nil {
		fe.t.Fatal(err)
	}
	if err := os.WriteFile(p, []byte("late-title"), 0o600); err != nil {
		fe.t.Fatal(err)
	}
	return p
}

func TestVV2LateAnnotationRemovedAtNextRequest(t *testing.T) {
	fe := newFake(t, "normal", 5*time.Second)
	const otherSID = "other-session-0005"
	seedSessionFiles(t, fe.datadir, otherSID)

	if _, err := fe.w.Transcribe(context.Background(), testWAV()); err != nil {
		t.Fatal(err)
	}
	sid1 := fe.sids()[0]
	late := fe.lateAnnotation(sid1)
	if _, err := os.Stat(late); err != nil {
		t.Fatal(err)
	}

	if _, err := fe.w.Transcribe(context.Background(), testWAV()); err != nil {
		t.Fatal(err)
	}
	// Request 2 has returned; its own cleanup may still run, but the second
	// pass for sid1 happened before its agy work.
	if _, err := os.Stat(late); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("late annotation of request 1 not removed, stat err = %v", err)
	}
	fe.finish()
	for _, sid := range fe.sids() {
		assertSessionFilesGone(t, fe.datadir, sid)
	}
	assertSessionFilesExist(t, fe.datadir, otherSID)
}

// fakeClock is a settable clock for Worker.now.
type fakeClock struct {
	mu sync.Mutex
	t  time.Time
}

func (c *fakeClock) now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.t
}

func (c *fakeClock) advance(d time.Duration) {
	c.mu.Lock()
	c.t = c.t.Add(d)
	c.mu.Unlock()
}

// cleanedSIDs returns the sids in the second-pass list (waits for the lock).
func (fe *fakeEnv) cleanedSIDs() []string {
	fe.w.sem <- struct{}{}
	defer func() { <-fe.w.sem }()
	var out []string
	for _, c := range fe.w.cleaned {
		out = append(out, c.sid)
	}
	return out
}

func TestVV2LateAnnotationOfPreviousRequestRemovedByThirdRequest(t *testing.T) {
	fe := newFake(t, "normal", 5*time.Second)
	const otherSID = "other-session-0008"
	seedSessionFiles(t, fe.datadir, otherSID)

	transcribe := func() {
		t.Helper()
		if _, err := fe.w.Transcribe(context.Background(), testWAV()); err != nil {
			t.Fatal(err)
		}
	}
	transcribe()
	sid1 := fe.sids()[0]
	transcribe() // its start pass has already run; agy now writes late
	late := fe.lateAnnotation(sid1)
	if _, err := os.Stat(late); err != nil {
		t.Fatal(err)
	}
	transcribe()
	if _, err := os.Stat(late); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("late annotation of request 1 survived request 3, stat err = %v", err)
	}
	fe.finish()
	for _, sid := range fe.sids() {
		assertSessionFilesGone(t, fe.datadir, sid)
	}
	assertSessionFilesExist(t, fe.datadir, otherSID)
}

func TestVV2CleanedEntriesExpireAfter60s(t *testing.T) {
	fe := newFake(t, "normal", 5*time.Second)
	const otherSID = "other-session-0009"
	seedSessionFiles(t, fe.datadir, otherSID)
	clk := &fakeClock{t: time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)}
	fe.w.now = clk.now

	transcribe := func() {
		t.Helper()
		if _, err := fe.w.Transcribe(context.Background(), testWAV()); err != nil {
			t.Fatal(err)
		}
	}
	transcribe() // request 1 cleaned at t0
	sid1 := fe.sids()[0]
	fe.cleanedSIDs() // wait for request 1's cleanup (stamped with t0)
	clk.advance(59 * time.Second)
	transcribe() // pass at t0+59: sid1 kept; request 2 cleaned at t0+59
	sid2 := fe.sids()[1]
	if got := fe.cleanedSIDs(); len(got) != 2 || got[0] != sid1 || got[1] != sid2 {
		t.Fatalf("cleaned = %v, want [%s %s]", got, sid1, sid2)
	}

	fe.cleanedSIDs()             // wait for request 2's cleanup (stamped with t0+59)
	clk.advance(2 * time.Second) // t0+61: sid1 is 61 s old, sid2 is 2 s old
	late1 := fe.lateAnnotation(sid1)
	late2 := fe.lateAnnotation(sid2)
	transcribe()
	sid3 := fe.sids()[2]
	// The pass removes files of every listed sid, then drops the expired one.
	for _, p := range []string{late1, late2} {
		if _, err := os.Stat(p); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("%s not removed by pass, stat err = %v", p, err)
		}
	}
	if got := fe.cleanedSIDs(); len(got) != 2 || got[0] != sid2 || got[1] != sid3 {
		t.Fatalf("cleaned = %v, want [%s %s] (sid1 expired)", got, sid2, sid3)
	}

	// sid1 is no longer tracked: its later rewrite is not removed by the next
	// pass, whereas sid2's still is.
	late1 = fe.lateAnnotation(sid1)
	late2 = fe.lateAnnotation(sid2)
	transcribe()
	if _, err := os.Stat(late1); err != nil {
		t.Fatalf("expired sid1 annotation unexpectedly touched: %v", err)
	}
	if _, err := os.Stat(late2); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("sid2 annotation not removed, stat err = %v", err)
	}
	fe.finish()
	if got := fe.cleanedSIDs(); len(got) != 0 {
		t.Fatalf("cleaned after Close = %v", got)
	}
	assertSessionFilesExist(t, fe.datadir, otherSID)
}

func TestVV2CloseRemovesAllListedSIDs(t *testing.T) {
	fe := newFake(t, "normal", 5*time.Second)
	const otherSID = "other-session-0010"
	seedSessionFiles(t, fe.datadir, otherSID)

	for range 2 {
		if _, err := fe.w.Transcribe(context.Background(), testWAV()); err != nil {
			t.Fatal(err)
		}
	}
	sids := fe.sids()
	if len(sids) != 2 {
		t.Fatalf("sids = %v", sids)
	}
	var lates []string
	for _, sid := range sids {
		lates = append(lates, fe.lateAnnotation(sid))
	}
	fe.w.Close()
	for _, p := range lates {
		if _, err := os.Stat(p); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("%s not removed by Close, stat err = %v", p, err)
		}
	}
	for _, sid := range sids {
		assertSessionFilesGone(t, fe.datadir, sid)
	}
	assertSessionFilesExist(t, fe.datadir, otherSID)
	if len(fe.w.cleaned) != 0 {
		t.Fatalf("cleaned list not cleared: %v", fe.w.cleaned)
	}
}

func TestVV2LateAnnotationRemovedByClose(t *testing.T) {
	fe := newFake(t, "normal", 5*time.Second)
	const otherSID = "other-session-0006"
	seedSessionFiles(t, fe.datadir, otherSID)

	if _, err := fe.w.Transcribe(context.Background(), testWAV()); err != nil {
		t.Fatal(err)
	}
	sid := fe.sids()[0]
	late := fe.lateAnnotation(sid)
	if _, err := os.Stat(late); err != nil {
		t.Fatal(err)
	}
	fe.w.Close()
	assertSessionFilesGone(t, fe.datadir, sid)
	assertSessionFilesExist(t, fe.datadir, otherSID)
	if len(fe.w.cleaned) != 0 {
		t.Fatalf("cleaned list not cleared: %v", fe.w.cleaned)
	}
}

func TestVV2CloseWithNoCleanedSessionsIsNoop(t *testing.T) {
	fe := newFake(t, "normal", 5*time.Second)
	const otherSID = "other-session-0007"
	seedSessionFiles(t, fe.datadir, otherSID)

	fe.w.Close()
	fe.w.Close()
	if len(fe.w.cleaned) != 0 {
		t.Fatalf("cleaned = %v", fe.w.cleaned)
	}
	assertSessionFilesExist(t, fe.datadir, otherSID)
}

func TestVV2CloseBeforeStartBackgroundStartsNothing(t *testing.T) {
	t.Run("after_close", func(t *testing.T) {
		fe := newFake(t, "normal", 5*time.Second)
		fe.w.Close()
		for range 10 {
			fe.w.StartBackground()
		}
		time.Sleep(150 * time.Millisecond)
		fe.w.sem <- struct{}{}
		p := fe.w.proc
		<-fe.w.sem
		if p != nil {
			t.Fatal("proc must remain nil when StartBackground runs after Close")
		}
		if starts := fe.lines("starts.log"); len(starts) != 0 {
			t.Fatalf("starts.log = %v, want empty (no process started)", starts)
		}
	})

	t.Run("while_waiting_for_lock", func(t *testing.T) {
		fe := newFake(t, "normal", 5*time.Second)
		fe.w.sem <- struct{}{}
		fe.w.StartBackground()

		closeDone := make(chan struct{})
		go func() {
			fe.w.Close()
			close(closeDone)
		}()
		select {
		case <-fe.w.ctx.Done():
		case <-time.After(2 * time.Second):
			<-fe.w.sem
			t.Fatal("Close did not cancel internal context before waiting for sem")
		}
		<-fe.w.sem
		select {
		case <-closeDone:
		case <-time.After(2 * time.Second):
			t.Fatal("Close did not return")
		}
		time.Sleep(100 * time.Millisecond)
		fe.w.sem <- struct{}{}
		p := fe.w.proc
		<-fe.w.sem
		if p != nil {
			t.Fatal("proc must remain nil when Close ran before StartBackground acquired sem")
		}
		if starts := fe.lines("starts.log"); len(starts) != 0 {
			t.Fatalf("starts.log = %v, want empty (no process started)", starts)
		}
	})
}

func TestVV2CloseCancelsHungBackgroundStart(t *testing.T) {
	fe := newFake(t, "hang_init", 30*time.Second)
	fe.w.StartBackground()

	deadline := time.Now().Add(5 * time.Second)
	for len(fe.lines("starts.log")) == 0 || fe.count("initialize") == 0 {
		if time.Now().After(deadline) {
			t.Fatal("background start did not reach initialize")
		}
		time.Sleep(10 * time.Millisecond)
	}

	starts := fe.lines("starts.log")
	var st struct{ Pid int }
	if err := json.Unmarshal([]byte(starts[0]), &st); err != nil || st.Pid <= 0 {
		t.Fatalf("bad starts.log entry %q: %v", starts[0], err)
	}

	t0 := time.Now()
	fe.w.Close()
	if d := time.Since(t0); d >= 2*time.Second {
		t.Fatalf("Close took %s, want < 2s when background start hangs on initialize", d)
	}
	if processAlive(st.Pid) {
		t.Fatalf("agy child pid %d still alive after Close", st.Pid)
	}
	fe.w.sem <- struct{}{}
	p := fe.w.proc
	<-fe.w.sem
	if p != nil {
		t.Fatal("proc must be nil after Close")
	}
}
