import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ApiError, VOICE_TIMEOUT_MS, postAudio } from '../static/api.mjs';
import {
  MAX_RECORD_MS,
  NO_SPEECH_HIDE_MS,
  SILENCE_STOP_MS,
  SilenceTracker,
  VoiceController,
  appendText,
  createBrowserRecorder,
  downsampleTo16k,
  encodeWav,
  formatDuration,
  rmsDb,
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

// ---- rmsDb & SilenceTracker ------------------------------------------------

test('rmsDb computes expected dBFS values', () => {
  assert.equal(rmsDb(new Float32Array(128)), -120);
  assert.ok(Math.abs(rmsDb(new Float32Array([1, -1, 1, -1])) - 0) < 1e-6);
  // 0.01 -> -40 dBFS (>= -42); 0.005 -> -46.02 dBFS (< -42)
  assert.ok(rmsDb(new Float32Array([0.01, -0.01])) >= -42);
  assert.ok(rmsDb(new Float32Array([0.005, -0.005])) < -42);
});

test('SilenceTracker: no stop at 29.999 s silence, silence at 30 s, voice resets, max at 120 s', () => {
  let now = 1000;
  const tracker = new SilenceTracker({ now: () => now });
  const quiet = new Float32Array(128).fill(0.001); // -60 dBFS
  const voice = new Float32Array(128).fill(0.05);  // -26 dBFS

  // 29.999 s of silence -> no stop
  now = 1000 + SILENCE_STOP_MS - 1;
  assert.equal(tracker.feed(quiet), false);
  assert.equal(tracker.check(), null);

  // 30.000 s of silence -> 'silence'
  now = 1000 + SILENCE_STOP_MS;
  assert.equal(tracker.check(), 'silence');

  // Reset and verify voice resets the 30 s window.
  now = 10000;
  tracker.reset();
  now = 10000 + 25000;
  assert.equal(tracker.feed(voice), true);
  assert.equal(tracker.check(), null);

  // 29.999 s after voice -> still null
  now = 35000 + SILENCE_STOP_MS - 1;
  assert.equal(tracker.check(), null);

  // 30.000 s after voice -> 'silence'
  now = 35000 + SILENCE_STOP_MS;
  assert.equal(tracker.check(), 'silence');

  // Continuous voice still stops at 120 s with 'max'.
  now = 0;
  tracker.reset();
  for (let t = 5000; t < MAX_RECORD_MS; t += 5000) {
    now = t;
    assert.equal(tracker.feed(voice), true);
    assert.equal(tracker.check(), null);
  }
  now = MAX_RECORD_MS - 1;
  assert.equal(tracker.feed(voice), true);
  assert.equal(tracker.check(), null);

  now = MAX_RECORD_MS;
  assert.equal(tracker.feed(voice), true);
  assert.equal(tracker.check(), 'max');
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

function makeHarness({ postAudioFn, startError = null } = {}) {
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
  let wavSeq = 0;

  const recorderFactory = ({ onAudio, onTrackEnded }) => {
    const wav = new Uint8Array([0x52, 0x49, 0x46, 0x46, ++wavSeq]);
    const rec = {
      wav,
      started: false,
      stopped: false,
      aborted: false,
      onAudio,
      onTrackEnded,
      async start() {
        if (startError) throw startError;
        this.started = true;
      },
      async stop() {
        this.stopped = true;
        return this.wav;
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

test('VoiceController: success appends via appendText and returns to idle', async () => {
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
  assert.equal(h.statuses.at(-1).text, '● 錄音中 0:00（30 秒無聲自動停止）');

  await h.ctrl.toggle();
  assert.equal(h.ctrl.state, 'idle');
  assert.equal(uploaded.length, 1);
  assert.equal(compose, 'git status');
  assert.equal(h.ctrl.hasKeptWav, false);
  assert.equal(h.statuses.at(-1), null);
  assert.deepEqual(h.states, ['recording', 'busy', 'idle']);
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
  await h.ctrl.toggle();

  assert.equal(h.ctrl.state, 'idle');
  assert.equal(h.ctrl.hasKeptWav, false);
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

test('VoiceController: failure keeps WAV and retry resends the exact same bytes', async () => {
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
  await h.ctrl.toggle();

  assert.equal(h.ctrl.state, 'idle');
  assert.equal(h.ctrl.hasKeptWav, true);
  assert.deepEqual(h.statuses.at(-1), { text: '辨識失敗：額度已用完', retry: true, kind: 'error' });

  await h.ctrl.retry();
  assert.equal(sent.length, 2);
  assert.equal(sent[0], sent[1], 'retry must resend the exact same WAV object/bytes');
  assert.deepEqual(sent[0], h.recorders[0].wav);
  assert.equal(h.ctrl.state, 'idle');
  assert.equal(h.ctrl.hasKeptWav, false);
  assert.deepEqual(h.transcripts, ['重試成功']);
  assert.equal(h.statuses.at(-1), null);
});

test('VoiceController: new recording replaces kept WAV', async () => {
  const sent = [];
  const h = makeHarness({
    postAudioFn: async (wav) => {
      sent.push(wav);
      throw new ApiError(502, { error: 'failed' });
    },
  });

  // First recording fails -> WAV #1 kept.
  await h.ctrl.toggle();
  await h.ctrl.toggle();
  assert.equal(h.ctrl.hasKeptWav, true);
  assert.equal(sent[0], h.recorders[0].wav);

  // Starting a second recording immediately clears kept WAV and replaces it on failure.
  await h.ctrl.toggle();
  assert.equal(h.ctrl.hasKeptWav, false);
  await h.ctrl.toggle();
  assert.equal(h.ctrl.hasKeptWav, true);
  assert.equal(sent[1], h.recorders[1].wav);
  assert.notEqual(sent[0], sent[1]);

  // Retry now sends WAV #2, not WAV #1.
  await h.ctrl.retry();
  assert.equal(sent.length, 3);
  assert.equal(sent[2], h.recorders[1].wav);
});

test('VoiceController: logout/reset discards kept WAV and aborts in-flight request', async () => {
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
  const uploadPromise = h.ctrl.toggle();
  // Let stop() finish so postAudio is in-flight.
  await Promise.resolve();
  assert.equal(h.ctrl.state, 'busy');
  assert.ok(capturedSignal);
  assert.equal(capturedSignal.aborted, false);

  // Busy ignores clicks.
  await h.ctrl.toggle();
  assert.equal(h.recorders.length, 1);
  assert.equal(h.ctrl.state, 'busy');

  // Logout/reset aborts in-flight request and returns to idle.
  h.ctrl.reset();
  assert.equal(capturedSignal.aborted, true);
  assert.equal(h.ctrl.state, 'idle');
  assert.equal(h.ctrl.hasKeptWav, false);
  assert.equal(h.statuses.at(-1), null);
  await uploadPromise;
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

test('VoiceController: 401 hands off to onAuthLost and discards WAV', async () => {
  const h = makeHarness({
    postAudioFn: async () => {
      throw new ApiError(401, { error: 'unauthorized' });
    },
  });

  await h.ctrl.toggle();
  await h.ctrl.toggle();
  assert.equal(h.authLost, 1);
  assert.equal(h.ctrl.hasKeptWav, false);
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

  h.setNow(12000);
  h.tickIntervals();
  assert.equal(h.statuses.at(-1).text, '● 錄音中 0:12（30 秒無聲自動停止）');
  assert.equal(h.ctrl.state, 'recording');

  h.setNow(30000);
  h.tickIntervals();
  // Flush microtasks for async stop -> upload -> idle.
  for (let i = 0; i < 6; i++) await Promise.resolve();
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

  h.recorders[0].onTrackEnded();
  for (let i = 0; i < 6; i++) await Promise.resolve();
  assert.equal(uploaded, 1);
  assert.equal(h.ctrl.state, 'idle');
  assert.deepEqual(h.transcripts, ['背景中斷']);
});

test('VoiceController + createBrowserRecorder: track already ended at registration proceeds as normal stop', async () => {
  const origAudioContext = globalThis.AudioContext;
  const origAudioWorkletNode = globalThis.AudioWorkletNode;
  const origNavigatorDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator');

  let ctxClosed = false;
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
    for (let i = 0; i < 10; i++) await Promise.resolve();

    assert.equal(ctrl.state, 'idle');
    assert.deepEqual(states, ['recording', 'busy', 'idle']);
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
  const uploaded = [];
  const states = [];
  const transcripts = [];
  const ctrl = new VoiceController({
    recorderFactory: ({ onTrackEnded }) => ({
      async start() {
        onTrackEnded();
      },
      async stop() {
        return new Uint8Array([0x52, 0x49, 0x46, 0x46]);
      },
      abort() {},
    }),
    postAudio: async (wav) => {
      uploaded.push(wav);
      return { text: '啟動中結束' };
    },
    setIntervalFn: () => 1,
    clearIntervalFn: () => {},
    setTimeoutFn: () => 1,
    clearTimeoutFn: () => {},
    onState: (s) => states.push(s),
    onTranscript: (t) => transcripts.push(t),
  });

  await ctrl.toggle();
  for (let i = 0; i < 10; i++) await Promise.resolve();

  assert.equal(ctrl.state, 'idle');
  assert.deepEqual(states, ['recording', 'busy', 'idle']);
  assert.equal(uploaded.length, 1);
  assert.deepEqual(transcripts, ['啟動中結束']);
});
