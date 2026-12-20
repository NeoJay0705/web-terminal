import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ApiError, VOICE_TIMEOUT_MS, postAudio } from '../static/api.mjs';
import {
  CAP_WARN_MS,
  FRAME_MS,
  MAX_FAILED_SEGMENTS,
  MAX_OVERTIME_MS,
  MAX_RECORD_MS,
  NO_SPEECH_HIDE_MS,
  SEG_MAX_MS,
  SEG_MIN_MS,
  SEG_PAUSE_MS,
  SEG_QUIET_WINDOW_MS,
  SEG_SHORT_PAUSE_MS,
  SEG_SOFT_MS,
  SENS_STORAGE_KEY,
  SILENCE_STOP_MS,
  Segmenter,
  SilenceTracker,
  VoiceController,
  appendText,
  createBrowserRecorder,
  downsampleTo16k,
  encodeWav,
  formatDuration,
  loadSensitivity,
  nextSens,
  rmsDb,
  saveSensitivity,
  voiceTranscribeUrl,
} from '../static/voice.mjs';

// ---- downsampleTo16k -------------------------------------------------------

test('downsampleTo16k: 48000 -> 16000 length, multi-chunk averaging, known signal', () => {
  const durationSec = 1.5;
  const inRate = 48000;
  const total = inRate * durationSec; // 72000 samples
  // Split into uneven chunks of a 400 Hz sine wave (amplitude 0.5).
  const full = new Float32Array(total);
  for (let i = 0; i < total; i++) {
    full[i] = 0.5 * Math.sin((2 * Math.PI * 400 * i) / inRate);
  }
  const chunks = [
    full.subarray(0, 10000),
    new Float32Array(0), // empty chunk must be ignored
    full.subarray(10000, 41234),
    full.subarray(41234),
  ];

  const out = downsampleTo16k(chunks, inRate);
  assert.equal(out.length, 16000 * durationSec);

  // Spot check exact 3-sample interval average at several indices.
  for (const i of [0, 7, 123, 5000, 23999]) {
    const avg = (full[i * 3] + full[i * 3 + 1] + full[i * 3 + 2]) / 3;
    const expected = avg < 0 ? Math.round(avg * 32768) : Math.round(avg * 32767);
    assert.equal(out[i], expected, `mismatch at output index ${i}`);
  }
});

test('downsampleTo16k: 44100 -> 16000 output length and constant/ramp values', () => {
  const inRate = 44100;
  const durationSec = 2;
  const n = inRate * durationSec; // 88200
  const buf = new Float32Array(n);
  buf.fill(0.25);

  const out = downsampleTo16k([buf.subarray(0, 30000), buf.subarray(30000)], inRate);
  assert.equal(out.length, 16000 * durationSec);
  const expected = Math.round(0.25 * 32767);
  for (const i of [0, 1, 100, 15999, 31999]) {
    assert.equal(out[i], expected);
  }

  // Non-integer duration: 0.5 s at 44100 -> 8000 samples.
  const half = new Float32Array(22050);
  for (let i = 0; i < half.length; i++) half[i] = -0.5 + (i / half.length);
  const outHalf = downsampleTo16k([half], inRate);
  assert.ok(Math.abs(outHalf.length - 8000) <= 1, `got ${outHalf.length}`);
  assert.ok(outHalf[0] < -16000 && outHalf[0] > -16500);
  assert.ok(outHalf[outHalf.length - 1] > 16000 && outHalf[outHalf.length - 1] < 16500);
});

test('downsampleTo16k: clamps values beyond ±1 and handles empty input', () => {
  const c = new Float32Array([1.5, 2.0, 1.0, -1.5, -2.0, -1.0, 0.0, 0.0, 0.0, NaN, 0, 0]);
  const out = downsampleTo16k([c], 48000);
  assert.equal(out.length, 4);
  assert.equal(out[0], 32767);
  assert.equal(out[1], -32768);
  assert.equal(out[2], 0);
  assert.equal(out[3], 0);

  assert.equal(downsampleTo16k([], 48000).length, 0);
  assert.equal(downsampleTo16k([c], 0).length, 0);
});

// ---- encodeWav -------------------------------------------------------------

test('encodeWav: writes valid 16 kHz mono 16-bit PCM RIFF/WAVE', () => {
  const pcm = new Int16Array([0, 32767, -32768, 1234, -5678]);
  const buf = encodeWav(pcm);
  assert.equal(buf.byteLength, 44 + pcm.length * 2);
  const v = new DataView(buf);
  const ascii = (o, len) => String.fromCharCode(...new Uint8Array(buf, o, len));

  assert.equal(ascii(0, 4), 'RIFF');
  assert.equal(v.getUint32(4, true), 36 + pcm.length * 2);
  assert.equal(ascii(8, 4), 'WAVE');
  assert.equal(ascii(12, 4), 'fmt ');
  assert.equal(v.getUint32(16, true), 16);
  assert.equal(v.getUint16(20, true), 1); // PCM
  assert.equal(v.getUint16(22, true), 1); // mono
  assert.equal(v.getUint32(24, true), 16000);
  assert.equal(v.getUint32(28, true), 32000);
  assert.equal(v.getUint16(32, true), 2);
  assert.equal(v.getUint16(34, true), 16);
  assert.equal(ascii(36, 4), 'data');
  assert.equal(v.getUint32(40, true), pcm.length * 2);

  for (let i = 0; i < pcm.length; i++) {
    assert.equal(v.getInt16(44 + i * 2, true), pcm[i]);
  }
});

// ---- rmsDb ------------------------------------------------

test('rmsDb computes expected dBFS values', () => {
  assert.equal(rmsDb(new Float32Array(128)), -120);
  assert.ok(Math.abs(rmsDb(new Float32Array([1, -1, 1, -1])) - 0) < 1e-6);
  assert.ok(Math.abs(rmsDb(new Float32Array([0.01, -0.01])) - -40) < 1e-6);
  assert.ok(Math.abs(rmsDb(new Float32Array([0.005, -0.005])) - -46.0206) < 1e-3);
});

// ---- adaptive SilenceTracker (VV4c) ----------------------------------------

const RATE = 48000;
const FRAME = RATE / 50; // 20 ms = 960 samples

// One 20 ms frame of constant-amplitude samples at the given dBFS.
function frameAt(db) {
  return new Float32Array(FRAME).fill(10 ** (db / 20));
}

// Drives a tracker with a fake clock: feeds one 20 ms frame per 20 ms of fake time.
function makeSim(opts = {}) {
  let now = 0;
  const tr = new SilenceTracker({ now: () => now, sampleRate: RATE, ...opts });
  return {
    tr,
    get now() { return now; },
    // frames: function (frameIndex) -> dBFS; runs for ms of fake time
    run(ms, dbFn) {
      const n = Math.round(ms / 20);
      for (let i = 0; i < n; i++) {
        now += 20;
        tr.feed(frameAt(dbFn(i)), RATE);
      }
    },
    setNow(t) { now = t; },
  };
}

// Old fixed -42 dBFS logic, for the regression comparison.
function oldFixedStops(noiseDb, ms) {
  return noiseDb < -42 && ms >= SILENCE_STOP_MS;
}

test('SilenceTracker: steady -38 dBFS noise at normal stops with silence at 30 s (field bug)', () => {
  const sim = makeSim();
  // Frame boundaries are at 20 ms; feed noise for 29.98 s.
  sim.run(29980, () => -38);
  assert.equal(sim.tr.shouldStop(), null);
  assert.equal(sim.tr.remainingSilenceSec(), 1);
  sim.run(20, () => -38);
  assert.equal(sim.now, 30000);
  assert.equal(sim.tr.shouldStop(), 'silence');
  assert.equal(sim.tr.remainingSilenceSec(), 0);
  // The old fixed -42 rule treats -38 as voice, so it would never stop on this noise.
  assert.ok(rmsDb(frameAt(-38)) >= -42);
  assert.equal(oldFixedStops(-38, 30000), false);
});

test('SilenceTracker: start counts as voice; no stop before 30 s of quiet', () => {
  const sim = makeSim();
  assert.equal(sim.tr.remainingSilenceSec(), 30);
  sim.run(29980, () => -80);
  assert.equal(sim.tr.shouldStop(), null);
  assert.equal(sim.tr.remainingSilenceSec(), 1);
  sim.run(20, () => -80);
  assert.equal(sim.tr.shouldStop(), 'silence');
});

test('SilenceTracker: voice resets countdown; remainingSilenceSec values', () => {
  const sim = makeSim();
  sim.run(10000, () => -60);
  assert.equal(sim.tr.remainingSilenceSec(), 20);
  assert.equal(sim.tr.remainingSilenceSec(sim.now + 500), 20); // ceil(19.5)
  assert.equal(sim.tr.remainingSilenceSec(sim.now + 1000), 19);
  // 2 consecutive loud frames (-20 dBFS) -> voice
  sim.run(40, () => -20);
  assert.equal(sim.tr.lastVoiceAt, sim.now);
  assert.equal(sim.tr.remainingSilenceSec(), 30);
  sim.run(5000, () => -60);
  assert.equal(sim.tr.remainingSilenceSec(), 25);
  assert.equal(sim.tr.remainingSilenceSec(sim.now + 100000), 0);
  assert.equal(sim.tr.shouldStop(sim.now + 24999), null);
  assert.equal(sim.tr.shouldStop(sim.now + 25000), 'silence');
});

test('SilenceTracker: a single loud frame is not voice (needs 2 consecutive)', () => {
  const sim = makeSim();
  sim.run(5000, () => -60);
  const before = sim.tr.lastVoiceAt;
  // alternate loud / quiet: never 2 in a row
  sim.run(2000, (i) => (i % 2 === 0 ? -20 : -60));
  assert.equal(sim.tr.lastVoiceAt, before);
  sim.run(40, () => -20);
  assert.equal(sim.tr.lastVoiceAt, sim.now);
});

test('SilenceTracker: partial frames carry over across chunks', () => {
  const sim = makeSim();
  sim.run(5000, () => -60);
  const before = sim.tr.lastVoiceAt;
  // Two loud frames delivered as 7 chunks of 480 samples (3360 < 2*960=1920? use 4 chunks)
  const loud = new Float32Array(480).fill(10 ** (-20 / 20));
  sim.setNow(sim.now + 100);
  for (let i = 0; i < 3; i++) sim.tr.feed(loud, RATE); // 1440 samples: 1 frame + partial
  assert.equal(sim.tr.lastVoiceAt, before);
  sim.tr.feed(loud, RATE); // 1920 samples = 2 frames
  assert.equal(sim.tr.lastVoiceAt, sim.now);
});

test('SilenceTracker: background window is the last 10 s only', () => {
  const sim = makeSim();
  sim.run(10000, () => -30); // loud background -> floorCap -35 => thresh -25
  assert.ok(Math.abs(sim.tr.thresholdDb() - -25) < 1e-6);
  sim.run(10000, () => -70); // loud period leaves the window
  assert.ok(Math.abs(sim.tr.thresholdDb() - -42) < 1e-6); // clamped to minThresh
});

test('SilenceTracker: sensitivity levels on synthetic frames', () => {
  // -46 dBFS bursts over -60 background: high = voice, normal = not.
  function burstsAt(sens, burstDb) {
    const sim = makeSim({ sensitivity: sens });
    // 2 s background, then 100 ms bursts every 500 ms
    sim.run(2000, () => -60);
    const base = sim.tr.lastVoiceAt;
    for (let k = 0; k < 10; k++) {
      sim.run(100, () => burstDb);
      sim.run(400, () => -60);
    }
    return sim.tr.lastVoiceAt !== base;
  }
  assert.equal(burstsAt('high', -46), true);
  assert.equal(burstsAt('normal', -46), false);
  // -36 dBFS intermittent loud (e.g. TV) over -60: low = not voice, normal = voice.
  assert.equal(burstsAt('low', -36), false);
  assert.equal(burstsAt('normal', -36), true);
  // Near speech (-18 dBFS) is voice at every level.
  for (const sens of ['high', 'normal', 'low']) {
    assert.equal(burstsAt(sens, -18), true, sens);
  }
});

test('SilenceTracker: setSensitivity changes the threshold immediately, countdown not reset', () => {
  const sim = makeSim({ sensitivity: 'normal' });
  sim.run(3000, () => -60);
  assert.ok(Math.abs(sim.tr.thresholdDb() - -42) < 1e-6);
  const lv = sim.tr.lastVoiceAt;
  const remaining = sim.tr.remainingSilenceSec();
  sim.tr.setSensitivity('high');
  assert.equal(sim.tr.sensitivity, 'high');
  assert.ok(Math.abs(sim.tr.thresholdDb() - -50) < 1e-6);
  sim.tr.setSensitivity('low');
  assert.ok(Math.abs(sim.tr.thresholdDb() - -32) < 1e-6);
  assert.equal(sim.tr.lastVoiceAt, lv);
  assert.equal(sim.tr.remainingSilenceSec(), remaining);
  // Effect on classification right away: -46 dBFS frames are voice at high, not at low.
  sim.tr.setSensitivity('high');
  sim.run(40, () => -46);
  assert.equal(sim.tr.lastVoiceAt, sim.now);
  const t = sim.now;
  sim.tr.setSensitivity('low');
  sim.run(1000, () => -46);
  assert.equal(sim.tr.lastVoiceAt, t);
});

test('SilenceTracker: 30 min waits for 500 ms pause; 32 min hard cap wins with continuous voice', () => {
  let now = 0;
  const rate = 1000;
  const frameLen = rate / 50; // 20 ms = 20 samples
  const loud = new Float32Array(frameLen).fill(10 ** (-20 / 20));
  const quiet = new Float32Array(frameLen).fill(10 ** (-80 / 20));
  const tr = new SilenceTracker({ now: () => now, sampleRate: rate });

  // Continuous voice at 30 min -> does NOT stop yet
  now = MAX_RECORD_MS;
  tr.feed(loud, rate);
  tr.feed(loud, rate);
  assert.equal(tr.shouldStop(), null);
  assert.equal(tr.remainingSilenceSec(), 30);

  // 480 ms quiet -> still < 500 ms -> does not stop
  for (let i = 0; i < 24; i++) {
    now += 20;
    tr.feed(quiet, rate);
  }
  assert.equal(tr.trailingQuietMs(), 480);
  assert.equal(tr.shouldStop(), null);

  // 20 ms more quiet -> 500 ms pause -> stops with 'max'
  now += 20;
  tr.feed(quiet, rate);
  assert.equal(tr.trailingQuietMs(), 500);
  assert.equal(tr.shouldStop(), 'max');

  // Voice resets quiet run; hard cap at 32 min wins even with continuous voice
  tr.feed(loud, rate);
  tr.feed(loud, rate);
  assert.equal(tr.shouldStop(), null);
  now = MAX_RECORD_MS + MAX_OVERTIME_MS - 1;
  tr.feed(loud, rate);
  assert.equal(tr.shouldStop(), null);
  now = MAX_RECORD_MS + MAX_OVERTIME_MS;
  tr.feed(loud, rate);
  assert.equal(tr.shouldStop(), 'max');
});

test('SilenceTracker: sample rate other than 48 kHz uses 20 ms frames', () => {
  let now = 0;
  const tr = new SilenceTracker({ now: () => now, sampleRate: 44100 });
  const f = new Float32Array(882).fill(0.1); // -20 dBFS, 20 ms @ 44.1k
  now = 1000;
  tr.feed(f, 44100);
  now = 1020;
  tr.feed(f, 44100);
  assert.equal(tr.lastVoiceAt, 1020);
});

// ---- sensitivity persistence (VV4c) -----------------------------------------

function fakeStorage(initial = {}, { failGet = false, failSet = false } = {}) {
  const data = { ...initial };
  return {
    data,
    getItem(k) {
      if (failGet) throw new Error('denied');
      return Object.prototype.hasOwnProperty.call(data, k) ? data[k] : null;
    },
    setItem(k, v) {
      if (failSet) throw new Error('denied');
      data[k] = String(v);
    },
  };
}

test('sensitivity storage: read / write, invalid value and failures fall back to normal', () => {
  assert.equal(SENS_STORAGE_KEY, 'wt.voice.sens');
  assert.equal(loadSensitivity(fakeStorage()), 'normal');
  assert.equal(loadSensitivity(fakeStorage({ [SENS_STORAGE_KEY]: 'low' })), 'low');
  assert.equal(loadSensitivity(fakeStorage({ [SENS_STORAGE_KEY]: 'high' })), 'high');
  assert.equal(loadSensitivity(fakeStorage({ [SENS_STORAGE_KEY]: 'loud' })), 'normal');
  assert.equal(loadSensitivity(fakeStorage({ [SENS_STORAGE_KEY]: '' })), 'normal');
  assert.equal(loadSensitivity(fakeStorage({}, { failGet: true })), 'normal');
  assert.equal(loadSensitivity(null), 'normal');
  const st = fakeStorage();
  saveSensitivity(st, 'low');
  assert.equal(st.data[SENS_STORAGE_KEY], 'low');
  assert.doesNotThrow(() => saveSensitivity(fakeStorage({}, { failSet: true }), 'low'));
  assert.doesNotThrow(() => saveSensitivity(null, 'low'));
  assert.deepEqual(['high', 'normal', 'low'].map(nextSens), ['normal', 'low', 'high']);
});

test('voiceTranscribeUrl carries sens, and postAudio sends it to the server', async () => {
  assert.equal(voiceTranscribeUrl('low'), '/api/voice/transcribe?sens=low');
  assert.equal(voiceTranscribeUrl('high'), '/api/voice/transcribe?sens=high');
  assert.equal(voiceTranscribeUrl('bogus'), '/api/voice/transcribe?sens=normal');
  const origFetch = globalThis.fetch;
  let seen = null;
  globalThis.fetch = async (url) => {
    seen = url;
    return new Response(JSON.stringify({ text: 'x' }), { status: 200 });
  };
  try {
    await postAudio(voiceTranscribeUrl('low'), new Uint8Array(4));
  } finally {
    globalThis.fetch = origFetch;
  }
  assert.ok(seen.includes('sens=low'));
});

// ---- appendText & formatDuration -------------------------------------------

test('appendText adds space only between ASCII alphanumerics', () => {
  assert.equal(appendText('', 'hello'), 'hello');
  assert.equal(appendText('git', 'commit'), 'git commit');
  assert.equal(appendText('v2', 'beta'), 'v2 beta');
  assert.equal(appendText('git ', 'commit'), 'git commit');
  assert.equal(appendText('中文', 'test'), '中文test');
  assert.equal(appendText('test', '中文'), 'test中文');
  assert.equal(appendText('你好', '世界'), '你好世界');
  assert.equal(appendText('hello,', 'world'), 'hello,world');
  assert.equal(appendText('keep', ''), 'keep');
});

test('formatDuration formats m:ss', () => {
  assert.equal(formatDuration(0), '0:00');
  assert.equal(formatDuration(12900), '0:12');
  assert.equal(formatDuration(65000), '1:05');
  assert.equal(formatDuration(120000), '2:00');
});

// ---- postAudio -------------------------------------------------------------

test('VOICE_TIMEOUT_MS is 45 s', () => {
  assert.equal(VOICE_TIMEOUT_MS, 45000);
});

test('postAudio sends audio/wav with same-origin credentials and parses JSON', async () => {
  const origFetch = globalThis.fetch;
  let captured = null;
  globalThis.fetch = async (path, init) => {
    captured = { path, init };
    return { ok: true, status: 200, json: async () => ({ text: '你好' }) };
  };
  try {
    const body = new Uint8Array([1, 2, 3]);
    const res = await postAudio('/api/voice/transcribe', body);
    assert.deepEqual(res, { text: '你好' });
    assert.equal(captured.path, '/api/voice/transcribe');
    assert.equal(captured.init.method, 'POST');
    assert.equal(captured.init.credentials, 'same-origin');
    assert.equal(captured.init.headers['Content-Type'], 'audio/wav');
    assert.equal(captured.init.body, body);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('postAudio throws ApiError on non-2xx, TypeError on timeout, AbortError on external abort', async () => {
  const origFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => ({ ok: false, status: 422, json: async () => ({ error: 'no_speech' }) });
    await assert.rejects(
      () => postAudio('/api/voice/transcribe', new Uint8Array(4), 5000),
      (err) => err instanceof ApiError && err.status === 422 && err.data.error === 'no_speech',
    );

    let fetchSig = null;
    globalThis.fetch = (_p, init) => {
      fetchSig = init.signal;
      return new Promise(() => {});
    };
    await assert.rejects(
      () => postAudio('/api/voice/transcribe', new Uint8Array(4), 25),
      (err) => err instanceof TypeError && err.message === 'request timeout',
    );
    assert.equal(fetchSig.aborted, true);

    fetchSig = null;
    const ext = new AbortController();
    const p = postAudio('/api/voice/transcribe', new Uint8Array(4), 5000, ext.signal);
    ext.abort();
    await assert.rejects(
      () => p,
      (err) => err && err.name === 'AbortError',
    );
    assert.equal(fetchSig.aborted, true);
  } finally {
    globalThis.fetch = origFetch;
  }
});

// ---- VoiceController state machine -----------------------------------------

function sampleChunk(rate = 1000, ms = 100, db = -20) {
  const n = Math.max(1, Math.round((rate * ms) / 1000));
  return new Float32Array(n).fill(10 ** (db / 20));
}

function makeHarness({ postAudioFn, startError: initialStartError = null, storage = fakeStorage() } = {}) {
  let startError = initialStartError;
  let now = 0;
  let nextIntervalId = 1;
  const intervals = new Map();
  let nextTimeoutId = 1;
  const timeouts = new Map();

  const recorders = [];
  const states = [];
  const statuses = [];
  const transcripts = [];
  let authLost = 0;

  const recorderFactory = ({ onAudio, onTrackEnded }) => {
    const rec = {
      started: false,
      stopped: false,
      aborted: false,
      onAudio,
      onTrackEnded,
      feedAudio(samples, rate = 1000) {
        if (onAudio) onAudio(samples, rate);
      },
      async start() {
        if (startError) throw startError;
        this.started = true;
      },
      async stop() {
        this.stopped = true;
      },
      abort() {
        this.aborted = true;
      },
    };
    recorders.push(rec);
    return rec;
  };

  const ctrl = new VoiceController({
    recorderFactory,
    postAudio: postAudioFn,
    storage,
    now: () => now,
    setIntervalFn: (fn, ms) => {
      const id = nextIntervalId++;
      intervals.set(id, { fn, ms });
      return id;
    },
    clearIntervalFn: (id) => { intervals.delete(id); },
    setTimeoutFn: (fn, ms) => {
      const id = nextTimeoutId++;
      timeouts.set(id, { fn, ms });
      return id;
    },
    clearTimeoutFn: (id) => { timeouts.delete(id); },
    onState: (s) => states.push(s),
    onStatus: (st) => statuses.push(st),
    onTranscript: (t) => transcripts.push(t),
    onAuthLost: () => { authLost++; },
  });

  return {
    ctrl,
    recorders,
    states,
    statuses,
    transcripts,
    get authLost() { return authLost; },
    setStartError(e) { startError = e; },
    get now() { return now; },
    setNow(t) { now = t; },
    tickIntervals() {
      for (const { fn } of [...intervals.values()]) fn();
    },
    fireTimeouts() {
      const list = [...timeouts.entries()];
      timeouts.clear();
      for (const [, { fn }] of list) fn();
    },
    get intervalCount() { return intervals.size; },
    get timeoutCount() { return timeouts.size; },
  };
}

test('VoiceController: success appends via appendText and returns to idle immediately on stop', async () => {
  let compose = 'git';
  const uploaded = [];
  const h = makeHarness({
    postAudioFn: async (wav) => {
      uploaded.push(wav);
      return { text: 'status' };
    },
  });
  h.ctrl._onTranscript = (t) => { compose = appendText(compose, t); };

  await h.ctrl.toggle();
  assert.equal(h.ctrl.state, 'recording');
  assert.equal(h.statuses.at(-1).text, '● 錄音中 0:00　安靜 30 秒後自動停止');

  h.recorders[0].feedAudio(sampleChunk(1000, 100, -20), 1000);
  await h.ctrl.toggle();
  assert.equal(h.ctrl.state, 'idle');
  await flush();
  assert.equal(uploaded.length, 1);
  assert.ok(uploaded[0] instanceof Blob);
  assert.equal(compose, 'git status');
  assert.equal(h.ctrl.failedCount, 0);
  assert.equal(h.statuses.at(-1), null);
  assert.deepEqual(h.states, ['recording', 'idle']);
});

test('VoiceController: 422 discards WAV (no retry offered) and hides message after 3 s', async () => {
  let calls = 0;
  const h = makeHarness({
    postAudioFn: async () => {
      calls++;
      throw new ApiError(422, { error: 'no_speech' });
    },
  });

  await h.ctrl.toggle();
  h.recorders[0].feedAudio(sampleChunk(1000, 100, -60), 1000);
  await h.ctrl.toggle();
  await flush();

  assert.equal(h.ctrl.state, 'idle');
  assert.equal(h.ctrl.failedCount, 0);
  assert.deepEqual(h.statuses.at(-1), { text: '沒有偵測到說話', retry: false, kind: 'info' });
  assert.equal(h.timeoutCount, 1);

  // retry() does nothing because WAV was discarded.
  await h.ctrl.retry();
  assert.equal(calls, 1);

  // After 3 s timer fires, status hides.
  h.fireTimeouts();
  assert.equal(h.statuses.at(-1), null);
  assert.equal(NO_SPEECH_HIDE_MS, 3000);
});

test('VoiceController: failure keeps WAV and retry resends the exact same bytes with retry notice', async () => {
  const sent = [];
  let attempt = 0;
  const h = makeHarness({
    postAudioFn: async (wav) => {
      sent.push(wav);
      attempt++;
      if (attempt === 1) throw new ApiError(429, { error: 'quota' });
      return { text: '重試成功' };
    },
  });

  await h.ctrl.toggle();
  h.recorders[0].feedAudio(sampleChunk(1000, 100, -20), 1000);
  await h.ctrl.toggle();
  await flush();

  assert.equal(h.ctrl.state, 'idle');
  assert.equal(h.ctrl.failedCount, 1);
  assert.deepEqual(h.statuses.at(-1), { text: '1 段辨識失敗：額度已用完', retry: true, kind: 'error' });

  await h.ctrl.retry();
  assert.equal(sent.length, 2);
  assert.equal(sent[0], sent[1], 'retry must resend the exact same WAV object/bytes');
  assert.equal(h.ctrl.state, 'idle');
  assert.equal(h.ctrl.failedCount, 0);
  assert.deepEqual(h.transcripts, ['重試成功']);
  assert.deepEqual(h.statuses.at(-1), { text: '重試的文字已加在輸入框最後', retry: false, kind: 'info' });
  h.fireTimeouts();
  assert.equal(h.statuses.at(-1), null);
});

test('VoiceController: failed segments are preserved across new recordings and retried in order', async () => {
  const sent = [];
  let shouldFail = true;
  const h = makeHarness({
    postAudioFn: async (wav) => {
      sent.push(wav);
      if (shouldFail) throw new ApiError(502, { error: 'failed' });
      return { text: `ok${sent.length}` };
    },
  });

  // First recording fails -> segment #1 kept.
  await h.ctrl.toggle();
  h.recorders[0].feedAudio(sampleChunk(1000, 100, -20), 1000);
  await h.ctrl.toggle();
  await flush();
  assert.equal(h.ctrl.failedCount, 1);

  // Starting a second recording keeps segment #1 in failed list, and its failure appends segment #2.
  await h.ctrl.toggle();
  assert.equal(h.ctrl.failedCount, 1);
  assert.match(h.statuses.at(-1).text, /1 段辨識失敗/);
  assert.equal(h.statuses.at(-1).retry, true);
  h.recorders[1].feedAudio(sampleChunk(1000, 200, -18), 1000);
  await h.ctrl.toggle();
  await flush();
  assert.equal(h.ctrl.failedCount, 2);
  assert.equal(h.statuses.at(-1).text, '2 段辨識失敗：伺服器錯誤');

  // Retry resends segment #1 then segment #2 in original order.
  shouldFail = false;
  await h.ctrl.retry();
  assert.equal(sent.length, 4);
  assert.equal(sent[2], sent[0]);
  assert.equal(sent[3], sent[1]);
  assert.equal(h.ctrl.failedCount, 0);
  assert.deepEqual(h.transcripts, ['ok3', 'ok4']);
});

test('VoiceController: logout/reset discards queue/failed and aborts in-flight request', async () => {
  let capturedSignal = null;
  let rejectUpload = null;
  const h = makeHarness({
    postAudioFn: (_wav, signal) => {
      capturedSignal = signal;
      return new Promise((_resolve, reject) => {
        rejectUpload = reject;
        signal.addEventListener('abort', () => {
          const e = new Error('aborted');
          e.name = 'AbortError';
          reject(e);
        }, { once: true });
      });
    },
  });

  await h.ctrl.toggle();
  h.recorders[0].feedAudio(sampleChunk(1000, 100, -20), 1000);
  await h.ctrl.toggle();
  assert.equal(h.ctrl.state, 'idle');
  assert.equal(h.ctrl.pendingCount, 1);
  assert.equal(h.statuses.at(-1).kind, 'busy');
  assert.equal(h.statuses.at(-1).text, '辨識中…（剩 1 段）');
  assert.ok(capturedSignal);
  assert.equal(capturedSignal.aborted, false);

  // Logout/reset aborts in-flight request and clears everything.
  h.ctrl.reset();
  assert.equal(capturedSignal.aborted, true);
  assert.equal(h.ctrl.state, 'idle');
  assert.equal(h.ctrl.pendingCount, 0);
  assert.equal(h.ctrl.failedCount, 0);
  assert.equal(h.statuses.at(-1), null);
  await flush();
  assert.equal(h.ctrl.state, 'idle');
  assert.equal(h.transcripts.length, 0);
  assert.ok(rejectUpload);

  // Also test reset while recording aborts recorder and clears timer.
  await h.ctrl.toggle();
  assert.equal(h.ctrl.state, 'recording');
  assert.equal(h.intervalCount, 1);
  h.ctrl.reset();
  assert.equal(h.recorders[1].aborted, true);
  assert.equal(h.intervalCount, 0);
  assert.equal(h.ctrl.state, 'idle');
});

test('VoiceController: 401 hands off to onAuthLost and clears queue/failed', async () => {
  const h = makeHarness({
    postAudioFn: async () => {
      throw new ApiError(401, { error: 'unauthorized' });
    },
  });

  await h.ctrl.toggle();
  h.recorders[0].feedAudio(sampleChunk(1000, 100, -20), 1000);
  await h.ctrl.toggle();
  await flush();
  assert.equal(h.authLost, 1);
  assert.equal(h.ctrl.failedCount, 0);
  assert.equal(h.ctrl.pendingCount, 0);
  assert.equal(h.ctrl.state, 'idle');
});

test('VoiceController: recorder start failure shows mic error and returns to idle', async () => {
  const h = makeHarness({
    postAudioFn: async () => ({ text: 'should not run' }),
    startError: new Error('NotAllowedError'),
  });

  await h.ctrl.toggle();
  assert.equal(h.ctrl.state, 'idle');
  assert.equal(h.recorders[0].aborted, true);
  assert.deepEqual(h.statuses.at(-1), { text: '無法使用麥克風', retry: false, kind: 'error' });
});

test('VoiceController: 1 s wall-clock interval updates timer and auto-stops at 30 s silence', async () => {
  let uploaded = 0;
  const h = makeHarness({
    postAudioFn: async () => {
      uploaded++;
      return { text: '自動停止' };
    },
  });

  await h.ctrl.toggle();
  assert.equal(h.ctrl.state, 'recording');
  h.recorders[0].feedAudio(sampleChunk(1000, 100, -60), 1000);

  h.setNow(12000);
  h.tickIntervals();
  assert.equal(h.statuses.at(-1).text, '● 錄音中 0:12　安靜 18 秒後自動停止');
  assert.equal(h.ctrl.state, 'recording');

  h.setNow(30000);
  h.tickIntervals();
  await flush();
  assert.equal(uploaded, 1);
  assert.equal(h.ctrl.state, 'idle');
  assert.deepEqual(h.transcripts, ['自動停止']);
});

test('VoiceController: track ended during recording stops and uploads recorded audio', async () => {
  let uploaded = 0;
  const h = makeHarness({
    postAudioFn: async () => {
      uploaded++;
      return { text: '背景中斷' };
    },
  });

  await h.ctrl.toggle();
  assert.equal(h.ctrl.state, 'recording');
  h.recorders[0].feedAudio(sampleChunk(1000, 100, -20), 1000);

  h.recorders[0].onTrackEnded();
  await flush();
  assert.equal(uploaded, 1);
  assert.equal(h.ctrl.state, 'idle');
  assert.deepEqual(h.transcripts, ['背景中斷']);
});

test('VoiceController + createBrowserRecorder: track already ended at registration proceeds as normal stop', async () => {
  const origAudioContext = globalThis.AudioContext;
  const origAudioWorkletNode = globalThis.AudioWorkletNode;
  const origNavigatorDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator');

  let ctxClosed = false;
  let lastNode = null;
  const track = {
    readyState: 'ended',
    stopped: false,
    addEventListener() {},
    removeEventListener() {},
    stop() { this.stopped = true; },
  };
  const fakeStream = {
    getAudioTracks: () => [track],
    getTracks: () => [track],
  };

  class FakeAudioContext {
    constructor() {
      this.sampleRate = 48000;
      this.state = 'running';
      this.destination = {};
      this.audioWorklet = { addModule: async () => {} };
    }
    resume() { return Promise.resolve(); }
    close() {
      ctxClosed = true;
      return Promise.resolve();
    }
    createMediaStreamSource() {
      return { connect() {}, disconnect() {} };
    }
  }
  class FakeAudioWorkletNode {
    constructor() {
      this.port = { onmessage: null };
      lastNode = this;
    }
    connect() {}
    disconnect() {}
  }

  globalThis.AudioContext = FakeAudioContext;
  globalThis.AudioWorkletNode = FakeAudioWorkletNode;
  Object.defineProperty(globalThis, 'navigator', {
    value: {
      mediaDevices: {
        getUserMedia: async () => fakeStream,
      },
    },
    configurable: true,
    writable: true,
  });

  try {
    const uploaded = [];
    const states = [];
    const transcripts = [];
    const ctrl = new VoiceController({
      recorderFactory: createBrowserRecorder,
      postAudio: async (wav) => {
        uploaded.push(wav);
        return { text: '已結束音軌' };
      },
      setIntervalFn: () => 1,
      clearIntervalFn: () => {},
      setTimeoutFn: () => 1,
      clearTimeoutFn: () => {},
      onState: (s) => states.push(s),
      onTranscript: (t) => transcripts.push(t),
    });

    await ctrl.toggle();
    await flush();

    // Track was already ended at registration (0 audio samples): transitions cleanly to idle without uploading an empty WAV.
    assert.equal(ctrl.state, 'idle');
    assert.deepEqual(states, ['recording', 'idle']);
    assert.equal(uploaded.length, 0);
    assert.equal(track.stopped, true);
    assert.equal(ctxClosed, true);

    // Now test a live track that emits audio via AudioWorklet and then ends: uploads valid WAV Blob.
    track.readyState = 'live';
    track.stopped = false;
    ctxClosed = false;
    let endedCb = null;
    track.addEventListener = (ev, fn) => { if (ev === 'ended') endedCb = fn; };
    await ctrl.toggle();
    assert.equal(ctrl.state, 'recording');
    assert.ok(lastNode && typeof lastNode.port.onmessage === 'function');
    lastNode.port.onmessage({ data: new Float32Array(960).fill(0.1) });
    endedCb();
    await flush();

    assert.equal(ctrl.state, 'idle');
    assert.equal(uploaded.length, 1);
    assert.ok(uploaded[0] instanceof Blob);
    assert.equal(uploaded[0].type, 'audio/wav');
    assert.deepEqual(transcripts, ['已結束音軌']);
    assert.equal(track.stopped, true);
    assert.equal(ctxClosed, true);
  } finally {
    globalThis.AudioContext = origAudioContext;
    globalThis.AudioWorkletNode = origAudioWorkletNode;
    if (origNavigatorDesc) {
      Object.defineProperty(globalThis, 'navigator', origNavigatorDesc);
    } else {
      delete globalThis.navigator;
    }
  }
});

test('VoiceController: onTrackEnded fired during recorder start does not stay in recording', async () => {
  const states = [];
  const ctrl = new VoiceController({
    recorderFactory: ({ onTrackEnded }) => ({
      async start() {
        onTrackEnded();
      },
      async stop() {},
      abort() {},
    }),
    postAudio: async () => ({ text: 'unexpected' }),
    setIntervalFn: () => 1,
    clearIntervalFn: () => {},
    setTimeoutFn: () => 1,
    clearTimeoutFn: () => {},
    onState: (s) => states.push(s),
  });

  await ctrl.toggle();
  await flush();

  assert.equal(ctrl.state, 'idle');
  assert.deepEqual(states, ['recording', 'idle']);
});

// ---- VoiceController sensitivity (VV4c) -------------------------------------

function flush() {
  return new Promise((r) => setImmediate(r));
}

test('VoiceController: steady -38 dBFS noise auto-stops after 30 s silence (field bug, via controller)', async () => {
  let uploaded = 0;
  const h = makeHarness({ postAudioFn: async () => { uploaded++; return { text: '' }; } });
  await h.ctrl.toggle();
  const noise = new Float32Array(960).fill(10 ** (-38 / 20));
  // 1 s wall-clock steps; 50 frames of noise per second
  for (let sec = 1; sec <= 30; sec++) {
    for (let i = 0; i < 50; i++) h.recorders[0].onAudio(noise, 48000);
    h.setNow(sec * 1000);
    h.tickIntervals();
    if (sec < 30) {
      assert.equal(h.ctrl.state, 'recording', `sec ${sec}`);
      assert.equal(h.statuses.at(-1).text, `● 錄音中 0:${String(sec).padStart(2, '0')}　安靜 ${30 - sec} 秒後自動停止`);
    }
  }
  await flush();
  assert.equal(uploaded, 1);
  assert.equal(h.ctrl.state, 'idle');
});

test('VoiceController: #voiceSens cycle high->normal->low->high, persists, applies without resetting countdown', async () => {
  const storage = fakeStorage({ [SENS_STORAGE_KEY]: 'high' });
  const h = makeHarness({ postAudioFn: async () => ({ text: '' }), storage });
  await h.ctrl.toggle();
  assert.equal(h.ctrl.sensitivity, 'high');
  assert.equal(h.statuses.at(-1).sensLabel, '高');
  h.setNow(10000);
  h.tickIntervals();
  assert.match(h.statuses.at(-1).text, /安靜 20 秒/);
  h.ctrl.cycleSensitivity();
  assert.equal(h.ctrl.sensitivity, 'normal');
  assert.equal(storage.data[SENS_STORAGE_KEY], 'normal');
  assert.equal(h.statuses.at(-1).sensLabel, '中');
  assert.match(h.statuses.at(-1).text, /安靜 20 秒/); // not reset
  h.ctrl.cycleSensitivity();
  assert.equal(h.ctrl.sensitivity, 'low');
  assert.equal(storage.data[SENS_STORAGE_KEY], 'low');
  assert.equal(h.statuses.at(-1).sensLabel, '低');
  h.ctrl.cycleSensitivity();
  assert.equal(h.ctrl.sensitivity, 'high');
  assert.equal(h.statuses.at(-1).kind, 'recording');
});

test('VoiceController: storage failures / invalid value fall back to normal without error', async () => {
  for (const storage of [
    fakeStorage({}, { failGet: true, failSet: true }),
    fakeStorage({ [SENS_STORAGE_KEY]: 'nope' }),
  ]) {
    const h = makeHarness({ postAudioFn: async () => ({ text: '' }), storage });
    await h.ctrl.toggle();
    assert.equal(h.ctrl.state, 'recording');
    assert.equal(h.ctrl.sensitivity, 'normal');
    assert.equal(h.statuses.at(-1).sensLabel, '中');
    assert.doesNotThrow(() => h.ctrl.cycleSensitivity());
    assert.equal(h.ctrl.sensitivity, 'low');
  }
});

test('VoiceController: sensitivity changes the detector immediately (-46 dBFS bursts)', async () => {
  const storage = fakeStorage({ [SENS_STORAGE_KEY]: 'normal' });
  const h = makeHarness({ postAudioFn: async () => ({ text: '' }), storage });
  await h.ctrl.toggle();
  const quiet = new Float32Array(960).fill(10 ** (-60 / 20));
  const burst = new Float32Array(960).fill(10 ** (-46 / 20));
  for (let i = 0; i < 100; i++) h.recorders[0].onAudio(quiet, 48000);
  h.setNow(20000);
  for (let i = 0; i < 5; i++) h.recorders[0].onAudio(burst, 48000); // normal: not voice
  h.tickIntervals();
  assert.match(h.statuses.at(-1).text, /安靜 10 秒/);
  h.ctrl.cycleSensitivity(); // normal -> low
  h.ctrl.cycleSensitivity(); // low -> high
  assert.equal(h.ctrl.sensitivity, 'high');
  for (let i = 0; i < 5; i++) h.recorders[0].onAudio(burst, 48000); // high: voice
  h.tickIntervals();
  assert.match(h.statuses.at(-1).text, /安靜 30 秒/);
});

test('VoiceController: sensitivity bound at stop is used for upload and for retry, even if changed later', async () => {
  const storage = fakeStorage({ [SENS_STORAGE_KEY]: 'normal' });
  const calls = [];
  let fail = true;
  const h = makeHarness({
    storage,
    postAudioFn: async (wav, _signal, sens) => {
      calls.push({ wav, sens });
      if (fail) throw new ApiError(502, 'bad gateway');
      return { text: 'ok' };
    },
  });
  await h.ctrl.toggle();
  h.ctrl.cycleSensitivity(); // low
  h.recorders[0].feedAudio(sampleChunk(1000, 100, -20), 1000);
  await h.ctrl.toggle(); // stop & upload
  await flush();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].sens, 'low');
  assert.equal(h.ctrl.failedCount, 1);

  // User changes the persisted setting afterwards (e.g. another tab).
  storage.data[SENS_STORAGE_KEY] = 'high';
  fail = false;
  await h.ctrl.retry();
  assert.equal(calls.length, 2);
  assert.equal(calls[1].sens, 'low');
  assert.equal(calls[1].wav, calls[0].wav);
  assert.deepEqual(h.transcripts, ['ok']);

  // A new recording starts from the persisted value again.
  await h.ctrl.toggle();
  assert.equal(h.ctrl.sensitivity, 'high');
  h.recorders[1].feedAudio(sampleChunk(1000, 100, -20), 1000);
  await h.ctrl.toggle();
  await flush();
  assert.equal(calls[2].sens, 'high');
});

// ---- Long voice constants (§2.1) --------------------------------------------

test('long voice constants match design §2.1', () => {
  assert.equal(SEG_MIN_MS, 60000);
  assert.equal(SEG_SOFT_MS, 90000);
  assert.equal(SEG_MAX_MS, 110000);
  assert.equal(SEG_PAUSE_MS, 500);
  assert.equal(SEG_SHORT_PAUSE_MS, 200);
  assert.equal(SEG_QUIET_WINDOW_MS, 10000);
  assert.equal(MAX_RECORD_MS, 1800000);
  assert.equal(MAX_OVERTIME_MS, 120000);
  assert.equal(CAP_WARN_MS, 1680000);
  assert.equal(SILENCE_STOP_MS, 30000);
  assert.equal(MAX_FAILED_SEGMENTS, 20);
});

// ---- VV12: Segmenter --------------------------------------------------------

function concatFloat32(chunks) {
  let len = 0;
  for (const c of chunks) len += c.length;
  const out = new Float32Array(len);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.length;
  }
  return out;
}

function segSampleCount(seg) {
  let n = 0;
  for (const c of seg.chunks) n += c.length;
  return n;
}

// Feed n frames of 20 ms at rate=1000 Hz (20 samples/frame) with given (db, quiet).
function feedFrames(seg, count, { db = -20, quiet = false, rate = 1000 } = {}) {
  const frameLen = Math.round((rate * FRAME_MS) / 1000);
  const emitted = [];
  const amp = 10 ** (db / 20);
  for (let i = 0; i < count; i++) {
    const chunk = new Float32Array(frameLen).fill(amp);
    const out = seg.feed(chunk, rate, [{ db, quiet, endInChunk: frameLen }]);
    for (const s of out) emitted.push(s);
  }
  return emitted;
}

test('VV12 Segmenter: no cut before 60 s even with long pauses', () => {
  const seg = new Segmenter();
  // 30 s voice + 2 s pause + 27.98 s with 1 s pause = 59.98 s total -> 0 cuts
  assert.equal(feedFrames(seg, 1500, { db: -20, quiet: false }).length, 0); // 30 s
  assert.equal(feedFrames(seg, 100, { db: -70, quiet: true }).length, 0);   // 2 s pause -> 32 s
  assert.equal(feedFrames(seg, 1349, { db: -20, quiet: false }).length, 0); // 26.98 s -> 58.98 s
  assert.equal(feedFrames(seg, 50, { db: -70, quiet: true }).length, 0);    // 1.00 s pause -> 59.98 s
  assert.equal(seg.durationMs, 59980);
  // One more quiet frame reaches 60.00 s with >= 500 ms trailing pause -> cuts!
  const cut = feedFrames(seg, 1, { db: -70, quiet: true });
  assert.equal(cut.length, 1);
  assert.equal(segSampleCount(cut[0]), 60000);
});

test('VV12 Segmenter: 60-90 s cuts only on quiet run >= 500 ms (300 ms pause does not cut)', () => {
  const seg = new Segmenter();
  // 65 s of voice
  assert.equal(feedFrames(seg, 3250, { db: -20, quiet: false }).length, 0);
  // 300 ms pause (15 frames) -> must NOT cut
  assert.equal(feedFrames(seg, 15, { db: -70, quiet: true }).length, 0);
  // Resume voice for 1 s (resets quiet run)
  assert.equal(feedFrames(seg, 50, { db: -20, quiet: false }).length, 0);
  // 480 ms pause (24 frames) -> still < 500 ms -> must NOT cut
  assert.equal(feedFrames(seg, 24, { db: -70, quiet: true }).length, 0);
  // 25th quiet frame (500 ms) -> cuts at end of this frame
  const emitted = feedFrames(seg, 1, { db: -70, quiet: true });
  assert.equal(emitted.length, 1);
  assert.equal(segSampleCount(emitted[0]), 65000 + 300 + 1000 + 500);
  assert.equal(seg.sampleCount, 0);
});

test('VV12 Segmenter: >= 90 s cuts on quiet run >= 200 ms', () => {
  const seg = new Segmenter();
  // 90 s of continuous voice
  assert.equal(feedFrames(seg, 4500, { db: -20, quiet: false }).length, 0);
  // 180 ms pause (9 frames) -> must NOT cut
  assert.equal(feedFrames(seg, 9, { db: -70, quiet: true }).length, 0);
  // 10th quiet frame (200 ms) -> cuts at end of this frame
  const emitted = feedFrames(seg, 1, { db: -70, quiet: true });
  assert.equal(emitted.length, 1);
  assert.equal(segSampleCount(emitted[0]), 90200);
  assert.equal(seg.sampleCount, 0);
});

test('VV12 Segmenter: continuous voice cuts <= 110 s (+1 frame) at quietest frame within last 10 s', () => {
  const seg = new Segmenter();
  const rate = 1000;
  const frameLen = 20;
  // 110 s = 5500 frames, all voiced (quiet: false).
  // Put a -40 dB voiced frame at 50 s (frame 2500, OUTSIDE last 10 s -> must be ignored).
  // Put a -28 dB voiced frame at 104.00..104.02 s (frame 5200, endSample = 104020, INSIDE last 10 s).
  const emitted = [];
  for (let i = 0; i < 5500; i++) {
    let db = -15;
    if (i === 2500) db = -40;
    if (i === 5200) db = -28;
    const chunk = new Float32Array(frameLen).fill(10 ** (db / 20));
    const out = seg.feed(chunk, rate, [{ db, quiet: false, endInChunk: frameLen }]);
    for (const s of out) emitted.push(s);
    if (i < 5499) assert.equal(emitted.length, 0, `unexpected early cut at frame ${i}`);
  }
  assert.equal(emitted.length, 1);
  assert.equal(segSampleCount(emitted[0]), 5201 * frameLen); // 104020 samples (exact end of frame 5200)
  assert.ok((segSampleCount(emitted[0]) * 1000) / rate <= SEG_MAX_MS + FRAME_MS);
  // Remaining 110000 - 104020 = 5980 samples carried into next segment
  assert.equal(seg.sampleCount, 5500 * frameLen - 5201 * frameLen);
});

test('VV12 Segmenter: concatenation of all segments + final flush equals input samples exactly, with irregular chunks and valid WAVs', async () => {
  const rate = 1000;
  const frameLen = 20; // 20 ms
  // Build a 275 s recording that triggers:
  //   1) 60-90 s cut (65 s voice + 0.6 s pause -> cut at 65.5 s)
  //   2) >= 90 s short-pause cut (92 s voice + 0.2 s pause -> cut at 92.2 s)
  //   3) 110 s forced cut (110 s continuous voice, quietest dip at 103.5 s -> cut at 103.52 s)
  //   4) final flush of remaining ~13.78 s on stop
  const totalSec = 275;
  const totalSamples = totalSec * rate;
  const input = new Float32Array(totalSamples);

  // Fill each 20 ms frame with distinct sample values at the target dB so any drop/duplication/shift is caught.
  const totalFrames = totalSamples / frameLen;
  for (let f = 0; f < totalFrames; f++) {
    const tMs = f * FRAME_MS;
    let amp = 0.2; // ~-14 dBFS (voice)
    if (tMs >= 65000 && tMs < 65600) amp = 0.0001; // 600 ms pause -> cut at 65500 ms
    else if (tMs >= 157500 && tMs < 157700) amp = 0.0001; // 92 s after 65.5 s, 200 ms pause -> cut at 157700 ms
    else if (tMs === 261200) amp = 0.03; // ~-30 dBFS dip inside last 10 s before 157.7 + 110 = 267.7 s
    for (let j = 0; j < frameLen; j++) {
      // Unique deterministic variation per sample (within +-10% of amp)
      const idx = f * frameLen + j;
      input[idx] = amp * (0.95 + 0.1 * ((idx % 17) / 16));
    }
  }

  let now = 0;
  const tracker = new SilenceTracker({ now: () => now, sampleRate: rate });
  const seg = new Segmenter();
  const segments = [];

  // Feed in irregular chunk sizes (13, 29, 7, 53 samples) crossing frame boundaries!
  const sizes = [13, 29, 7, 53, 19, 41];
  let pos = 0;
  let step = 0;
  while (pos < input.length) {
    const len = Math.min(sizes[step++ % sizes.length], input.length - pos);
    const slice = input.subarray(pos, pos + len);
    pos += len;
    now = Math.round((pos * 1000) / rate);
    const frames = [];
    tracker.feed(slice, rate, (db, quiet, endInChunk) => {
      frames.push({ db, quiet, endInChunk });
    });
    for (const s of seg.feed(slice, rate, frames)) segments.push(s);
  }
  const tail = seg.flush();
  assert.ok(tail, 'final flush emits remaining samples');
  segments.push(tail);
  assert.equal(seg.flush(), null, 'flush on empty segmenter returns null');

  // Expect 4 segments: 3 cuts + 1 final flush
  assert.equal(segments.length, 4);
  for (const s of segments) {
    const durMs = (segSampleCount(s) * 1000) / s.sampleRate;
    assert.ok(durMs <= SEG_MAX_MS + FRAME_MS, `segment too long: ${durMs} ms`);
    assert.ok(s.wav instanceof Blob);
    assert.equal(s.wav.type, 'audio/wav');
    const ab = await s.wav.arrayBuffer();
    const dv = new DataView(ab);
    assert.equal(String.fromCharCode(...new Uint8Array(ab, 0, 4)), 'RIFF');
    assert.equal(String.fromCharCode(...new Uint8Array(ab, 8, 4)), 'WAVE');
    assert.equal(dv.getUint32(24, true), 16000);
  }

  // Exact sample-for-sample concatenation equality!
  const allChunks = segments.flatMap((s) => s.chunks);
  const reassembled = concatFloat32(allChunks);
  assert.equal(reassembled.length, input.length);
  for (let i = 0; i < input.length; i++) {
    assert.equal(reassembled[i], input[i], `sample mismatch at index ${i}`);
  }
});

test('VV12 Segmenter: sample rate change flushes previous samples and continues at new rate', () => {
  const seg = new Segmenter();
  const a = new Float32Array(200).fill(0.1);
  const b = new Float32Array(400).fill(0.2);
  assert.equal(seg.feed(a, 1000, []).length, 0);
  const emitted = seg.feed(b, 2000, []);
  assert.equal(emitted.length, 1);
  assert.equal(emitted[0].sampleRate, 1000);
  assert.equal(segSampleCount(emitted[0]), 200);
  const last = seg.flush();
  assert.equal(last.sampleRate, 2000);
  assert.equal(segSampleCount(last), 400);
});

// ---- VV13: VoiceController duration cap & silence stop ----------------------

test('VV13 VoiceController: 28 min warning, 30 min waits for >= 500 ms pause, stops on pause', async () => {
  const uploaded = [];
  const h = makeHarness({
    postAudioFn: async (wav) => {
      uploaded.push(wav);
      return { text: 'ok' };
    },
  });

  await h.ctrl.toggle();
  const voiceFrame = sampleChunk(1000, 20, -20);
  const quietFrame = sampleChunk(1000, 20, -70);

  // Just before 28 min: no warning
  h.setNow(CAP_WARN_MS - 1000);
  h.recorders[0].feedAudio(voiceFrame, 1000);
  h.recorders[0].feedAudio(voiceFrame, 1000);
  h.tickIntervals();
  assert.equal(h.ctrl.state, 'recording');
  assert.doesNotMatch(h.statuses.at(-1).text, /即將達到 30 分鐘上限/);

  // At 28 min: warning appears
  h.setNow(CAP_WARN_MS);
  h.recorders[0].feedAudio(voiceFrame, 1000);
  h.recorders[0].feedAudio(voiceFrame, 1000);
  h.tickIntervals();
  assert.equal(h.ctrl.state, 'recording');
  assert.match(h.statuses.at(-1).text, /28:00/);
  assert.match(h.statuses.at(-1).text, /即將達到 30 分鐘上限/);

  // At 30 min while speaking: keeps recording
  h.setNow(MAX_RECORD_MS);
  h.recorders[0].feedAudio(voiceFrame, 1000);
  h.recorders[0].feedAudio(voiceFrame, 1000);
  h.tickIntervals();
  assert.equal(h.ctrl.state, 'recording');

  // 300 ms pause at 30:01 -> not enough (< 500 ms), keeps recording
  h.setNow(MAX_RECORD_MS + 1000);
  for (let i = 0; i < 15; i++) h.recorders[0].feedAudio(quietFrame, 1000);
  h.tickIntervals();
  assert.equal(h.ctrl.state, 'recording');

  // Voice resumes -> resets quiet run
  h.recorders[0].feedAudio(voiceFrame, 1000);
  h.recorders[0].feedAudio(voiceFrame, 1000);
  h.tickIntervals();
  assert.equal(h.ctrl.state, 'recording');

  // >= 500 ms pause (25 frames) -> stops!
  h.setNow(MAX_RECORD_MS + 2000);
  for (let i = 0; i < 25; i++) h.recorders[0].feedAudio(quietFrame, 1000);
  h.tickIntervals();
  assert.equal(h.ctrl.state, 'idle');
  await flush();
  assert.equal(uploaded.length, 1);
});

test('VV13 VoiceController: hard stop at 32 min even without a pause', async () => {
  const uploaded = [];
  const h = makeHarness({
    postAudioFn: async (wav) => {
      uploaded.push(wav);
      return { text: 'hard-stop' };
    },
  });

  await h.ctrl.toggle();
  const voiceFrame = sampleChunk(1000, 20, -20);

  // At 31:59 with continuous voice -> still recording
  h.setNow(MAX_RECORD_MS + MAX_OVERTIME_MS - 1000);
  h.recorders[0].feedAudio(voiceFrame, 1000);
  h.recorders[0].feedAudio(voiceFrame, 1000);
  h.tickIntervals();
  assert.equal(h.ctrl.state, 'recording');

  // At 32:00 with continuous voice -> hard stop
  h.setNow(MAX_RECORD_MS + MAX_OVERTIME_MS);
  h.recorders[0].feedAudio(voiceFrame, 1000);
  h.recorders[0].feedAudio(voiceFrame, 1000);
  h.tickIntervals();
  assert.equal(h.ctrl.state, 'idle');
  await flush();
  assert.equal(uploaded.length, 1);
  assert.deepEqual(h.transcripts, ['hard-stop']);
});

// ---- VV14: VoiceController queue, concurrency, ordering, errors, retry ------

function makeDeferredQueue() {
  const pending = [];
  let inFlight = 0;
  let maxConcurrent = 0;
  return {
    pending,
    get inFlight() { return inFlight; },
    get maxConcurrent() { return maxConcurrent; },
    postAudio: (wav, signal, sens) => new Promise((resolve, reject) => {
      inFlight++;
      if (inFlight > maxConcurrent) maxConcurrent = inFlight;
      const entry = {
        wav,
        signal,
        sens,
        resolve(val) {
          inFlight--;
          resolve(val);
        },
        reject(err) {
          inFlight--;
          reject(err);
        },
      };
      if (signal) {
        signal.addEventListener('abort', () => {
          const e = new Error('aborted');
          e.name = 'AbortError';
          entry.reject(e);
        }, { once: true });
      }
      pending.push(entry);
    }),
  };
}

test('VV14 VoiceController: new recording during pending upload, max 1 in flight, FIFO order, 背景辨識中 N 段', async () => {
  const dq = makeDeferredQueue();
  const h = makeHarness({ postAudioFn: dq.postAudio });

  // Recording 1
  await h.ctrl.toggle();
  h.recorders[0].feedAudio(sampleChunk(1000, 100, -20), 1000);
  await h.ctrl.toggle();
  assert.equal(h.ctrl.state, 'idle');
  assert.equal(dq.pending.length, 1);
  assert.equal(dq.inFlight, 1);
  assert.equal(h.statuses.at(-1).text, '辨識中…（剩 1 段）');

  // Start recording 2 while recording 1 is still uploading!
  await h.ctrl.toggle();
  assert.equal(h.ctrl.state, 'recording');
  assert.match(h.statuses.at(-1).text, /背景辨識中 1 段/);
  h.recorders[1].feedAudio(sampleChunk(1000, 100, -20), 1000);
  await h.ctrl.toggle();
  assert.equal(h.ctrl.state, 'idle');
  assert.equal(h.ctrl.pendingCount, 2);
  assert.equal(dq.inFlight, 1, 'never more than 1 postAudio in flight');
  assert.equal(h.statuses.at(-1).text, '辨識中…（剩 2 段）');

  // Start recording 3 while 2 uploads are pending
  await h.ctrl.toggle();
  assert.equal(h.ctrl.state, 'recording');
  assert.match(h.statuses.at(-1).text, /背景辨識中 2 段/);
  h.recorders[2].feedAudio(sampleChunk(1000, 100, -20), 1000);
  await h.ctrl.toggle();
  assert.equal(h.ctrl.pendingCount, 3);
  assert.equal(dq.inFlight, 1);

  // Resolve in order -> transcripts delivered in recording order
  dq.pending[0].resolve({ text: 'one' });
  await flush();
  assert.deepEqual(h.transcripts, ['one']);
  assert.equal(dq.pending.length, 2);
  assert.equal(dq.inFlight, 1);
  assert.equal(h.statuses.at(-1).text, '辨識中…（剩 2 段）');

  dq.pending[1].resolve({ text: 'two' });
  await flush();
  assert.deepEqual(h.transcripts, ['one', 'two']);
  assert.equal(dq.pending.length, 3);
  assert.equal(dq.inFlight, 1);

  dq.pending[2].resolve({ text: 'three' });
  await flush();
  assert.deepEqual(h.transcripts, ['one', 'two', 'three']);
  assert.equal(dq.maxConcurrent, 1);
  assert.equal(h.ctrl.pendingCount, 0);
  assert.equal(h.statuses.at(-1), null);
});

test('VV14 VoiceController: failed segment does not block later ones; retry appends at end with notice and works while recording', async () => {
  const dq = makeDeferredQueue();
  const h = makeHarness({ postAudioFn: dq.postAudio });

  // Queue 3 recordings while #1 is held
  for (let i = 0; i < 3; i++) {
    await h.ctrl.toggle();
    h.recorders[i].feedAudio(sampleChunk(1000, 100 + i * 20, -20), 1000);
    await h.ctrl.toggle();
  }
  assert.equal(h.ctrl.pendingCount, 3);

  // #1 succeeds, #2 fails (502), #3 succeeds (not blocked by #2!)
  dq.pending[0].resolve({ text: 'first' });
  await flush();
  dq.pending[1].reject(new ApiError(502, { error: 'bad' }));
  await flush();
  assert.equal(h.ctrl.failedCount, 1);
  assert.equal(h.statuses.at(-1).text, '辨識中…（剩 1 段）　1 段辨識失敗');
  assert.equal(h.statuses.at(-1).retry, true);

  dq.pending[2].resolve({ text: 'third' });
  await flush();
  assert.deepEqual(h.transcripts, ['first', 'third']);
  assert.equal(h.ctrl.pendingCount, 0);
  assert.equal(h.ctrl.failedCount, 1);
  assert.deepEqual(h.statuses.at(-1), { text: '1 段辨識失敗：伺服器錯誤', retry: true, kind: 'error' });

  // Retry while recording is allowed and appends text at the end
  await h.ctrl.toggle();
  assert.equal(h.ctrl.state, 'recording');
  const retryP = h.ctrl.retry();
  assert.equal(h.ctrl.failedCount, 0);
  assert.equal(h.ctrl.pendingCount, 1);
  assert.match(h.statuses.at(-1).text, /背景辨識中 1 段/);

  // Stop recording (empty audio -> no extra segment) then resolve retried segment
  await h.ctrl.toggle();
  dq.pending[3].resolve({ text: 'second' });
  await retryP;
  assert.deepEqual(h.transcripts, ['first', 'third', 'second']);
  assert.deepEqual(h.statuses.at(-1), { text: '重試的文字已加在輸入框最後', retry: false, kind: 'info' });
  h.fireTimeouts();
  assert.equal(h.statuses.at(-1), null);
});

test('VV14 VoiceController: > 20 failed segments drops oldest with notice', async () => {
  const sentWavs = [];
  let shouldFail = true;
  const h = makeHarness({
    postAudioFn: async (wav) => {
      sentWavs.push(wav);
      if (shouldFail) throw new TypeError('network');
      return { text: 'ok' };
    },
  });

  // Fail 22 distinct recordings
  for (let i = 0; i < 22; i++) {
    await h.ctrl.toggle();
    h.recorders[i].feedAudio(sampleChunk(1000, 100 + i * 20, -20), 1000);
    await h.ctrl.toggle();
    await flush();
  }
  assert.equal(h.ctrl.failedCount, MAX_FAILED_SEGMENTS);
  assert.match(h.statuses.at(-1).text, /20 段辨識失敗：網路錯誤/);
  assert.match(h.statuses.at(-1).text, /已略過較舊的失敗段/);

  // Retry sends segments #2..#21 (oldest 2 dropped)
  shouldFail = false;
  await h.ctrl.retry();
  assert.equal(sentWavs.length, 22 + 20);
  for (let k = 0; k < 20; k++) {
    assert.equal(sentWavs[22 + k], sentWavs[2 + k], `retried item ${k} matches original ${2 + k}`);
  }
});

test('VV14 VoiceController: all-422 multi-segment recording shows 沒有偵測到說話; partial 422 does not', async () => {
  const responses = [
    new ApiError(422, { error: 'no_speech' }),
    new ApiError(422, { error: 'no_speech' }),
    { text: 'hello' },
    new ApiError(422, { error: 'no_speech' }),
  ];
  let idx = 0;
  const h = makeHarness({
    postAudioFn: async () => {
      const r = responses[idx++];
      if (r instanceof Error) throw r;
      return r;
    },
  });

  // Recording 1: 60 s voice + 0.5 s pause (segment 1) + 1 s voice + stop (segment 2) -> both 422
  const voiceFrame = sampleChunk(1000, 20, -20);
  const quietFrame = sampleChunk(1000, 20, -70);
  await h.ctrl.toggle();
  for (let i = 0; i < 3000; i++) h.recorders[0].feedAudio(voiceFrame, 1000); // 60 s
  for (let i = 0; i < 25; i++) h.recorders[0].feedAudio(quietFrame, 1000);   // 500 ms pause -> cuts seg 1
  await flush();
  // Seg 1 finished with 422, but recording is still active -> no 沒有偵測到說話 yet
  assert.equal(h.ctrl.state, 'recording');
  h.recorders[0].feedAudio(voiceFrame, 1000);
  await h.ctrl.toggle(); // flushes seg 2 -> 422
  await flush();
  assert.deepEqual(h.statuses.at(-1), { text: '沒有偵測到說話', retry: false, kind: 'info' });
  h.fireTimeouts();
  assert.equal(h.statuses.at(-1), null);

  // Recording 2: 2 segments, first has text, second is 422 -> must NOT show 沒有偵測到說話
  await h.ctrl.toggle();
  for (let i = 0; i < 3000; i++) h.recorders[1].feedAudio(voiceFrame, 1000);
  for (let i = 0; i < 25; i++) h.recorders[1].feedAudio(quietFrame, 1000);
  await flush();
  h.recorders[1].feedAudio(voiceFrame, 1000);
  await h.ctrl.toggle();
  await flush();
  assert.deepEqual(h.transcripts, ['hello']);
  assert.equal(h.statuses.at(-1), null);
});

test('VV14 VoiceController: 401 clears active recording, queue, and failed list and calls onAuthLost once', async () => {
  const dq = makeDeferredQueue();
  const h = makeHarness({ postAudioFn: dq.postAudio });

  // 1 failed segment in failed list
  await h.ctrl.toggle();
  h.recorders[0].feedAudio(sampleChunk(1000, 100, -20), 1000);
  await h.ctrl.toggle();
  dq.pending[0].reject(new ApiError(502, { error: 'bad' }));
  await flush();
  assert.equal(h.ctrl.failedCount, 1);

  // 2 queued segments (1 in flight + 1 waiting) + 1 active recording
  await h.ctrl.toggle();
  h.recorders[1].feedAudio(sampleChunk(1000, 100, -20), 1000);
  await h.ctrl.toggle();
  await h.ctrl.toggle();
  h.recorders[2].feedAudio(sampleChunk(1000, 100, -20), 1000);
  await h.ctrl.toggle();
  await h.ctrl.toggle(); // active recording
  assert.equal(h.ctrl.state, 'recording');
  assert.equal(h.ctrl.pendingCount, 2);
  assert.equal(h.ctrl.failedCount, 1);

  // In-flight segment receives 401
  dq.pending[1].reject(new ApiError(401, { error: 'unauth' }));
  await flush();

  assert.equal(h.authLost, 1);
  assert.equal(h.ctrl.state, 'idle');
  assert.equal(h.recorders[3].aborted, true);
  assert.equal(h.ctrl.pendingCount, 0);
  assert.equal(h.ctrl.failedCount, 0);
  assert.equal(dq.pending.length, 2, 'queued segment must never be sent after 401');
  assert.equal(h.statuses.at(-1), null);
});

test('VV14 VoiceController: reset() aborts in-flight request and clears queue, failed list, and active recording', async () => {
  const dq = makeDeferredQueue();
  const h = makeHarness({ postAudioFn: dq.postAudio });

  // 1 failed segment
  await h.ctrl.toggle();
  h.recorders[0].feedAudio(sampleChunk(1000, 100, -20), 1000);
  await h.ctrl.toggle();
  dq.pending[0].reject(new ApiError(502, { error: 'bad' }));
  await flush();
  assert.equal(h.ctrl.failedCount, 1);

  // 1 in-flight + 1 queued + 1 active recording
  await h.ctrl.toggle();
  h.recorders[1].feedAudio(sampleChunk(1000, 100, -20), 1000);
  await h.ctrl.toggle();
  await h.ctrl.toggle();
  h.recorders[2].feedAudio(sampleChunk(1000, 100, -20), 1000);
  await h.ctrl.toggle();
  await h.ctrl.toggle();

  const inFlightSignal = dq.pending[1].signal;
  assert.equal(inFlightSignal.aborted, false);
  assert.equal(h.ctrl.pendingCount, 2);
  assert.equal(h.ctrl.failedCount, 1);
  assert.equal(h.ctrl.state, 'recording');

  h.ctrl.reset();
  await flush();

  assert.equal(inFlightSignal.aborted, true);
  assert.equal(h.recorders[3].aborted, true);
  assert.equal(h.ctrl.state, 'idle');
  assert.equal(h.ctrl.pendingCount, 0);
  assert.equal(h.ctrl.failedCount, 0);
  assert.equal(h.intervalCount, 0);
  assert.equal(dq.pending.length, 2, 'queued upload must not start after reset');
  assert.equal(h.statuses.at(-1), null);
});

test('VV14 VoiceController: mid-recording sensitivity change binds each segment to sensitivity at cut time', async () => {
  const storage = fakeStorage({ [SENS_STORAGE_KEY]: 'normal' });
  const sentSens = [];
  const h = makeHarness({
    storage,
    postAudioFn: async (_wav, _signal, sens) => {
      sentSens.push(sens);
      return { text: sens };
    },
  });

  const voiceFrame = sampleChunk(1000, 20, -20);
  const quietFrame = sampleChunk(1000, 20, -70);
  await h.ctrl.toggle();
  for (let i = 0; i < 3000; i++) h.recorders[0].feedAudio(voiceFrame, 1000);
  for (let i = 0; i < 25; i++) h.recorders[0].feedAudio(quietFrame, 1000); // cuts seg 1 at 'normal'
  h.ctrl.cycleSensitivity(); // normal -> low
  h.recorders[0].feedAudio(voiceFrame, 1000);
  await h.ctrl.toggle(); // flushes seg 2 at 'low'
  await flush();

  assert.deepEqual(sentSens, ['normal', 'low']);
  assert.deepEqual(h.transcripts, ['normal', 'low']);
});

// ---- Review corrections: drain loop, mic error, Segmenter chunk accounting ---

function abortErr() {
  const e = new Error('The operation was aborted.');
  e.name = 'AbortError';
  return e;
}

test('VV14 fix(a) VoiceController: browser-initiated AbortError (not reset) fails that segment, queue continues, status not stuck', async () => {
  const dq = makeDeferredQueue();
  const h = makeHarness({ postAudioFn: dq.postAudio });

  for (let i = 0; i < 2; i++) {
    await h.ctrl.toggle();
    h.recorders[i].feedAudio(sampleChunk(1000, 100, -20), 1000);
    await h.ctrl.toggle();
  }
  assert.equal(h.ctrl.pendingCount, 2);
  assert.equal(dq.pending.length, 1);
  assert.equal(dq.pending[0].signal.aborted, false, 'abort is not caused by reset');

  dq.pending[0].reject(abortErr());
  await flush();

  // Segment 1 goes to the failed list (retry offered); segment 2 is still uploaded.
  assert.equal(h.ctrl.failedCount, 1, 'aborted segment must be kept for retry');
  assert.equal(dq.pending.length, 2, 'next queued segment must start uploading');
  assert.equal(h.statuses.at(-1).text, '辨識中…（剩 1 段）　1 段辨識失敗');
  assert.equal(h.statuses.at(-1).retry, true);

  dq.pending[1].resolve({ text: 'second' });
  await flush();
  assert.deepEqual(h.transcripts, ['second']);
  assert.equal(h.ctrl.pendingCount, 0);
  assert.equal(h.ctrl.failedCount, 1);
  assert.deepEqual(h.statuses.at(-1), { text: '1 段辨識失敗：網路錯誤', retry: true, kind: 'error' });
  assert.equal(h.ctrl._recordings.size, 0, 'recording bookkeeping completes (no leak)');
  assert.equal(h.ctrl._drainPromise, null, 'drain promise cleared when loop exits');

  // Retry re-sends the same segment and a later drain works normally.
  const retryP = h.ctrl.retry();
  dq.pending[2].resolve({ text: 'first' });
  await retryP;
  assert.deepEqual(h.transcripts, ['second', 'first']);
  assert.equal(h.ctrl.failedCount, 0);
});

test('VV14 fix(b) VoiceController: reset() mid-upload then new recording uploads before aborted promise settles -> only new transcript, no stale status', async () => {
  // Manual deferred postAudio that does NOT auto-reject on abort, so the aborted promise settles late.
  const pending = [];
  const postAudioFn = (wav, signal) => new Promise((resolve, reject) => {
    pending.push({ signal, resolve, reject });
  });
  const h = makeHarness({ postAudioFn });

  await h.ctrl.toggle();
  h.recorders[0].feedAudio(sampleChunk(1000, 100, -20), 1000);
  await h.ctrl.toggle();
  assert.equal(pending.length, 1);

  h.ctrl.reset();
  assert.equal(pending[0].signal.aborted, true);
  assert.equal(h.statuses.at(-1), null);

  // New recording whose segment uploads while the old request is still unsettled.
  await h.ctrl.toggle();
  h.recorders[1].feedAudio(sampleChunk(1000, 100, -20), 1000);
  await h.ctrl.toggle();
  assert.equal(pending.length, 2, 'new session upload starts immediately');
  pending[1].resolve({ text: 'new' });
  await flush();
  assert.deepEqual(h.transcripts, ['new']);
  assert.equal(h.statuses.at(-1), null);
  assert.equal(h.ctrl._drainPromise, null);

  // Old promise settles late (abort rejection) -> no stale status, transcript, or failure.
  const before = h.statuses.length;
  pending[0].reject(abortErr());
  await flush();
  assert.deepEqual(h.transcripts, ['new']);
  assert.equal(h.ctrl.failedCount, 0);
  assert.equal(h.ctrl.pendingCount, 0);
  assert.equal(h.statuses.length, before, 'late settle of aborted request emits no status');
  assert.equal(h.statuses.at(-1), null);

  // Same with a late *resolve* carrying text from a previous session.
  await h.ctrl.toggle();
  h.recorders[2].feedAudio(sampleChunk(1000, 100, -20), 1000);
  await h.ctrl.toggle();
  assert.equal(pending.length, 3);
  h.ctrl.reset();
  await h.ctrl.toggle();
  h.recorders[3].feedAudio(sampleChunk(1000, 100, -20), 1000);
  await h.ctrl.toggle();
  assert.equal(pending.length, 4);
  pending[3].resolve({ text: 'new2' });
  await flush();
  pending[2].resolve({ text: 'stale' });
  await flush();
  assert.deepEqual(h.transcripts, ['new', 'new2']);
  assert.equal(h.statuses.at(-1), null);
});

test('VV14 fix(c) VoiceController: retry() clears a previous microphone error so it does not reappear after the retry notice hides', async () => {
  let attempt = 0;
  const h = makeHarness({
    postAudioFn: async () => {
      attempt++;
      if (attempt === 1) throw new ApiError(502, { error: 'bad' });
      return { text: 'again' };
    },
  });

  // Segment fails -> failed list.
  await h.ctrl.toggle();
  h.recorders[0].feedAudio(sampleChunk(1000, 100, -20), 1000);
  await h.ctrl.toggle();
  await flush();
  assert.equal(h.ctrl.failedCount, 1);

  // Next start fails -> microphone error flag set (hidden behind the failure notice).
  h.setStartError(new Error('NotAllowedError'));
  await h.ctrl.toggle();
  assert.equal(h.ctrl.state, 'idle');
  assert.equal(h.ctrl._micError, true);

  // Retry succeeds; notice shows, then hides -> must be clean, not 無法使用麥克風.
  await h.ctrl.retry();
  assert.deepEqual(h.statuses.at(-1), { text: '重試的文字已加在輸入框最後', retry: false, kind: 'info' });
  assert.deepEqual(h.transcripts, ['again']);
  h.fireTimeouts();
  assert.equal(h.statuses.at(-1), null);
  assert.ok(!h.statuses.slice(-3).some((st) => st && st.text === '無法使用麥克風'));
});

test('VV12 fix(d) Segmenter: many small 128-sample chunks (>10k) keep exact sample concatenation across mid-chunk cuts', () => {
  const rate = 48000;
  const chunkLen = 128;
  const totalSamples = 150 * rate; // 150 s -> 56 250 chunks
  const input = new Float32Array(totalSamples);
  for (let i = 0; i < totalSamples; i++) {
    const tMs = (i * 1000) / rate;
    let amp = 0.2;
    // Two 600 ms pauses -> cuts around 62.5 s and ~124.5 s (both fall inside a chunk, 960 % 128 != 0).
    if ((tMs >= 62000 && tMs < 62600) || (tMs >= 124000 && tMs < 124600)) amp = 0.0001;
    input[i] = amp * (0.95 + 0.1 * ((i % 17) / 16));
  }

  let now = 0;
  const tracker = new SilenceTracker({ now: () => now, sampleRate: rate });
  const seg = new Segmenter();
  const segments = [];
  let chunkCount = 0;
  for (let pos = 0; pos < totalSamples; pos += chunkLen) {
    const slice = input.subarray(pos, Math.min(pos + chunkLen, totalSamples));
    now = Math.round(((pos + slice.length) * 1000) / rate);
    const frames = [];
    tracker.feed(slice, rate, (db, quiet, endInChunk) => frames.push({ db, quiet, endInChunk }));
    for (const s of seg.feed(slice, rate, frames)) segments.push(s);
    chunkCount++;
  }
  assert.ok(chunkCount > 10000);
  const tail = seg.flush();
  assert.ok(tail);
  segments.push(tail);
  assert.equal(segments.length, 3, 'two pause cuts + final flush');
  assert.ok(segSampleCount(segments[0]) > 10000 * 128 / 2, 'first segment spans many small chunks');
  assert.equal(seg.sampleCount, 0);

  let off = 0;
  for (const s of segments) {
    for (const c of s.chunks) {
      for (let j = 0; j < c.length; j++) {
        if (c[j] !== input[off + j]) assert.fail(`sample mismatch at index ${off + j}`);
      }
      off += c.length;
    }
  }
  assert.equal(off, totalSamples);
});
