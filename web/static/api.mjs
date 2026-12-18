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
  async deleteSession(name) {
    const r = await request('DELETE', `/api/sessions/${enc(name)}`);
    if (!r.ok && r.status !== 404) throw new ApiError(r.status, await readJson(r));
  },
  async history(name) {
    const r = await request('GET', `/api/sessions/${enc(name)}/history`);
    if (!r.ok) throw new ApiError(r.status, null);
    return r.text();
  },
};

export const isAuthError = (e) => e instanceof ApiError && e.status === 401;
