// Voice dictation: downsampling, WAV encoding, silence tracking, state machine,
// and a thin Web Audio (AudioWorklet) recorder wrapper.

import { ApiError, isAuthError } from './api.mjs';

export const TARGET_SAMPLE_RATE = 16000;
export const FRAME_MS = 20;
export const BACKGROUND_WINDOW_MS = 10000;
export const VOICE_RUN_FRAMES = 2;
export const SENS_STORAGE_KEY = 'wt.voice.sens';
export const SENS_ORDER = ['high', 'normal', 'low'];
export const SENS_PARAMS = {
  high: { label: '高', minThresh: -50, margin: 6, floorCap: -40 },
  normal: { label: '中', minThresh: -42, margin: 10, floorCap: -35 },
  low: { label: '低', minThresh: -32, margin: 10, floorCap: -30 },
};
export const SILENCE_STOP_MS = 30000;
export const MAX_RECORD_MS = 120000;
export const NO_SPEECH_HIDE_MS = 3000;

function floatToInt16(v) {
  if (v >= 1) return 0x7fff;
  if (v <= -1) return -0x8000;
  if (Number.isNaN(v)) return 0;
  return v < 0 ? Math.round(v * 0x8000) : Math.round(v * 0x7fff);
}

// Downsample an array of Float32Array chunks from inRate to 16 kHz mono Int16Array
// using interval averaging and clamping to [-1, 1].
export function downsampleTo16k(chunks, inRate) {
  if (!Array.isArray(chunks) || !(inRate > 0)) return new Int16Array(0);
  let totalLen = 0;
  for (const c of chunks) totalLen += c.length;
  if (totalLen === 0) return new Int16Array(0);

  const outRate = TARGET_SAMPLE_RATE;
  const outLen = Math.floor((totalLen * outRate) / inRate);
  const out = new Int16Array(outLen);
  let ci = 0;
  let cStart = 0;

  function sampleAt(idx) {
    while (ci < chunks.length && idx >= cStart + chunks[ci].length) {
      cStart += chunks[ci].length;
      ci++;
    }
    if (ci >= chunks.length) return 0;
    return chunks[ci][idx - cStart];
  }

  for (let i = 0; i < outLen; i++) {
    const start = Math.floor((i * inRate) / outRate);
    const end = Math.floor(((i + 1) * inRate) / outRate);
    if (end <= start) {
      out[i] = floatToInt16(sampleAt(Math.min(start, totalLen - 1)));
    } else {
      let sum = 0;
      for (let j = start; j < end; j++) sum += sampleAt(j);
      out[i] = floatToInt16(sum / (end - start));
    }
  }
  return out;
}

function writeAscii(view, offset, str) {
  for (let i = 0; i < str.length; i++) view.setUint8(offset + i, str.charCodeAt(i));
}

// Encode a 16 kHz mono 16-bit PCM Int16Array into a 44-byte-header RIFF/WAVE ArrayBuffer.
export function encodeWav(int16) {
  const len = int16 ? int16.length : 0;
  const dataBytes = len * 2;
  const buf = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buf);

  writeAscii(view, 0, 'RIFF');
  view.setUint32(4, 36 + dataBytes, true);
  writeAscii(view, 8, 'WAVE');
  writeAscii(view, 12, 'fmt ');
  view.setUint32(16, 16, true); // PCM fmt chunk size
  view.setUint16(20, 1, true); // PCM format
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, TARGET_SAMPLE_RATE, true);
  view.setUint32(28, TARGET_SAMPLE_RATE * 2, true); // byte rate
  view.setUint16(32, 2, true); // block align
  view.setUint16(34, 16, true); // bits per sample
  writeAscii(view, 36, 'data');
  view.setUint32(40, dataBytes, true);

  for (let i = 0; i < len; i++) {
    view.setInt16(44 + i * 2, int16[i], true);
  }
  return buf;
}

// Compute block RMS in dBFS (floored at 1e-6 -> -120 dBFS).
export function rmsDb(samples) {
  if (!samples || samples.length === 0) return -120;
  let sum = 0;
  for (let i = 0; i < samples.length; i++) {
    const s = samples[i];
    sum += s * s;
  }
  const rms = Math.sqrt(sum / samples.length);
  return 20 * Math.log10(Math.max(rms, 1e-6));
}

export function normalizeSens(v) {
  return typeof v === 'string' && Object.prototype.hasOwnProperty.call(SENS_PARAMS, v)
    ? v : 'normal';
}

export function nextSens(v) {
  const i = SENS_ORDER.indexOf(normalizeSens(v));
  return SENS_ORDER[(i + 1) % SENS_ORDER.length];
}

export function sensLabel(v) {
  return SENS_PARAMS[normalizeSens(v)].label;
}

export function voiceTranscribeUrl(sens) {
  return `/api/voice/transcribe?sens=${encodeURIComponent(normalizeSens(sens))}`;
}

function defaultStorage() {
  try { return globalThis.localStorage || null; } catch { return null; }
}

// Read / write persisted sensitivity. Never throws; failures fall back to 'normal'.
export function loadSensitivity(storage) {
  try {
    const st = storage === undefined ? defaultStorage() : storage;
    if (!st) return 'normal';
    return normalizeSens(st.getItem(SENS_STORAGE_KEY));
  } catch {
    return 'normal';
  }
}

export function saveSensitivity(storage, sens) {
  try {
    const st = storage === undefined ? defaultStorage() : storage;
    if (st) st.setItem(SENS_STORAGE_KEY, normalizeSens(sens));
  } catch { /* ignore */ }
}

// Percentile (linear interpolation) of an ascending-sorted array.
function percentileSorted(sorted, p) {
  const n = sorted.length;
  if (n === 0) return -120;
  const pos = (p / 100) * (n - 1);
  const lo = Math.floor(pos);
  const hi = Math.min(lo + 1, n - 1);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

// Adaptive voice-activity / silence detector (design §9.1, §9.3).
// 20 ms frames; background = 10th percentile of the last 10 s of frame dBFS;
// thresh = max(minThresh, min(background, floorCap) + margin);
// >= 2 consecutive frames >= thresh count as voice. Start counts as voice.
export class SilenceTracker {
  constructor({
    now = () => Date.now(),
    sampleRate = 48000,
    sensitivity = 'normal',
    silenceMs = SILENCE_STOP_MS,
    maxMs = MAX_RECORD_MS,
  } = {}) {
    this._now = now;
    this._silenceMs = silenceMs;
    this._maxMs = maxMs;
    this._sens = normalizeSens(sensitivity);
    this._ringSize = Math.round(BACKGROUND_WINDOW_MS / FRAME_MS);
    this._ring = new Float64Array(this._ringSize);
    this._ringCount = 0;
    this._ringHead = 0;
    this._setRate(sampleRate);
    this._run = 0;
    this.lastThreshDb = null;
    this.reset();
  }

  _setRate(rate) {
    this._rate = rate > 0 ? rate : 48000;
    this._frameLen = Math.max(1, Math.round((this._rate * FRAME_MS) / 1000));
    this._sumSq = 0;
    this._n = 0;
  }

  get sensitivity() {
    return this._sens;
  }

  // Applies immediately to the next frame; does not touch lastVoiceAt.
  setSensitivity(s) {
    this._sens = normalizeSens(s);
  }

  reset() {
    const t = this._now();
    this.startedAt = t;
    this.lastVoiceAt = t;
    this._ringCount = 0;
    this._ringHead = 0;
    this._run = 0;
    this._sumSq = 0;
    this._n = 0;
  }

  // Current threshold (dBFS) for the current sensitivity and background window.
  thresholdDb() {
    const p = SENS_PARAMS[this._sens];
    if (this._ringCount === 0) return p.minThresh;
    const sorted = Array.from(this._ring.subarray(0, this._ringCount)).sort((x, y) => x - y);
    const bg = percentileSorted(sorted, 10);
    return Math.max(p.minThresh, Math.min(bg, p.floorCap) + p.margin);
  }

  _pushFrame(db) {
    this._ring[this._ringHead] = db;
    this._ringHead = (this._ringHead + 1) % this._ringSize;
    if (this._ringCount < this._ringSize) this._ringCount++;
  }

  // Feed one Float32Array chunk; sampleRate optional (AudioContext rate).
  // Returns true if this chunk completed a voiced frame run.
  feed(samples, sampleRate) {
    if (!samples || samples.length === 0) return false;
    if (sampleRate > 0 && sampleRate !== this._rate) this._setRate(sampleRate);
    let voiced = false;
    for (let i = 0; i < samples.length; i++) {
      const v = samples[i];
      this._sumSq += v * v;
      if (++this._n < this._frameLen) continue;
      const db = 10 * Math.log10(Math.max(this._sumSq / this._n, 1e-12));
      this._sumSq = 0;
      this._n = 0;
      this._pushFrame(db);
      const thresh = this.thresholdDb();
      this.lastThreshDb = thresh;
      if (db >= thresh) {
        this._run++;
        if (this._run >= VOICE_RUN_FRAMES) {
          this.lastVoiceAt = this._now();
          voiced = true;
        }
      } else {
        this._run = 0;
      }
    }
    return voiced;
  }

  elapsedMs(now = this._now()) {
    return Math.max(0, now - this.startedAt);
  }

  // Seconds left before auto stop: ceil(30 - silence seconds), never below 0.
  remainingSilenceSec(now = this._now()) {
    const left = this._silenceMs - (now - this.lastVoiceAt);
    return Math.max(0, Math.ceil(left / 1000));
  }

  // 'max' at maxMs since start, 'silence' when silence >= silenceMs, else null.
  shouldStop(now = this._now()) {
    if (now - this.startedAt >= this._maxMs) return 'max';
    if (now - this.lastVoiceAt >= this._silenceMs) return 'silence';
    return null;
  }
}

const ASCII_ALNUM = /^[A-Za-z0-9]$/;

// Append transcript to existing compose text. Adds a single space only when existing
// is non-empty and both boundary characters are ASCII alphanumerics.
export function appendText(existing, text) {
  if (!text) return existing || '';
  if (!existing) return text;
  const last = existing[existing.length - 1];
  const first = text[0];
  if (ASCII_ALNUM.test(last) && ASCII_ALNUM.test(first)) {
    return `${existing} ${text}`;
  }
  return existing + text;
}

export function formatDuration(ms) {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

export function errorReason(err) {
  if (err instanceof ApiError) {
    if (err.status === 429) return '額度已用完';
    if (err.status === 413) return '音檔過大';
    if (err.status === 400) return '音檔格式錯誤';
    if (err.status === 504) return '伺服器逾時';
    if (err.status === 502) return '伺服器錯誤';
    return `HTTP ${err.status}`;
  }
  if (err instanceof TypeError && err.message === 'request timeout') return '請求逾時';
  return '網路錯誤';
}

export function voiceSupported(me) {
  return Boolean(
    me && me.voice === true
    && typeof navigator !== 'undefined'
    && navigator.mediaDevices
    && typeof navigator.mediaDevices.getUserMedia === 'function'
    && typeof window !== 'undefined'
    && typeof window.AudioWorkletNode === 'function'
  );
}

// Thin Web Audio recorder wrapper.
// MUST be called synchronously inside the click handler before the first await
// so AudioContext creation and resume() happen within the user gesture (iOS WebKit).
export function createBrowserRecorder({ onAudio, onTrackEnded } = {}) {
  const AudioCtx = globalThis.AudioContext || globalThis.webkitAudioContext;
  const ctx = new AudioCtx();
  try {
    const p = ctx.resume();
    if (p && typeof p.catch === 'function') p.catch(() => {});
  } catch { /* ignore */ }

  let stream = null;
  let source = null;
  let node = null;
  let chunks = [];
  let aborted = false;
  let ctxClosed = false;
  let trackListeners = [];

  function cleanup() {
    aborted = true;
    for (const { track, fn } of trackListeners) {
      try { track.removeEventListener('ended', fn); } catch { /* ignore */ }
    }
    trackListeners = [];
    if (node) {
      try { node.port.onmessage = null; } catch { /* ignore */ }
      try { node.disconnect(); } catch { /* ignore */ }
      node = null;
    }
    if (source) {
      try { source.disconnect(); } catch { /* ignore */ }
      source = null;
    }
    if (stream) {
      for (const track of stream.getTracks()) {
        try { track.stop(); } catch { /* ignore */ }
      }
      stream = null;
    }
    if (!ctxClosed) {
      ctxClosed = true;
      try {
        const p = ctx.close();
        if (p && typeof p.catch === 'function') p.catch(() => {});
      } catch { /* ignore */ }
    }
  }

  return {
    async start() {
      try {
        const s = await navigator.mediaDevices.getUserMedia({
          audio: {
            channelCount: 1,
            echoCancellation: true,
            noiseSuppression: true,
            autoGainControl: true,
          },
        });
        if (aborted) {
          for (const track of s.getTracks()) {
            try { track.stop(); } catch { /* ignore */ }
          }
          cleanup();
          return;
        }
        stream = s;
        await ctx.audioWorklet.addModule('/rec-worklet.js');
        if (aborted) {
          cleanup();
          return;
        }
        if (ctx.state === 'suspended') {
          try { await ctx.resume(); } catch { /* ignore */ }
        }
        source = ctx.createMediaStreamSource(stream);
        node = new AudioWorkletNode(ctx, 'wt-rec', {
          numberOfInputs: 1,
          numberOfOutputs: 1,
          channelCount: 1,
        });
        node.port.onmessage = (e) => {
          if (aborted) return;
          const samples = e.data instanceof Float32Array ? e.data : new Float32Array(e.data);
          chunks.push(samples);
          if (onAudio) onAudio(samples, ctx.sampleRate);
        };
        source.connect(node);
        node.connect(ctx.destination);
        for (const track of stream.getAudioTracks()) {
          const fn = () => {
            if (!aborted && onTrackEnded) onTrackEnded();
          };
          track.addEventListener('ended', fn, { once: true });
          trackListeners.push({ track, fn });
          if (track.readyState === 'ended') {
            queueMicrotask(() => queueMicrotask(fn));
            break;
          }
        }
      } catch (err) {
        cleanup();
        throw err;
      }
    },

    async stop() {
      const inRate = ctx.sampleRate || 48000;
      const recorded = chunks;
      chunks = [];
      cleanup();
      const pcm = downsampleTo16k(recorded, inRate);
      const buf = encodeWav(pcm);
      return new Blob([buf], { type: 'audio/wav' });
    },

    abort() {
      chunks = [];
      cleanup();
    },
  };
}

export class VoiceController {
  constructor({
    recorderFactory = createBrowserRecorder,
    postAudio,
    now = () => Date.now(),
    setIntervalFn = (fn, ms) => setInterval(fn, ms),
    clearIntervalFn = (id) => clearInterval(id),
    setTimeoutFn = (fn, ms) => setTimeout(fn, ms),
    clearTimeoutFn = (id) => clearTimeout(id),
    onState = () => {},
    onStatus = () => {},
    onTranscript = () => {},
    onAuthLost = () => {},
    storage,
  } = {}) {
    this._storage = storage;
    this._sens = 'normal';
    this._recorderFactory = recorderFactory;
    this._postAudio = postAudio;
    this._now = now;
    this._setInterval = setIntervalFn;
    this._clearInterval = clearIntervalFn;
    this._setTimeout = setTimeoutFn;
    this._clearTimeout = clearTimeoutFn;
    this._onState = onState;
    this._onStatus = onStatus;
    this._onTranscript = onTranscript;
    this._onAuthLost = onAuthLost;

    this.state = 'idle';
    this._starting = false;
    this._gen = 0;
    this._recorder = null;
    this._tracker = null;
    this._tickTimer = null;
    this._hideTimer = null;
    this._abortCtrl = null;
    this._keptWav = null;
    this._keptSens = 'normal';
  }

  get sensitivity() {
    return this._sens;
  }

  get hasKeptWav() {
    return this._keptWav !== null;
  }

  _setState(next) {
    this.state = next;
    this._onState(next);
  }

  _clearTick() {
    if (this._tickTimer !== null) {
      this._clearInterval(this._tickTimer);
      this._tickTimer = null;
    }
  }

  _clearHideTimer() {
    if (this._hideTimer !== null) {
      this._clearTimeout(this._hideTimer);
      this._hideTimer = null;
    }
  }

  _showStatus(status) {
    this._clearHideTimer();
    this._onStatus(status);
  }

  _hideStatus() {
    this._clearHideTimer();
    this._onStatus(null);
  }

  _showNoSpeech(gen) {
    this._showStatus({ text: '沒有偵測到說話', retry: false, kind: 'info' });
    this._hideTimer = this._setTimeout(() => {
      this._hideTimer = null;
      if (this._gen === gen && this.state === 'idle') {
        this._onStatus(null);
      }
    }, NO_SPEECH_HIDE_MS);
  }

  toggle() {
    if (this.state === 'busy' || this._starting) return Promise.resolve();
    if (this.state === 'idle') return this._start();
    if (this.state === 'recording') return this._stopAndUpload(this._gen);
    return Promise.resolve();
  }

  _start() {
    const gen = ++this._gen;
    this._starting = true;
    this._keptWav = null;
    this._sens = loadSensitivity(this._storage);
    this._clearTick();
    this._hideStatus();

    let trackEnded = false;
    let rec;
    try {
      rec = this._recorderFactory({
        onAudio: (samples, sampleRate) => {
          if (this._gen === gen && this.state === 'recording' && this._tracker) {
            this._tracker.feed(samples, sampleRate);
          }
        },
        onTrackEnded: () => {
          if (this._gen !== gen) return;
          if (this.state === 'recording') {
            this._stopAndUpload(gen);
          } else if (this._starting) {
            trackEnded = true;
          }
        },
      });
    } catch {
      this._starting = false;
      if (this._gen === gen) {
        this._setState('idle');
        this._showStatus({ text: '無法使用麥克風', retry: false, kind: 'error' });
      }
      return Promise.resolve();
    }

    this._recorder = rec;
    let startPromise;
    try {
      startPromise = Promise.resolve(rec.start());
    } catch (err) {
      startPromise = Promise.reject(err);
    }
    return startPromise
      .then(() => {
        if (this._gen !== gen) {
          try { rec.abort(); } catch { /* ignore */ }
          return;
        }
        this._starting = false;
        this._tracker = new SilenceTracker({ now: this._now, sensitivity: this._sens });
        this._setState('recording');
        this._updateRecordingStatus();
        if (trackEnded) {
          this._stopAndUpload(gen);
          return;
        }
        this._tickTimer = this._setInterval(() => {
          if (this._gen !== gen || this.state !== 'recording') return;
          const stopReason = this._tracker.shouldStop();
          if (stopReason !== null) {
            this._stopAndUpload(gen);
            return;
          }
          this._updateRecordingStatus();
        }, 1000);
      })
      .catch(() => {
        try { rec.abort(); } catch { /* ignore */ }
        if (this._gen !== gen) return;
        this._starting = false;
        this._recorder = null;
        this._tracker = null;
        this._setState('idle');
        this._showStatus({ text: '無法使用麥克風', retry: false, kind: 'error' });
      });
  }

  _updateRecordingStatus() {
    const tr = this._tracker;
    const elapsed = tr ? tr.elapsedMs() : 0;
    const left = tr ? tr.remainingSilenceSec() : Math.ceil(SILENCE_STOP_MS / 1000);
    this._showStatus({
      text: `● 錄音中 ${formatDuration(elapsed)}　安靜 ${left} 秒後自動停止`,
      retry: false,
      kind: 'recording',
      sens: this._sens,
      sensLabel: sensLabel(this._sens),
    });
  }

  // high -> normal -> low -> high; applies immediately, persists, no countdown reset.
  cycleSensitivity() {
    if (this.state !== 'recording' || !this._tracker) return this._sens;
    this._sens = nextSens(this._sens);
    this._tracker.setSensitivity(this._sens);
    saveSensitivity(this._storage, this._sens);
    this._updateRecordingStatus();
    return this._sens;
  }

  async _stopAndUpload(gen) {
    if (this._gen !== gen || this.state !== 'recording') return;
    this._clearTick();
    const rec = this._recorder;
    const sens = this._sens; // bound to the WAV at the moment of stop
    this._recorder = null;
    this._tracker = null;
    this._setState('busy');
    this._showStatus({ text: '辨識中…', retry: false, kind: 'busy' });

    let wav;
    try {
      wav = await rec.stop();
    } catch {
      if (this._gen !== gen) return;
      this._setState('idle');
      this._showStatus({ text: '無法使用麥克風', retry: false, kind: 'error' });
      return;
    }
    if (this._gen !== gen) return;
    await this._upload(wav, gen, sens);
  }

  retry() {
    if (this.state !== 'idle' || this._starting || this._keptWav === null) {
      return Promise.resolve();
    }
    const gen = ++this._gen;
    const wav = this._keptWav;
    const sens = this._keptSens;
    this._setState('busy');
    this._showStatus({ text: '辨識中…', retry: false, kind: 'busy' });
    return this._upload(wav, gen, sens);
  }

  async _upload(wav, gen, sens) {
    const abortCtrl = new AbortController();
    this._abortCtrl = abortCtrl;
    try {
      const res = await this._postAudio(wav, abortCtrl.signal, sens);
      if (this._gen !== gen) return;
      this._abortCtrl = null;
      this._keptWav = null;
      const text = res && typeof res.text === 'string' ? res.text : '';
      this._setState('idle');
      if (text) {
        this._hideStatus();
        this._onTranscript(text);
      } else {
        this._showNoSpeech(gen);
      }
    } catch (err) {
      if (this._gen !== gen) return;
      this._abortCtrl = null;
      if (err && err.name === 'AbortError') {
        this._keptWav = null;
        this._setState('idle');
        this._hideStatus();
        return;
      }
      if (isAuthError(err)) {
        this._keptWav = null;
        this._setState('idle');
        this._hideStatus();
        this._onAuthLost();
        return;
      }
      if (err instanceof ApiError && err.status === 422) {
        this._keptWav = null;
        this._setState('idle');
        this._showNoSpeech(gen);
        return;
      }
      this._keptWav = wav;
      this._keptSens = sens;
      this._setState('idle');
      this._showStatus({
        text: `辨識失敗：${errorReason(err)}`,
        retry: true,
        kind: 'error',
      });
    }
  }

  reset() {
    this._gen++;
    this._starting = false;
    this._clearTick();
    this._clearHideTimer();
    if (this._recorder) {
      const rec = this._recorder;
      this._recorder = null;
      try { rec.abort(); } catch { /* ignore */ }
    }
    this._tracker = null;
    if (this._abortCtrl) {
      const ac = this._abortCtrl;
      this._abortCtrl = null;
      try { ac.abort(); } catch { /* ignore */ }
    }
    this._keptWav = null;
    this._setState('idle');
    this._onStatus(null);
  }
}
