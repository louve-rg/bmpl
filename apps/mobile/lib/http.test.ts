import { describe, expect, it, vi } from 'vitest';
import { ApiError, createApiClient, errorMessage, isNetworkError, type TokenStore } from './http';

function memoryStore(access: string | null, refresh: string | null) {
  const s = { access, refresh };
  const store: TokenStore = {
    getAccess: async () => s.access,
    getRefresh: async () => s.refresh,
    save: async (a, r) => {
      s.access = a;
      s.refresh = r;
    },
    clear: async () => {
      s.access = null;
      s.refresh = null;
    },
  };
  return { s, store };
}

const json = (status: number, body: unknown) =>
  new Response(body === null ? '' : JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const auth = (init: RequestInit) => (init.headers as Record<string, string>).Authorization;

describe('api client', () => {
  it('post can carry extra headers (an idempotency-key) alongside the bearer token', async () => {
    const { store } = memoryStore('tok', 'ref');
    const fetchImpl = vi.fn(async (_u: string, _i: RequestInit) => json(200, { ok: true }));
    const api = createApiClient({ baseUrl: 'http://x', store, fetchImpl: fetchImpl as any });
    await api.post('/checkout', { a: 1 }, { 'idempotency-key': 'k1' });
    const h = (fetchImpl.mock.calls[0]![1] as RequestInit).headers as Record<string, string>;
    expect(h['idempotency-key']).toBe('k1');
    expect(h.Authorization).toBe('Bearer tok');
    expect(h['Content-Type']).toBe('application/json');
  });
  it('sends the bearer token and the mobile client header to /api + path', async () => {
    const { store } = memoryStore('tok', 'ref');
    const fetchImpl = vi.fn(async (_u: string, _i: RequestInit) => json(200, { ok: true }));
    const api = createApiClient({ baseUrl: 'http://x', store, fetchImpl: fetchImpl as any });
    expect(await api.get('/me')).toEqual({ ok: true });
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(url).toBe('http://x/api/me');
    expect(auth(init)).toBe('Bearer tok');
    expect((init.headers as Record<string, string>)['x-bmpl-client']).toBe('mobile');
  });

  it('a server refusal is a typed error carrying status, message and the parsed body', async () => {
    const { store } = memoryStore('tok', 'ref');
    const fetchImpl = async () => json(409, { message: ['a', 'b'], code: 'X' });
    const api = createApiClient({ baseUrl: 'http://x', store, fetchImpl: fetchImpl as any });
    const e = (await api.post('/y', {}).catch((x: unknown) => x)) as ApiError;
    expect(e).toBeInstanceOf(ApiError);
    expect(e.kind).toBe('server');
    expect(e.status).toBe(409);
    expect(e.message).toBe('a b');
    expect(e.body).toEqual({ message: ['a', 'b'], code: 'X' });
    expect(errorMessage(e)).toBe('a b');
  });

  it('no answer is a network error, and it never signs the user out', async () => {
    const { s, store } = memoryStore('tok', 'ref');
    const onSessionExpired = vi.fn();
    const fetchImpl = async () => {
      throw new TypeError('Network request failed');
    };
    const api = createApiClient({ baseUrl: 'http://x', store, fetchImpl: fetchImpl as any, onSessionExpired });
    const e = await api.get('/me').catch((x) => x);
    expect(isNetworkError(e)).toBe(true);
    expect(s.access).toBe('tok');
    expect(onSessionExpired).not.toHaveBeenCalled();
  });

  it('a 401 refreshes once, saves the new tokens and retries the call', async () => {
    const { s, store } = memoryStore('old', 'ref');
    const fetchImpl = async (url: string, init: RequestInit) => {
      if (url.endsWith('/auth/refresh')) return json(200, { accessToken: 'new', refreshToken: 'ref2' });
      return auth(init) === 'Bearer new' ? json(200, { id: 1 }) : json(401, { message: 'expired' });
    };
    const api = createApiClient({ baseUrl: 'http://x', store, fetchImpl: fetchImpl as any });
    expect(await api.get('/me')).toEqual({ id: 1 });
    expect(s).toEqual({ access: 'new', refresh: 'ref2' });
  });

  it('a 401 on a call carrying an idempotency-key retries with the SAME key (the key is never lost mid-flight)', async () => {
    const { store } = memoryStore('old', 'ref');
    const seen: (string | undefined)[] = [];
    const fetchImpl = async (url: string, init: RequestInit) => {
      if (url.endsWith('/auth/refresh')) return json(200, { accessToken: 'new', refreshToken: 'ref2' });
      seen.push((init.headers as Record<string, string>)['idempotency-key']);
      return auth(init) === 'Bearer new' ? json(200, { id: 'o1' }) : json(401, { message: 'expired' });
    };
    const api = createApiClient({ baseUrl: 'http://x', store, fetchImpl: fetchImpl as any });
    await api.post('/checkout', { a: 1 }, { 'idempotency-key': 'k1' });
    expect(seen).toEqual(['k1', 'k1']);
  });

  it('parallel 401s share ONE refresh (the refresh token rotates once, not N times)', async () => {
    const { store } = memoryStore('old', 'ref');
    let refreshes = 0;
    const fetchImpl = async (url: string, init: RequestInit) => {
      if (url.endsWith('/auth/refresh')) {
        refreshes++;
        return json(200, { accessToken: 'new', refreshToken: 'ref2' });
      }
      return auth(init) === 'Bearer new' ? json(200, {}) : json(401, {});
    };
    const api = createApiClient({ baseUrl: 'http://x', store, fetchImpl: fetchImpl as any });
    await Promise.all([api.get('/a'), api.get('/b'), api.get('/c')]);
    expect(refreshes).toBe(1);
  });

  it('the server rejecting the refresh token ends the session: tokens cleared, listener fired', async () => {
    const { s, store } = memoryStore('old', 'ref');
    const onSessionExpired = vi.fn();
    const fetchImpl = async (url: string) =>
      url.endsWith('/auth/refresh') ? json(401, { message: 'no' }) : json(401, { message: 'expired' });
    const api = createApiClient({ baseUrl: 'http://x', store, fetchImpl: fetchImpl as any, onSessionExpired });
    await expect(api.get('/me')).rejects.toBeInstanceOf(ApiError);
    expect(s).toEqual({ access: null, refresh: null });
    expect(onSessionExpired).toHaveBeenCalledTimes(1);
  });

  it('login stores the tokens; logout clears them even when the server call fails', async () => {
    const { s, store } = memoryStore(null, null);
    let fail = false;
    const fetchImpl = async (url: string) => {
      if (url.endsWith('/auth/login')) return json(200, { accessToken: 'a', refreshToken: 'r' });
      if (fail) throw new TypeError('offline');
      return json(200, null);
    };
    const api = createApiClient({ baseUrl: 'http://x', store, fetchImpl: fetchImpl as any });
    await api.login('a@b.c', 'pw');
    expect(s).toEqual({ access: 'a', refresh: 'r' });
    fail = true;
    await api.logout();
    expect(s).toEqual({ access: null, refresh: null });
  });

  it('a wrong password is a server error and stores nothing', async () => {
    const { s, store } = memoryStore(null, null);
    const fetchImpl = async () => json(401, { message: 'Invalid credentials' });
    const api = createApiClient({ baseUrl: 'http://x', store, fetchImpl: fetchImpl as any });
    await expect(api.login('a@b.c', 'bad')).rejects.toMatchObject({ kind: 'server', status: 401, message: 'Invalid credentials' });
    expect(s.access).toBeNull();
  });

  it('patch and delete use the right verbs', async () => {
    const { store } = memoryStore('t', 'r');
    const fetchImpl = vi.fn(async (_u: string, _i: RequestInit) => json(200, {}));
    const api = createApiClient({ baseUrl: 'http://x', store, fetchImpl: fetchImpl as any });
    await api.patch('/p', { a: 1 });
    await api.delete('/d');
    expect(fetchImpl.mock.calls.map((c) => c[1].method)).toEqual(['PATCH', 'DELETE']);
  });
});
