package voice

import (
	"bufio"
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

// Model is the agy model used for transcription.
const Model = "gemini-4-hydrogen-low"

const (
	defaultRequestTimeout = 30 * time.Second
	defaultCleanTimeout   = 10 * time.Second
	promptText            = "逐字轉寫這段語音。"
)

// agentFile is rewritten before every agy start.
const agentFile = `---
name: wt_stt
description: web-terminal voice dictation (no tools)
excludeDefaultComponents: true
inheritCustomizations: false
tools: []
---
把收到的音檔裡面的語音逐字轉成文字。內容是台灣華語夾雜英文技術用語。中文用繁體，英文照原樣。只輸出轉寫結果一行。
`

var sidRE = regexp.MustCompile(`^[A-Za-z0-9_-]{8,128}$`)

// validSID reports whether sid may be passed to `agy conversations clean`.
// Beyond the design's regex it rejects a leading '-', which agy would parse
// as a flag (real ids are UUIDs).
func validSID(sid string) bool { return sidRE.MatchString(sid) && sid[0] != '-' }

var (
	// errPipe: the agy process died or its pipes broke.
	errPipe = errors.New("voice: agy pipe error")
	// errStart: the agy process could not be started at all.
	errStart  = errors.New("voice: agy start error")
	errBadSID = errors.New("voice: missing or invalid session id")
	errStop   = errors.New("voice: unexpected stop reason")
)

// rpcError is a JSON-RPC error response. Its text is deliberately not part of
// Error() so that logs carry only the error class.
type rpcError struct {
	Code    int
	Message string
}

func (e *rpcError) Error() string { return "voice: agy rpc error code " + strconv.Itoa(e.Code) }

// WorkerConfig configures a Worker.
type WorkerConfig struct {
	AgyPath        string        // agy executable (required)
	WorkDir        string        // agy cwd; .agents/agents/wt_stt.md is written below it (required)
	AgyDataDir     string        // agy data directory; empty defaults to ~/.gemini/antigravity-cli
	Model          string        // default Model
	RequestTimeout time.Duration // per-request limit, default 30 s
	CleanTimeout   time.Duration // limit for session/close and clean, default 10 s
	Logf           func(format string, args ...any)
}

// Worker keeps a resident `agy acp` process and serialises transcriptions.
type Worker struct {
	cfg  WorkerConfig
	logf func(string, ...any)

	ctx    context.Context
	cancel context.CancelFunc

	dataDirOnce sync.Once
	dataDir     string // resolved agy data dir, or "" if unavailable

	sem    chan struct{} // serialisation lock (cap 1); held while cleaning up
	proc   *proc         // guarded by sem
	closed bool          // guarded by sem

	// cleaned lists sids whose files were removed by cleanup; agy may rewrite
	// some of them (e.g. annotations/<sid>.pbtxt) shortly afterwards, so they
	// are removed once more at every request start (until cleanedKeep has
	// elapsed since the cleanup) and at Close. Guarded by sem.
	cleaned []cleanedSID

	now func() time.Time // clock; tests may replace it before use
}

// cleanedSID is a sid whose files were removed at time at.
type cleanedSID struct {
	sid string
	at  time.Time
}

// cleanedKeep is how long a cleaned sid stays in the second-pass list.
const cleanedKeep = 60 * time.Second

// NewWorker returns a Worker. It has no side effects until started.
func NewWorker(cfg WorkerConfig) *Worker {
	if cfg.Model == "" {
		cfg.Model = Model
	}
	if cfg.RequestTimeout <= 0 {
		cfg.RequestTimeout = defaultRequestTimeout
	}
	if cfg.CleanTimeout <= 0 {
		cfg.CleanTimeout = defaultCleanTimeout
	}
	logf := cfg.Logf
	if logf == nil {
		logf = log.Printf
	}
	ctx, cancel := context.WithCancel(context.Background())
	return &Worker{cfg: cfg, logf: logf, ctx: ctx, cancel: cancel, sem: make(chan struct{}, 1), now: time.Now}
}

// StartBackground runs the start procedure once in the background; failures
// are only logged (the next request retries lazily).
func (w *Worker) StartBackground() {
	go func() {
		ctx, cancel := context.WithTimeout(w.ctx, w.cfg.RequestTimeout)
		defer cancel()
		if err := w.acquire(ctx); err != nil {
			return
		}
		defer w.release()
		if w.closed {
			return
		}
		t0 := time.Now()
		if _, err := w.ensure(ctx); err != nil {
			if w.ctx.Err() != nil {
				return
			}
			w.logf("voice: background start failed (%s) after %s", errClass(w.classify(ctx, err)), time.Since(t0).Round(time.Millisecond))
			return
		}
		w.logf("voice: agy ready in %s", time.Since(t0).Round(time.Millisecond))
	}()
}

// Close cancels any background start, takes the serialisation lock, then kills
// the agy process. The Worker refuses further requests.
func (w *Worker) Close() {
	w.cancel()
	w.sem <- struct{}{}
	defer w.release()
	w.closed = true
	w.killProc()
	w.removeAllCleaned() // after the child exited: nothing can rewrite files anymore
}

// removeCleaned is the second removal pass at request start: files of every
// listed sid are removed again, then entries cleaned cleanedKeep or longer ago
// are dropped. Caller holds sem.
func (w *Worker) removeCleaned() {
	now := w.now()
	keep := w.cleaned[:0]
	for _, c := range w.cleaned {
		w.removeSessionFiles(c.sid)
		if now.Sub(c.at) < cleanedKeep {
			keep = append(keep, c)
		}
	}
	w.cleaned = keep
}

// removeAllCleaned is the final pass at Close (child already exited): it
// removes the files of every listed sid and clears the list. Caller holds sem.
func (w *Worker) removeAllCleaned() {
	for _, c := range w.cleaned {
		w.removeSessionFiles(c.sid)
	}
	w.cleaned = nil
}

func (w *Worker) acquire(ctx context.Context) error {
	select {
	case w.sem <- struct{}{}:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

func (w *Worker) release() { <-w.sem }

// Transcribe sends the WAV to agy and returns the transcript. The request
// time limit starts when Transcribe is called. The serialisation lock is held
// after returning until session/close and the record deletion finished.
func (w *Worker) Transcribe(ctx context.Context, wav []byte) (string, error) {
	t0 := time.Now()
	ctx, cancel := context.WithTimeout(ctx, w.cfg.RequestTimeout)
	defer cancel()

	if err := w.acquire(ctx); err != nil {
		err = w.classify(ctx, err)
		w.logf("voice: transcribe failed (%s) after %s", errClass(err), time.Since(t0).Round(time.Millisecond))
		return "", err
	}
	if w.closed {
		w.release()
		return "", fmt.Errorf("%w: worker closed", ErrFailed)
	}
	w.removeCleaned() // before any agy interaction

	text, sids, err := w.run(ctx, wav)
	if err == nil {
		text = strings.Join(strings.Fields(text), " ")
		if text == "" {
			err = fmt.Errorf("%w: empty transcript", ErrNoSpeech)
		}
	} else {
		err = w.classify(ctx, err)
	}
	ok := err == nil || errors.Is(err, ErrNoSpeech)
	w.logf("voice: transcribe done class=%s in %s", errClass(err), time.Since(t0).Round(time.Millisecond))

	if len(sids) == 0 {
		w.release()
	} else {
		// Respond first; the lock is released when the cleanup finished.
		go func() {
			defer w.release()
			w.cleanup(sids, ok)
		}()
	}
	return text, err
}

// run performs the request flow (with the single pre-prompt pipe retry).
// Any failure leaves the process killed and reaped. sids lists every
// session id obtained (to be cleaned).
func (w *Worker) run(ctx context.Context, wav []byte) (string, []string, error) {
	var sids []string
	for attempt := 0; ; attempt++ {
		text, sid, promptSent, err := w.attempt(ctx, wav)
		if validSID(sid) {
			sids = append(sids, sid)
		}
		if err == nil {
			return text, sids, nil
		}
		w.killProc()
		if attempt == 0 && !promptSent && errors.Is(err, errPipe) && ctx.Err() == nil {
			continue
		}
		return "", sids, err
	}
}

func (w *Worker) attempt(ctx context.Context, wav []byte) (text, sid string, promptSent bool, err error) {
	p, err := w.ensure(ctx)
	if err != nil {
		return "", "", false, err
	}

	res, err := p.call(ctx, "session/new", map[string]any{"cwd": w.cfg.WorkDir, "mcpServers": []any{}})
	if err != nil {
		return "", "", false, err
	}
	var nr struct {
		SessionID string `json:"sessionId"`
	}
	_ = json.Unmarshal(res, &nr)
	sid = nr.SessionID
	if !validSID(sid) {
		return "", "", false, errBadSID
	}

	if _, err = p.call(ctx, "session/set_model", map[string]any{"sessionId": sid, "modelId": w.cfg.Model}); err != nil {
		return "", sid, false, err
	}

	p.startCollect(sid)
	promptSent = true
	res, err = p.call(ctx, "session/prompt", map[string]any{
		"sessionId": sid,
		"prompt": []any{
			map[string]any{"type": "audio", "mimeType": "audio/wav", "data": base64.StdEncoding.EncodeToString(wav)},
			map[string]any{"type": "text", "text": promptText},
		},
	})
	if err != nil {
		return "", sid, promptSent, err
	}
	var pr struct {
		StopReason string `json:"stopReason"`
	}
	_ = json.Unmarshal(res, &pr)
	if pr.StopReason != "end_turn" {
		return "", sid, promptSent, errStop
	}
	return p.collected(), sid, promptSent, nil
}

// cleanup runs after the response was produced, still under the lock, with
// its own deadline. ok means the process is healthy and the session can be
// closed; any problem kills the process.
func (w *Worker) cleanup(sids []string, ok bool) {
	ctx, cancel := context.WithTimeout(context.Background(), w.cfg.CleanTimeout)
	defer cancel()
	if ok && w.proc != nil {
		last := sids[len(sids)-1]
		if _, err := w.proc.call(ctx, "session/close", map[string]any{"sessionId": last}); err != nil {
			w.logf("voice: session/close failed (%s)", errClass(w.classify(ctx, err)))
			w.killProc()
		}
	}
	for _, sid := range sids {
		w.clean(ctx, sid)
		if validSID(sid) {
			w.cleaned = append(w.cleaned, cleanedSID{sid: sid, at: w.now()})
		}
	}
}

func (w *Worker) agyDataDir() string {
	w.dataDirOnce.Do(func() {
		if w.cfg.AgyDataDir != "" {
			w.dataDir = filepath.Clean(w.cfg.AgyDataDir)
			return
		}
		home, err := os.UserHomeDir()
		if err != nil || home == "" {
			w.logf("voice: agy data dir unavailable; skipping session file removal")
			return
		}
		w.dataDir = filepath.Join(home, ".gemini", "antigravity-cli")
	})
	return w.dataDir
}

// clean deletes the conversation record and leftover per-session files for sid
// (format already validated).
func (w *Worker) clean(ctx context.Context, sid string) {
	if !validSID(sid) {
		return
	}
	cmd := exec.CommandContext(ctx, w.cfg.AgyPath, "conversations", "clean", "--yes", sid)
	cmd.Dir = w.cfg.WorkDir
	if err := cmd.Run(); err != nil {
		w.logf("voice: conversations clean failed")
	}
	w.removeSessionFiles(sid)
}

// removeSessionFiles deletes the three per-session artifacts agy leaves behind
// after `conversations clean`: brain/<sid>/, implicit/<sid>.pb, and
// annotations/<sid>.pbtxt.
func (w *Worker) removeSessionFiles(sid string) {
	if !validSID(sid) {
		return
	}
	dataDir := w.agyDataDir()
	if dataDir == "" {
		return
	}
	targets := []struct {
		parent string
		name   string
		all    bool
	}{
		{filepath.Join(dataDir, "brain"), sid, true},
		{filepath.Join(dataDir, "implicit"), sid + ".pb", false},
		{filepath.Join(dataDir, "annotations"), sid + ".pbtxt", false},
	}
	for _, t := range targets {
		p := filepath.Join(t.parent, t.name)
		if filepath.Dir(p) != t.parent {
			w.logf("voice: cleanup skipped invalid target path")
			continue
		}
		var err error
		if t.all {
			err = os.RemoveAll(p)
		} else {
			err = os.Remove(p)
			if errors.Is(err, os.ErrNotExist) {
				err = nil
			}
		}
		if err != nil {
			w.logf("voice: session file removal failed (%s)", removeErrClass(err))
		}
	}
}

func removeErrClass(err error) string {
	switch {
	case errors.Is(err, os.ErrPermission):
		return "permission"
	case errors.Is(err, os.ErrInvalid):
		return "invalid"
	default:
		return "failed"
	}
}

// ensure returns the running process, starting one if needed (lock held).
func (w *Worker) ensure(ctx context.Context) (*proc, error) {
	if w.proc != nil {
		select {
		case <-w.proc.done: // died between requests
			w.killProc()
		default:
			return w.proc, nil
		}
	}
	p, err := w.start(ctx)
	if err != nil {
		return nil, err
	}
	w.proc = p
	return p, nil
}

func (w *Worker) killProc() {
	if w.proc != nil {
		w.proc.kill()
		w.proc = nil
	}
}

func (w *Worker) start(ctx context.Context) (*proc, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	dir := filepath.Join(w.cfg.WorkDir, ".agents", "agents")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, fmt.Errorf("%w: %v", errStart, err)
	}
	if err := os.WriteFile(filepath.Join(dir, "wt_stt.md"), []byte(agentFile), 0o600); err != nil {
		return nil, fmt.Errorf("%w: %v", errStart, err)
	}

	cmd := exec.Command(w.cfg.AgyPath, "acp", "--agent", "wt_stt",
		"--include-default-customizations=false", "--sandbox")
	cmd.Dir = w.cfg.WorkDir
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return nil, fmt.Errorf("%w: %v", errStart, err)
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return nil, fmt.Errorf("%w: %v", errStart, err)
	}
	if err := cmd.Start(); err != nil {
		return nil, fmt.Errorf("%w: %v", errStart, err)
	}
	p := &proc{
		cmd:     cmd,
		stdin:   stdin,
		pending: make(map[string]chan *rpcMessage),
		done:    make(chan struct{}),
	}
	go p.readLoop(stdout)

	if _, err := p.call(ctx, "initialize", map[string]any{
		"protocolVersion":    1,
		"clientCapabilities": map[string]any{},
	}); err != nil {
		p.kill()
		return nil, err
	}
	return p, nil
}

// errClass names the class of a transcribe error for logs.
func errClass(err error) string {
	switch {
	case err == nil:
		return "ok"
	case errors.Is(err, ErrNoSpeech):
		return "no_speech"
	case errors.Is(err, ErrQuota):
		return "quota"
	case errors.Is(err, ErrTimeout):
		return "timeout"
	case errors.Is(err, ErrBadAudio):
		return "bad_audio"
	default:
		return "failed"
	}
}

// classify maps an internal error to one of the exported error classes.
func (w *Worker) classify(ctx context.Context, err error) error {
	if errors.Is(err, ErrQuota) || errors.Is(err, ErrTimeout) || errors.Is(err, ErrFailed) || errors.Is(err, ErrNoSpeech) {
		return err
	}
	if errors.Is(err, context.DeadlineExceeded) {
		return fmt.Errorf("%w: %v", ErrTimeout, err)
	}
	var re *rpcError
	if errors.As(err, &re) {
		low := strings.ToLower(re.Message)
		for _, k := range []string{"quota", "429", "resource_exhausted"} {
			if strings.Contains(low, k) {
				return fmt.Errorf("%w: %v", ErrQuota, err)
			}
		}
	}
	return fmt.Errorf("%w: %v", ErrFailed, err)
}

// ---- process and JSON-RPC plumbing ----

type rpcMessage struct {
	ID     json.RawMessage `json:"id,omitempty"`
	Method string          `json:"method,omitempty"`
	Params json.RawMessage `json:"params,omitempty"`
	Result json.RawMessage `json:"result,omitempty"`
	Error  *struct {
		Code    int             `json:"code"`
		Message string          `json:"message"`
		Data    json.RawMessage `json:"data"`
	} `json:"error,omitempty"`
}

type proc struct {
	cmd *exec.Cmd

	wmu   sync.Mutex // serialises writes to stdin
	stdin io.WriteCloser

	mu         sync.Mutex // guards the fields below
	nextID     int64
	pending    map[string]chan *rpcMessage
	collectSid string
	text       strings.Builder

	done     chan struct{} // closed when the stdout reader ends
	killOnce sync.Once
}

func (p *proc) write(b []byte) error {
	p.wmu.Lock()
	defer p.wmu.Unlock()
	_, err := p.stdin.Write(append(b, '\n'))
	return err
}

// kill terminates the process group, reaps it, and waits for the reader.
func (p *proc) kill() {
	p.killOnce.Do(func() {
		if pid := p.cmd.Process.Pid; pid > 0 {
			if syscall.Kill(-pid, syscall.SIGKILL) != nil {
				_ = p.cmd.Process.Kill()
			}
		}
		_ = p.stdin.Close()
		_ = p.cmd.Wait()
		<-p.done
	})
}

func (p *proc) startCollect(sid string) {
	p.mu.Lock()
	p.collectSid = sid
	p.text.Reset()
	p.mu.Unlock()
}

func (p *proc) collected() string {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.text.String()
}

// call sends a request and waits for its response, process death, or ctx.
func (p *proc) call(ctx context.Context, method string, params any) (json.RawMessage, error) {
	p.mu.Lock()
	p.nextID++
	num := p.nextID
	id := strconv.FormatInt(num, 10)
	ch := make(chan *rpcMessage, 1)
	p.pending[id] = ch
	p.mu.Unlock()
	defer func() {
		p.mu.Lock()
		delete(p.pending, id)
		p.mu.Unlock()
	}()

	b, err := json.Marshal(map[string]any{"jsonrpc": "2.0", "id": num, "method": method, "params": params})
	if err != nil {
		return nil, err
	}
	// Write in a goroutine so a full pipe cannot outlive ctx; kill() unblocks it.
	werr := make(chan error, 1)
	go func() { werr <- p.write(b) }()

	for {
		select {
		case m := <-ch:
			return rpcResult(m)
		case err := <-werr:
			if err != nil {
				return nil, fmt.Errorf("%w: write: %v", errPipe, err)
			}
			werr = nil
		case <-p.done:
			select {
			case m := <-ch: // response raced with EOF
				return rpcResult(m)
			default:
			}
			return nil, fmt.Errorf("%w: process exited", errPipe)
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
}

func rpcResult(m *rpcMessage) (json.RawMessage, error) {
	if m.Error != nil {
		msg := m.Error.Message
		if len(m.Error.Data) > 0 {
			msg += " " + string(m.Error.Data)
		}
		return nil, &rpcError{Code: m.Error.Code, Message: msg}
	}
	return m.Result, nil
}

// readLoop reads newline-delimited JSON from stdout without a line limit.
func (p *proc) readLoop(r io.Reader) {
	defer close(p.done)
	br := bufio.NewReaderSize(r, 64<<10)
	for {
		line, err := br.ReadBytes('\n')
		if len(line) > 0 {
			p.handleLine(bytes.TrimSpace(line))
		}
		if err != nil {
			return
		}
	}
}

func isAbsent(raw json.RawMessage) bool {
	return len(raw) == 0 || string(raw) == "null"
}

func (p *proc) handleLine(line []byte) {
	if len(line) == 0 || line[0] != '{' {
		return
	}
	var m rpcMessage
	if json.Unmarshal(line, &m) != nil {
		return
	}
	hasID := !isAbsent(m.ID)
	switch {
	case m.Method != "" && hasID:
		// agy -> client request: we implement nothing.
		reply, _ := json.Marshal(map[string]any{
			"jsonrpc": "2.0",
			"id":      m.ID,
			"error":   map[string]any{"code": -32601, "message": "method not found"},
		})
		go func() { _ = p.write(reply) }()
	case m.Method != "":
		if m.Method == "session/update" {
			p.handleUpdate(m.Params)
		}
	case hasID:
		key := strings.TrimSpace(string(m.ID))
		p.mu.Lock()
		ch := p.pending[key]
		p.mu.Unlock()
		if ch != nil {
			select {
			case ch <- &m:
			default:
			}
		}
	}
}

func (p *proc) handleUpdate(params json.RawMessage) {
	var u struct {
		SessionID string `json:"sessionId"`
		Update    struct {
			Kind    string `json:"sessionUpdate"`
			Content struct {
				Type string `json:"type"`
				Text string `json:"text"`
			} `json:"content"`
		} `json:"update"`
	}
	if json.Unmarshal(params, &u) != nil {
		return
	}
	if u.Update.Kind != "agent_message_chunk" || u.Update.Content.Type != "text" {
		return
	}
	p.mu.Lock()
	if p.collectSid != "" && p.collectSid == u.SessionID {
		p.text.WriteString(u.Update.Content.Text)
	}
	p.mu.Unlock()
}
