#!/usr/bin/env node
// Fake `agy` for the voice e2e (VV5). NEVER talks to the network or the real agy.
//   agy acp [...]                       newline-delimited JSON-RPC 2.0 (ACP subset)
//   agy conversations clean --yes <id>  appends <id> to $WT_FAKE_AGY_CLEAN_LOG, exits 0
// Other env: WT_FAKE_AGY_EVENTS (JSONL of what the fake saw), WT_FAKE_AGY_DELAY_MS
// (prompt latency so the UI's 辨識中 state is observable; default 500).
import { appendFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import readline from 'node:readline';

const TRANSCRIPT = 'git status';
const args = process.argv.slice(2);

const append = (file, line) => { if (file) appendFileSync(file, line + '\n'); };
const event = (obj) => append(process.env.WT_FAKE_AGY_EVENTS, JSON.stringify(obj));

if (args[0] === 'conversations') {
  // exactly: conversations clean --yes <id>
  if (args.length === 4 && args[1] === 'clean' && args[2] === '--yes') {
    append(process.env.WT_FAKE_AGY_CLEAN_LOG, args[3]);
    process.exit(0);
  }
  process.exit(2);
}

if (args[0] !== 'acp') process.exit(2);

event({ ev: 'start', args: args.slice(1) });
const delay = Number(process.env.WT_FAKE_AGY_DELAY_MS ?? 500);
const send = (o) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...o }) + '\n');
const sessions = new Set();

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  let m;
  try { m = JSON.parse(line); } catch { return; }
  if (m.method === undefined || m.id === undefined) return;
  const p = m.params || {};
  switch (m.method) {
    case 'initialize':
      send({ id: m.id, result: { protocolVersion: 1, agentCapabilities: {} } });
      break;
    case 'session/new': {
      const sid = randomUUID();
      sessions.add(sid);
      event({ ev: 'session/new', sid });
      send({ id: m.id, result: { sessionId: sid } });
      break;
    }
    case 'session/set_model':
      event({ ev: 'set_model', sid: p.sessionId, modelId: p.modelId });
      send({ id: m.id, result: {} });
      break;
    case 'session/prompt': {
      const audio = (p.prompt || []).find((b) => b && b.type === 'audio');
      const buf = audio ? Buffer.from(String(audio.data || ''), 'base64') : Buffer.alloc(0);
      const riff = buf.subarray(0, 4).toString('latin1') === 'RIFF' && buf.subarray(8, 12).toString('latin1') === 'WAVE';
      event({ ev: 'prompt', sid: p.sessionId, mime: audio && audio.mimeType, audioBytes: buf.length, riff });
      setTimeout(() => {
        // thought chunks / other kinds must be ignored by the server
        send({ method: 'session/update', params: { sessionId: p.sessionId, update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'IGNORED-THOUGHT' } } } });
        const half = Math.ceil(TRANSCRIPT.length / 2);
        for (const part of [TRANSCRIPT.slice(0, half), TRANSCRIPT.slice(half)]) {
          send({ method: 'session/update', params: { sessionId: p.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: part } } } });
        }
        send({ id: m.id, result: { stopReason: 'end_turn' } });
      }, delay);
      break;
    }
    case 'session/close':
      event({ ev: 'close', sid: p.sessionId });
      send({ id: m.id, result: {} });
      break;
    default:
      send({ id: m.id, error: { code: -32601, message: 'method not found' } });
  }
});
rl.on('close', () => process.exit(0));
