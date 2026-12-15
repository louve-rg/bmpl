/**
 * Platform-free API client core. No React Native imports, so it can be driven
 * from a plain Node script against a real API as well as from the app.
 *
 * Failure model (the point of this file): a request either
 *   - never got an answer            -> ApiError.kind === 'network'
 *   - got a non-2xx answer           -> ApiError.kind === 'server' (+ status)
 * A caller can therefore always tell "we do not know whether it happened" (a
 * network error on a write) from "the server said no" — and a dropped signal
 * never signs the driver out; only the server rejecting the refresh token does.
 */

export interface TokenStore {
  getAccess(): Promise<string | null>;
  getRefresh(): Promise<string | null>;
  save(accessToken: string, refreshToken: string): Promise<void>;
  clear(): Promise<void>;
}

export class ApiError extends Error {
  readonly kind: 'network' | 'server';
  readonly status: number | null;
  /** The parsed JSON error body, when the server sent one — the API's own error shape, untouched. */
  readonly body: unknown;
  constructor(kind: 'network' | 'server', message: string, status: number | null = null, body: unknown = null) {
    super(message);
    this.name = 'ApiError';
    this.kind = kind;
    this.status = status;
    this.body = body;
  }
}

/** Plain-language text for any thrown value; safe to show a user. */
export function errorMessage(e: unknown, fallback = 'Something went wrong.'): string {
  return e instanceof Error && e.message ? e.message : fallback;
}

export const isNetworkError = (e: unknown): boolean => e instanceof ApiError && e.kind === 'network';

export interface ApiClientOptions {
  /** Origin only, e.g. http://localhost:4000 — `/api` is added here. */
  baseUrl: string;
  store: TokenStore;
  fetchImpl?: typeof fetch;
  /** Fired when the server rejects the refresh token: the session is over. */
  onSessionExpired?: () => void;
}

async function readJson(res: Response): Promise<unknown> {
  const text = await res.text();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function messageFrom(data: unknown, fallback: string): string {
  const m = (data as { message?: unknown } | null)?.message;
  if (Array.isArray(m)) return m.join(' ');
  return typeof m === 'string' && m ? m : fallback;
}

export function createApiClient(opts: ApiClientOptions) {
  const doFetch: typeof fetch = opts.fetchImpl ?? ((...a) => fetch(...a));
  let refreshing: Promise<boolean> | null = null;

  async function send(path: string, init: RequestInit, token: string | null): Promise<Response> {
    try {
      return await doFetch(`${opts.baseUrl}/api${path}`, {
        ...init,
        headers: {
          'Content-Type': 'application/json',
          'x-bmpl-client': 'mobile',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
          ...(init.headers ?? {}),
        },
      });
    } catch {
      throw new ApiError('network', 'No connection to the server.');
    }
  }

  /** Single-flight so parallel 401s rotate the refresh token once, not N times. */
  function refresh(): Promise<boolean> {
    if (!refreshing) {
      refreshing = (async () => {
        const refreshToken = await opts.store.getRefresh();
        if (!refreshToken) return false;
        let res: Response;
        try {
          res = await doFetch(`${opts.baseUrl}/api/auth/refresh`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'x-bmpl-client': 'mobile' },
            body: JSON.stringify({ refreshToken }),
          });
        } catch {
          // No signal: keep the tokens, report the network failure to the caller.
          throw new ApiError('network', 'No connection to the server.');
        }
        if (res.status === 401 || res.status === 403) {
          await opts.store.clear();
          opts.onSessionExpired?.();
          return false;
        }
        if (!res.ok) throw new ApiError('server', 'Could not refresh your session.', res.status);
        const data = (await readJson(res)) as { accessToken: string; refreshToken: string };
        await opts.store.save(data.accessToken, data.refreshToken);
        return true;
      })().finally(() => {
        refreshing = null;
      });
    }
    return refreshing;
  }

  async function request<T>(path: string, init: RequestInit = {}, retry = true): Promise<T> {
    const token = await opts.store.getAccess();
    const res = await send(path, init, token);
    if (res.status === 401 && retry && token && (await refresh())) {
      return request<T>(path, init, false);
    }
    const data = await readJson(res);
    if (!res.ok) {
      throw new ApiError('server', messageFrom(data, `Request failed (${res.status}).`), res.status, data);
    }
    return data as T;
  }

  return {
    request,
    get: <T>(path: string) => request<T>(path, { method: 'GET' }),
    /** `headers` are extra request headers (e.g. an `idempotency-key`). */
    post: <T>(path: string, body?: unknown, headers?: Record<string, string>) =>
      request<T>(path, { method: 'POST', body: body === undefined ? undefined : JSON.stringify(body), ...(headers ? { headers } : {}) }),
    put: <T>(path: string, body?: unknown) =>
      request<T>(path, { method: 'PUT', body: body === undefined ? undefined : JSON.stringify(body) }),
    patch: <T>(path: string, body?: unknown) =>
      request<T>(path, { method: 'PATCH', body: body === undefined ? undefined : JSON.stringify(body) }),
    delete: <T>(path: string) => request<T>(path, { method: 'DELETE' }),
    /** Raw file bytes to an upload route, with the same sign-in and retry as any request. */
    upload: <T>(path: string, body: Blob, contentType: string) =>
      request<T>(path, { method: 'POST', body, headers: { 'Content-Type': contentType } }),
    async login(email: string, password: string): Promise<void> {
      const res = await send(
        '/auth/login',
        { method: 'POST', body: JSON.stringify({ email, password, fromMobile: true }) },
        null,
      );
      const data = await readJson(res);
      if (!res.ok) throw new ApiError('server', messageFrom(data, 'Unable to sign in.'), res.status, data);
      const tokens = data as { accessToken: string; refreshToken: string };
      await opts.store.save(tokens.accessToken, tokens.refreshToken);
    },
    async logout(): Promise<void> {
      try {
        await request('/auth/logout', { method: 'POST' }, false);
      } catch {
        // Best effort: the local tokens are cleared regardless.
      }
      await opts.store.clear();
    },
  };
}

export type ApiClient = ReturnType<typeof createApiClient>;
