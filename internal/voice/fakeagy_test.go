package voice

import (
	"bufio"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"time"
)

// The test binary re-executes itself as a fake `agy` when WT_FAKE_AGY=1.
//
//	WT_FAKE_DIR         directory where the fake records what it saw
//	WT_FAKE_DATA_DIR    fake agy data directory where per-session files are created
//	WT_FAKE_MODE        behaviour, see fakeAgy
//	WT_FAKE_ERRMSG      JSON-RPC error message for mode "rpcerror"
//	WT_FAKE_SID         session id returned by mode "sid"
//	WT_FAKE_CLEAN_FAIL  when "1", `conversations clean` exits non-zero
//
// Records: starts.log (one JSON per `acp` start), messages.log (every line
// received on stdin), sids.log (session ids handed out), cleans.log (one JSON
// per `conversations clean` invocation).
func fakeAgy(args []string) int {
	dir := os.Getenv("WT_FAKE_DIR")
	mode := os.Getenv("WT_FAKE_MODE")
	pid := os.Getpid()

	appendLine := func(name string, v any) {
		b, _ := json.Marshal(v)
		f, err := os.OpenFile(filepath.Join(dir, name), os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600)
		if err != nil {
			return
		}
		_, _ = f.Write(append(b, '\n'))
		f.Close()
	}
	readLines := func(name string) []string {
		b, _ := os.ReadFile(filepath.Join(dir, name))
		var out []string
		for _, l := range strings.Split(string(b), "\n") {
			if l != "" {
				out = append(out, l)
			}
		}
		return out
	}

	if len(args) > 0 && args[0] == "conversations" {
		alive := false
		if starts := readLines("starts.log"); len(starts) > 0 {
			var s struct{ Pid int }
			_ = json.Unmarshal([]byte(starts[len(starts)-1]), &s)
			alive = syscall.Kill(s.Pid, 0) == nil
		}
		filesExisted := false
		if dataDir := os.Getenv("WT_FAKE_DATA_DIR"); dataDir != "" && len(args) >= 4 {
			sid := args[len(args)-1]
			_, e1 := os.Stat(filepath.Join(dataDir, "brain", sid, ".user_uploaded", "x.wav"))
			_, e2 := os.Stat(filepath.Join(dataDir, "implicit", sid+".pb"))
			_, e3 := os.Stat(filepath.Join(dataDir, "annotations", sid+".pbtxt"))
			filesExisted = e1 == nil && e2 == nil && e3 == nil
		}
		appendLine("cleans.log", map[string]any{"args": args, "acp_alive": alive, "files_existed": filesExisted})
		if os.Getenv("WT_FAKE_CLEAN_FAIL") == "1" {
			return 1
		}
		return 0
	}

	cwd, _ := os.Getwd()
	agent, _ := os.ReadFile(filepath.Join(cwd, ".agents", "agents", "wt_stt.md"))
	appendLine("starts.log", map[string]any{"pid": pid, "args": args, "cwd": cwd, "agent": string(agent)})
	nStart := len(readLines("starts.log"))

	out := func(v any) {
		b, _ := json.Marshal(v)
		_, _ = os.Stdout.Write(append(b, '\n'))
	}
	reply := func(id json.RawMessage, result any) {
		out(map[string]any{"jsonrpc": "2.0", "id": id, "result": result})
	}
	update := func(sid string, kind string, content map[string]any) {
		out(map[string]any{"jsonrpc": "2.0", "method": "session/update", "params": map[string]any{
			"sessionId": sid,
			"update":    map[string]any{"sessionUpdate": kind, "content": content},
		}})
	}
	chunk := func(sid, text string) {
		update(sid, "agent_message_chunk", map[string]any{"type": "text", "text": text})
	}

	br := bufio.NewReaderSize(os.Stdin, 1<<20)
	read := func() (map[string]json.RawMessage, bool) {
		for {
			line, err := br.ReadBytes('\n')
			if len(line) > 0 {
				f, _ := os.OpenFile(filepath.Join(dir, "messages.log"), os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600)
				_, _ = f.Write(line)
				f.Close()
				var m map[string]json.RawMessage
				if json.Unmarshal(line, &m) == nil {
					return m, true
				}
			}
			if err != nil {
				return nil, false
			}
		}
	}

	sessions, prompts := 0, 0
	for {
		m, ok := read()
		if !ok {
			return 0
		}
		var method string
		_ = json.Unmarshal(m["method"], &method)
		id := m["id"]
		var params struct {
			SessionID string `json:"sessionId"`
		}
		_ = json.Unmarshal(m["params"], &params)

		switch method {
		case "initialize":
			if mode == "hang_init" {
				time.Sleep(time.Hour)
			}
			reply(id, map[string]any{"protocolVersion": 1, "agentCapabilities": map[string]any{}})
		case "session/new":
			if mode == "die_new_once" && nStart == 1 {
				return 3
			}
			sessions++
			sid := fmt.Sprintf("conv-%d-%d", pid, sessions)
			switch mode {
			case "nosid":
				reply(id, map[string]any{})
				continue
			case "sid":
				sid = os.Getenv("WT_FAKE_SID")
			}
			appendLine("sids.log", sid)
			reply(id, map[string]any{"sessionId": sid})
		case "session/set_model":
			if mode == "die_setmodel_once" && nStart == 1 {
				return 3
			}
			reply(id, map[string]any{})
		case "session/prompt":
			prompts++
			sid := params.SessionID
			if dataDir := os.Getenv("WT_FAKE_DATA_DIR"); dataDir != "" && sid != "" {
				writeArtifact := func(rel string, body []byte) {
					p := filepath.Join(dataDir, rel)
					_ = os.MkdirAll(filepath.Dir(p), 0o700)
					_ = os.WriteFile(p, body, 0o600)
				}
				writeArtifact(filepath.Join("brain", sid, ".user_uploaded", "x.wav"), []byte("RIFFfakewav"))
				writeArtifact(filepath.Join("implicit", sid+".pb"), []byte("implicit"))
				writeArtifact(filepath.Join("annotations", sid+".pbtxt"), []byte("annotations"))
			}
			update(sid, "agent_thought_chunk", map[string]any{"type": "text", "text": "SECRET-THOUGHT"})
			switch mode {
			case "hang":
				time.Sleep(time.Hour)
			case "die_after_prompt":
				return 4
			case "rpcerror":
				out(map[string]any{"jsonrpc": "2.0", "id": id, "error": map[string]any{"code": -32000, "message": os.Getenv("WT_FAKE_ERRMSG")}})
				continue
			case "stopmax":
				chunk(sid, "partial")
				reply(id, map[string]any{"stopReason": "max_tokens"})
				continue
			case "empty":
				chunk(sid, " \n ")
			case "multichunk":
				os.Stdout.WriteString("this line is not json\n")
				chunk(sid, "  你好\n")
				update(sid, "usage_update", map[string]any{"type": "text", "text": "SECRET-USAGE"})
				update(sid, "agent_message_chunk", map[string]any{"type": "image", "data": "SECRET-IMAGE"})
				chunk(sid, "世界 \n\n")
				update(sid, "available_commands_update", map[string]any{})
				chunk(sid, " hello")
				chunk(sid, "\nworld  ")
				// A chunk for another session must be ignored.
				chunk("other-session-id", "SECRET-OTHER")
			case "bigline":
				chunk(sid, strings.Repeat("a", 300_000))
				chunk(sid, " end")
			case "client_request":
				out(map[string]any{"jsonrpc": "2.0", "id": "srv-1", "method": "session/request_permission", "params": map[string]any{}})
				for {
					r, ok := read()
					if !ok {
						return 0
					}
					if string(r["id"]) == `"srv-1"` {
						break
					}
				}
				chunk(sid, "after-permission")
			case "slow":
				time.Sleep(150 * time.Millisecond)
				chunk(sid, fmt.Sprintf("text-%d", prompts))
			default: // normal
				chunk(sid, "你好 world")
			}
			reply(id, map[string]any{"stopReason": "end_turn", "usage": map[string]any{}})
		case "session/close":
			reply(id, map[string]any{})
		}
	}
}

func processAlive(pid int) bool { return syscall.Kill(pid, 0) == nil }
