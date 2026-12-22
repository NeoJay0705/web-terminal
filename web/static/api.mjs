// Thin fetch wrapper for the backend API (same origin, cookies handled by the browser).

export class ApiError extends Error {
  constructor(status, data) {
    super(`HTTP ${status}`);
    this.status = status;
    this.data = data;
  }
}

async function readJson(r) {
  try {
    return await r.json();
  } catch {
    return null;
  }
}

export const REQUEST_TIMEOUT_MS = 10000;
export const VOICE_TIMEOUT_MS = 45000;

export async function request(method, path, body, timeoutMs = REQUEST_TIMEOUT_MS) {
  const controller = new AbortController();
  const init = {
    method,
    credentials: 'same-origin',
    cache: 'no-store',
    headers: {},
    signal: controller.signal,
  };
  if (body !== undefined) {
    init.headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  let timer = null;
  let timedOut = false;
  try {
    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
        reject(new TypeError('request timeout'));
      }, timeoutMs);
    });
    const fetchPromise = fetch(path, init); // network failures reject with TypeError
    fetchPromise.catch(() => {});
    return await Promise.race([fetchPromise, timeoutPromise]);
  } catch (e) {
    if (timedOut) throw new TypeError('request timeout');
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

async function okJson(r) {
  if (!r.ok) throw new ApiError(r.status, await readJson(r));
  return readJson(r);
}

export async function postAudio(path, blob, timeoutMs = VOICE_TIMEOUT_MS, signal) {
  if (signal && signal.aborted) {
    const err = new Error('aborted');
    err.name = 'AbortError';
    throw err;
  }
  const controller = new AbortController();
  let abortedByCaller = false;
  let onExternalAbort = null;
  let timer = null;
  let timedOut = false;
  try {
    const init = {
      method: 'POST',
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { 'Content-Type': 'audio/wav' },
      body: blob,
      signal: controller.signal,
    };
    const fetchPromise = fetch(path, init);
    fetchPromise.catch(() => {});
    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
        reject(new TypeError('request timeout'));
      }, timeoutMs);
    });
    const races = [fetchPromise, timeoutPromise];
    if (signal) {
      races.push(new Promise((_, reject) => {
        onExternalAbort = () => {
          abortedByCaller = true;
          controller.abort();
          const err = new Error('aborted');
          err.name = 'AbortError';
          reject(err);
        };
        signal.addEventListener('abort', onExternalAbort, { once: true });
      }));
    }
    const r = await Promise.race(races);
    return await okJson(r);
  } catch (e) {
    if (abortedByCaller) {
      const err = new Error('aborted');
      err.name = 'AbortError';
      throw err;
    }
    if (timedOut) throw new TypeError('request timeout');
    throw e;
  } finally {
    clearTimeout(timer);
    if (signal && onExternalAbort) signal.removeEventListener('abort', onExternalAbort);
  }
}

const enc = encodeURIComponent;

export const api = {
  // Returns {status, data} (login failures are expected results, not exceptions).
  async login(password) {
    const r = await request('POST', '/api/login', { password });
    return { status: r.status, data: r.status === 204 ? null : await readJson(r) };
  },
  async logout() {
    const r = await request('POST', '/api/logout');
    if (!r.ok) throw new ApiError(r.status, null);
  },
  async me() {
    return okJson(await request('GET', '/api/me'));
  },
  async sessions() {
    const list = await okJson(await request('GET', '/api/sessions'));
    return Array.isArray(list) ? list : [];
  },
  async createSession(name) {
    return okJson(await request('POST', '/api/sessions', name ? { name } : {}));
  },
  async renameSession(oldName, id, newName) {
    return okJson(await request('PATCH', `/api/sessions/${enc(oldName)}`, { id, name: newName }));
  },
  async saveSessionOrder(ids) {
    const r = await request('PUT', '/api/sessions/order', { ids });
    if (!r.ok) throw new ApiError(r.status, await readJson(r));
  },
  async deleteSession(name, id) {
    const path = id
      ? `/api/sessions/${enc(name)}?id=${enc(id)}`
      : `/api/sessions/${enc(name)}`;
    const r = await request('DELETE', path);
    if (!r.ok && r.status !== 404) throw new ApiError(r.status, await readJson(r));
  },
  async history(name, id) {
    const path = id
      ? `/api/sessions/${enc(name)}/history?id=${enc(id)}`
      : `/api/sessions/${enc(name)}/history`;
    const r = await request(id ? 'POST' : 'GET', path);
    if (!r.ok) throw new ApiError(r.status, null);
    return r.text();
  },
};

export const isAuthError = (e) => e instanceof ApiError && e.status === 401;
