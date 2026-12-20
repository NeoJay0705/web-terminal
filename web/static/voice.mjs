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
export const SEG_MIN_MS = 60000;
export const SEG_SOFT_MS = 90000;
export const SEG_MAX_MS = 110000;
export const SEG_PAUSE_MS = 500;
export const SEG_SHORT_PAUSE_MS = 200;
export const SEG_QUIET_WINDOW_MS = 10000;
export const MAX_RECORD_MS = 1800000;
export const MAX_OVERTIME_MS = 120000;
export const CAP_WARN_MS = 1680000;
export const SILENCE_STOP_MS = 30000;
export const MAX_FAILED_SEGMENTS = 20;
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
    overtimeMs = MAX_OVERTIME_MS,
    pauseMs = SEG_PAUSE_MS,
  } = {}) {
    this._now = now;
    this._silenceMs = silenceMs;
    this._maxMs = maxMs;
    this._overtimeMs = overtimeMs;
    this._pauseMs = pauseMs;
    this._sens = normalizeSens(sensitivity);
    this._ringSize = Math.round(BACKGROUND_WINDOW_MS / FRAME_MS);
    this._ring = new Float64Array(this._ringSize);
    this._ringCount = 0;
    this._ringHead = 0;
    this._setRate(sampleRate);
    this._run = 0;
    this._quietRun = 0;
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
    this._quietRun = 0;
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
  // Optional onFrame(db, quiet, endInChunk) is invoked for each completed 20 ms frame.
  // Returns true if this chunk completed a voiced frame run.
  feed(samples, sampleRate, onFrame) {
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
      const quiet = db < thresh;
      if (!quiet) {
        this._quietRun = 0;
        this._run++;
        if (this._run >= VOICE_RUN_FRAMES) {
          this.lastVoiceAt = this._now();
          voiced = true;
        }
      } else {
        this._run = 0;
        this._quietRun++;
      }
      if (onFrame) onFrame(db, quiet, i + 1);
    }
    return voiced;
  }

  elapsedMs(now = this._now()) {
    return Math.max(0, now - this.startedAt);
  }

  // Duration (ms) of the trailing consecutive quiet frames.
  trailingQuietMs() {
    return this._quietRun * FRAME_MS;
  }

  // Seconds left before auto stop: ceil(30 - silence seconds), never below 0.
  remainingSilenceSec(now = this._now()) {
    const left = this._silenceMs - (now - this.lastVoiceAt);
    return Math.max(0, Math.ceil(left / 1000));
  }

  // 'max' at maxMs+overtimeMs or at >= maxMs with a trailing pause >= pauseMs;
  // 'silence' when silence >= silenceMs; else null.
  shouldStop(now = this._now()) {
    const elapsed = now - this.startedAt;
    if (elapsed >= this._maxMs + this._overtimeMs) return 'max';
    if (elapsed >= this._maxMs && this.trailingQuietMs() >= this._pauseMs) return 'max';
    if (now - this.lastVoiceAt >= this._silenceMs) return 'silence';
    return null;
  }
}

// Pure streaming audio segmenter (design §2.3).
// Buffers raw Float32 samples of the current segment along with per-frame dB/quiet metadata
// from SilenceTracker, cutting at frame boundaries according to §2.1 rules.
export class Segmenter {
  constructor({
    minMs = SEG_MIN_MS,
    softMs = SEG_SOFT_MS,
    maxMs = SEG_MAX_MS,
    pauseMs = SEG_PAUSE_MS,
    shortPauseMs = SEG_SHORT_PAUSE_MS,
    quietWindowMs = SEG_QUIET_WINDOW_MS,
    frameMs = FRAME_MS,
  } = {}) {
    this._minMs = minMs;
    this._softMs = softMs;
    this._maxMs = maxMs;
    this._pauseMs = pauseMs;
    this._shortPauseMs = shortPauseMs;
    this._quietWindowMs = quietWindowMs;
    this._frameMs = frameMs;
    this.reset();
  }

  reset() {
    this._rate = null;
    this._chunks = [];
    this._totalSamples = 0;
    this._frames = [];
    this._quietRun = 0;
  }

  get sampleCount() {
    return this._totalSamples;
  }

  get durationMs() {
    return this._rate > 0 ? (this._totalSamples * 1000) / this._rate : 0;
  }

  _emit(chunks, rate) {
    const pcm = downsampleTo16k(chunks, rate);
    const wav = new Blob([encodeWav(pcm)], { type: 'audio/wav' });
    return { wav, chunks, sampleRate: rate };
  }

  _takeSamples(count) {
    const taken = [];
    let remaining = count;
    let consumed = 0;
    const chunks = this._chunks;
    while (remaining > 0 && consumed < chunks.length) {
      const head = chunks[consumed];
      if (head.length <= remaining) {
        taken.push(head);
        consumed++;
        remaining -= head.length;
      } else {
        taken.push(head.subarray(0, remaining));
        chunks[consumed] = head.slice(remaining);
        remaining = 0;
      }
    }
    if (consumed > 0) chunks.splice(0, consumed);
    this._totalSamples -= count;
    return taken;
  }

  _pickCutSample(endSample) {
    const durMs = (endSample * 1000) / this._rate;
    if (durMs < this._minMs) return null;
    const pauseMs = this._quietRun * this._frameMs;
    if (durMs < this._softMs) {
      return pauseMs >= this._pauseMs ? endSample : null;
    }
    if (durMs < this._maxMs) {
      return pauseMs >= this._shortPauseMs ? endSample : null;
    }
    if (pauseMs >= this._shortPauseMs) return endSample;
    const windowSamples = Math.round((this._quietWindowMs * this._rate) / 1000);
    const windowStart = Math.max(0, endSample - windowSamples);
    let best = null;
    for (let i = this._frames.length - 1; i >= 0; i--) {
      const fr = this._frames[i];
      if (fr.endSample <= windowStart) break;
      if (best === null || fr.db < best.db) {
        best = fr;
      }
    }
    return best ? best.endSample : endSample;
  }

  _cutAt(cutSample) {
    const taken = this._takeSamples(cutSample);
    let keepFrom = 0;
    while (keepFrom < this._frames.length && this._frames[keepFrom].endSample <= cutSample) {
      keepFrom++;
    }
    if (keepFrom > 0) this._frames = this._frames.slice(keepFrom);
    for (let i = 0; i < this._frames.length; i++) {
      this._frames[i].endSample -= cutSample;
    }
    let q = 0;
    for (let i = this._frames.length - 1; i >= 0; i--) {
      if (this._frames[i].quiet) q++;
      else break;
    }
    this._quietRun = q;
    return this._emit(taken, this._rate);
  }

  // Feed one Float32Array chunk, its sample rate, and the completed frame records
  // ({ db, quiet, endInChunk? }) produced by SilenceTracker for this chunk.
  // Returns an array of emitted segments (usually 0 or 1).
  feed(samples, sampleRate, frames = []) {
    if (!samples || samples.length === 0) return [];
    const emitted = [];
    const rate = sampleRate > 0 ? sampleRate : (this._rate || 48000);
    if (this._rate !== null && rate !== this._rate && this._totalSamples > 0) {
      const prev = this.flush();
      if (prev) emitted.push(prev);
    }
    this._rate = rate;

    let sampleBase = this._totalSamples;
    this._chunks.push(samples);
    this._totalSamples += samples.length;

    const frameLen = Math.max(1, Math.round((this._rate * this._frameMs) / 1000));
    for (let idx = 0; idx < frames.length; idx++) {
      const f = frames[idx];
      const endInChunk = f.endInChunk !== undefined
        ? f.endInChunk
        : Math.min(samples.length, (idx + 1) * frameLen);
      const endSample = sampleBase + endInChunk;
      this._frames.push({ db: f.db, quiet: Boolean(f.quiet), endSample });
      if (f.quiet) this._quietRun++;
      else this._quietRun = 0;

      const cutSample = this._pickCutSample(endSample);
      if (cutSample !== null) {
        emitted.push(this._cutAt(cutSample));
        sampleBase -= cutSample;
      }
    }
    return emitted;
  }

  // Flush all remaining samples as the final segment (returns null if empty).
  flush() {
    if (this._totalSamples === 0) {
      this.reset();
      return null;
    }
    const taken = this._chunks;
    const rate = this._rate || 48000;
    this.reset();
    return this._emit(taken, rate);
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
      cleanup();
    },

    abort() {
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
    this._sessionGen = 0;
    this._recId = 0;
    this._recorder = null;
    this._tracker = null;
    this._segmenter = null;
    this._tickTimer = null;
    this._hideTimer = null;
    this._abortCtrl = null;

    this._queue = [];
    this._inFlight = null;
    this._drainPromise = null;
    this._failed = [];
    this._droppedFailed = false;
    this._lastErrorReason = '';
    this._recordings = new Map();
    this._infoNotice = null;
    this._micError = false;
  }

  get sensitivity() {
    return this._sens;
  }

  get pendingCount() {
    return this._queue.length + (this._inFlight ? 1 : 0);
  }

  get failedCount() {
    return this._failed.length;
  }

  get hasKeptWav() {
    return this._failed.length > 0;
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

  _clearInfoNotice() {
    this._clearHideTimer();
    this._infoNotice = null;
  }

  _setTransientInfo(msg) {
    this._infoNotice = msg;
    this._clearHideTimer();
    this._hideTimer = this._setTimeout(() => {
      this._hideTimer = null;
      this._infoNotice = null;
      this._refreshStatus();
    }, NO_SPEECH_HIDE_MS);
  }

  _buildStatus() {
    const pending = this.pendingCount;
    const failed = this._failed.length;
    const dropNote = this._droppedFailed ? '（已略過較舊的失敗段）' : '';

    if (this.state === 'recording') {
      const tr = this._tracker;
      const elapsed = tr ? tr.elapsedMs() : 0;
      const left = tr ? tr.remainingSilenceSec() : Math.ceil(SILENCE_STOP_MS / 1000);
      let text = `● 錄音中 ${formatDuration(elapsed)}　安靜 ${left} 秒後自動停止`;
      if (pending > 0) text += `　背景辨識中 ${pending} 段`;
      if (elapsed >= CAP_WARN_MS) text += '　即將達到 30 分鐘上限';
      if (failed > 0) text += `　${failed} 段辨識失敗${dropNote}`;
      return {
        text,
        retry: failed > 0,
        kind: 'recording',
        sens: this._sens,
        sensLabel: sensLabel(this._sens),
      };
    }

    if (pending > 0) {
      let text = `辨識中…（剩 ${pending} 段）`;
      if (failed > 0) text += `　${failed} 段辨識失敗${dropNote}`;
      return { text, retry: failed > 0, kind: 'busy' };
    }

    if (failed > 0) {
      return {
        text: `${failed} 段辨識失敗：${this._lastErrorReason}${dropNote}`,
        retry: true,
        kind: 'error',
      };
    }

    if (this._infoNotice) {
      return { text: this._infoNotice, retry: false, kind: 'info' };
    }

    if (this._micError) {
      return { text: '無法使用麥克風', retry: false, kind: 'error' };
    }

    return null;
  }

  _refreshStatus() {
    this._onStatus(this._buildStatus());
  }

  toggle() {
    if (this._starting) return Promise.resolve();
    if (this.state === 'idle') return this._start();
    if (this.state === 'recording') return this._stopRecording(this._recId);
    return Promise.resolve();
  }

  _start() {
    const recId = ++this._recId;
    const sessionGen = this._sessionGen;
    this._starting = true;
    this._sens = loadSensitivity(this._storage);
    this._clearTick();
    this._clearInfoNotice();
    this._micError = false;
    this._refreshStatus();

    let trackEnded = false;
    let rec;
    try {
      rec = this._recorderFactory({
        onAudio: (samples, sampleRate) => {
          if (this._recId !== recId || this._sessionGen !== sessionGen
            || this.state !== 'recording' || !this._tracker || !this._segmenter) {
            return;
          }
          const frames = [];
          this._tracker.feed(samples, sampleRate, (db, quiet, endInChunk) => {
            frames.push({ db, quiet, endInChunk });
          });
          const segs = this._segmenter.feed(samples, sampleRate, frames);
          for (const seg of segs) {
            this._enqueueSegment(seg.wav, this._sens, recId, false);
          }
          if (this._tracker && this._tracker.elapsedMs() >= MAX_RECORD_MS
            && this._tracker.trailingQuietMs() >= SEG_PAUSE_MS) {
            this._stopRecording(recId);
          }
        },
        onTrackEnded: () => {
          if (this._recId !== recId || this._sessionGen !== sessionGen) return;
          if (this.state === 'recording') {
            this._stopRecording(recId);
          } else if (this._starting) {
            trackEnded = true;
          }
        },
      });
    } catch {
      this._starting = false;
      if (this._recId === recId && this._sessionGen === sessionGen) {
        this._micError = true;
        this._setState('idle');
        this._refreshStatus();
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
        if (this._recId !== recId || this._sessionGen !== sessionGen) {
          try { rec.abort(); } catch { /* ignore */ }
          return;
        }
        this._starting = false;
        this._tracker = new SilenceTracker({ now: this._now, sensitivity: this._sens });
        this._segmenter = new Segmenter();
        this._recordings.set(recId, { active: true, total: 0, done: 0, hadText: false, hadFail: false });
        this._setState('recording');
        this._refreshStatus();
        if (trackEnded) {
          this._stopRecording(recId);
          return;
        }
        this._tickTimer = this._setInterval(() => {
          if (this._recId !== recId || this._sessionGen !== sessionGen || this.state !== 'recording') return;
          const stopReason = this._tracker.shouldStop();
          if (stopReason !== null) {
            this._stopRecording(recId);
            return;
          }
          this._refreshStatus();
        }, 1000);
      })
      .catch(() => {
        try { rec.abort(); } catch { /* ignore */ }
        if (this._recId !== recId || this._sessionGen !== sessionGen) return;
        this._starting = false;
        this._recorder = null;
        this._tracker = null;
        this._segmenter = null;
        this._micError = true;
        this._setState('idle');
        this._refreshStatus();
      });
  }

  // high -> normal -> low -> high; applies immediately, persists, no countdown reset.
  cycleSensitivity() {
    if (this.state !== 'recording' || !this._tracker) return this._sens;
    this._sens = nextSens(this._sens);
    this._tracker.setSensitivity(this._sens);
    saveSensitivity(this._storage, this._sens);
    this._refreshStatus();
    return this._sens;
  }

  _stopRecording(recId) {
    if (this._recId !== recId || this.state !== 'recording') return Promise.resolve();
    this._clearTick();
    const rec = this._recorder;
    const seg = this._segmenter;
    const sens = this._sens; // bound to the final segment at cut/stop time
    this._recorder = null;
    this._tracker = null;
    this._segmenter = null;

    let stopPromise = Promise.resolve();
    if (rec) {
      try {
        stopPromise = Promise.resolve(rec.stop()).catch(() => {});
      } catch { /* ignore */ }
    }

    const finalSeg = seg ? seg.flush() : null;
    const recInfo = this._recordings.get(recId);
    if (recInfo) recInfo.active = false;

    this._setState('idle');
    if (finalSeg) {
      this._enqueueSegment(finalSeg.wav, sens, recId, false);
    } else {
      this._checkRecordingComplete(recId);
      this._refreshStatus();
    }
    return stopPromise;
  }

  _enqueueSegment(wav, sens, recId, isRetry) {
    if (!isRetry && recId != null) {
      const info = this._recordings.get(recId);
      if (info) info.total++;
    }
    this._queue.push({ wav, sens, recId, isRetry });
    this._micError = false;
    this._drainQueue();
    this._refreshStatus();
  }

  _markRecordingDone(recId, { hadText = false, hadFail = false } = {}) {
    if (recId == null) return;
    const info = this._recordings.get(recId);
    if (!info) return;
    info.done++;
    if (hadText) info.hadText = true;
    if (hadFail) info.hadFail = true;
    this._checkRecordingComplete(recId);
  }

  _checkRecordingComplete(recId) {
    const info = this._recordings.get(recId);
    if (!info || info.active || info.done < info.total) return;
    this._recordings.delete(recId);
    if (info.total > 0 && !info.hadText && !info.hadFail) {
      this._setTransientInfo('沒有偵測到說話');
    }
  }

  retry() {
    if (this._failed.length === 0) return Promise.resolve();
    const items = this._failed;
    this._failed = [];
    this._droppedFailed = false;
    this._micError = false;
    for (const item of items) {
      this._queue.push({ wav: item.wav, sens: item.sens, recId: item.recId, isRetry: true });
    }
    const p = this._drainQueue();
    this._refreshStatus();
    return p;
  }

  _drainQueue() {
    if (this._inFlight !== null || this._queue.length === 0) {
      return this._drainPromise || Promise.resolve();
    }
    const sessionGen = this._sessionGen;
    let finished = false;
    const run = async () => {
      try {
        while (this._sessionGen === sessionGen && this._queue.length > 0) {
          const item = this._queue.shift();
          this._inFlight = item;
          const abortCtrl = new AbortController();
          this._abortCtrl = abortCtrl;
          this._refreshStatus();
          try {
            const res = await this._postAudio(item.wav, abortCtrl.signal, item.sens);
            if (this._sessionGen !== sessionGen) return;
            this._inFlight = null;
            this._abortCtrl = null;
            const text = res && typeof res.text === 'string' ? res.text : '';
            if (text) {
              this._onTranscript(text);
              if (this._sessionGen !== sessionGen) return;
              if (item.isRetry) {
                this._setTransientInfo('重試的文字已加在輸入框最後');
              } else {
                this._markRecordingDone(item.recId, { hadText: true });
              }
            } else if (!item.isRetry) {
              this._markRecordingDone(item.recId, { hadText: false });
            }
          } catch (err) {
            if (this._sessionGen !== sessionGen) return;
            this._inFlight = null;
            this._abortCtrl = null;
            // An AbortError that reaches here was not caused by our own reset (that case
            // returned at the session guard above), so treat it as a retryable failure.
            if (isAuthError(err)) {
              this._clearAll();
              this._onAuthLost();
              return;
            }
            if (err instanceof ApiError && err.status === 422) {
              if (!item.isRetry) {
                this._markRecordingDone(item.recId, { hadText: false });
              }
            } else {
              this._lastErrorReason = errorReason(err);
              this._failed.push({ wav: item.wav, sens: item.sens, recId: item.recId });
              if (this._failed.length > MAX_FAILED_SEGMENTS) {
                this._failed.shift();
                this._droppedFailed = true;
              }
              if (!item.isRetry) {
                this._markRecordingDone(item.recId, { hadFail: true });
              }
            }
          }
          if (this._sessionGen !== sessionGen) return;
          this._refreshStatus();
        }
      } finally {
        finished = true;
        if (this._sessionGen === sessionGen) {
          this._drainPromise = null;
        }
      }
    };
    const p = run();
    // If the loop already finished synchronously (finally ran before this assignment), don't leave it set.
    if (!finished) this._drainPromise = p;
    return p;
  }

  _clearAll() {
    this._sessionGen++;
    this._recId++;
    this._starting = false;
    this._clearTick();
    this._clearInfoNotice();
    if (this._recorder) {
      const rec = this._recorder;
      this._recorder = null;
      try { rec.abort(); } catch { /* ignore */ }
    }
    this._tracker = null;
    this._segmenter = null;
    if (this._abortCtrl) {
      const ac = this._abortCtrl;
      this._abortCtrl = null;
      try { ac.abort(); } catch { /* ignore */ }
    }
    this._inFlight = null;
    this._drainPromise = null;
    this._queue = [];
    this._failed = [];
    this._droppedFailed = false;
    this._lastErrorReason = '';
    this._recordings.clear();
    this._micError = false;
    this._setState('idle');
    this._onStatus(null);
  }

  reset() {
    this._clearAll();
  }
}
