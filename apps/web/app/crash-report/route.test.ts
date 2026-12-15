import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('next/headers', () => ({ cookies: () => ({ toString: () => 'access_token=abc' }) }));

const fetchMock = vi.fn();
let log: ReturnType<typeof vi.spyOn>;

async function post(body: string) {
  const { POST } = await import('./route');
  return POST(new Request('http://web.test/crash-report', { method: 'POST', body }));
}
const record = () => JSON.parse(log.mock.calls[0]![0] as string);

beforeEach(() => {
  vi.resetModules();
  vi.stubEnv('NEXT_PUBLIC_API_URL', 'http://api.test');
  vi.stubEnv('BMPL_BUILD_COMMIT', '0123456789abcdef');
  vi.stubGlobal('fetch', fetchMock);
  fetchMock.mockReset();
  log = vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  log.mockRestore();
});

describe('crash record (MDF-8)', () => {
  it('logs digest, route, release, time and the user id the API confirms', async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ id: 'user-1', email: 'a@b.test' })));
    const res = await post(JSON.stringify({ digest: '2748219', route: '/properties/nice-house', userId: 'forged' }));
    expect(res.status).toBe(204);
    expect(fetchMock.mock.calls[0]![0]).toBe('http://api.test/api/me');
    expect(record()).toEqual({
      event: 'web_crash',
      digest: '2748219',
      route: '/properties/nice-house',
      release: '0123456',
      timestamp: expect.stringMatching(/^\d{4}-\d\d-\d\dT/),
      userId: 'user-1',
    });
  });

  it('still logs, with no user, when signed out or the API is down', async () => {
    fetchMock.mockRejectedValue(new Error('down'));
    await post(JSON.stringify({ route: '/' }));
    expect(record()).toMatchObject({ digest: null, route: '/', userId: null });
  });

  it('never writes a secret held in the address', async () => {
    fetchMock.mockResolvedValue(new Response('', { status: 401 }));
    await post(JSON.stringify({ route: '/track/s3cret-tok?x=1' }));
    expect(record().route).toBe('/track/[token]');
    log.mockClear();
    await post(JSON.stringify({ route: '/reset-password?token=s3cret' }));
    expect(record().route).toBe('/reset-password');
  });

  it('refuses junk without logging it', async () => {
    for (const body of ['nope', 'null', JSON.stringify({ route: 'http://x' }), JSON.stringify({ route: '/a\nfake' }), 'x'.repeat(3000)]) {
      expect((await post(body)).status).toBe(400);
    }
    expect(log).not.toHaveBeenCalled();
  });
});
