// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { reportError } from './monitoring';

afterEach(() => vi.unstubAllGlobals());

describe('reportError', () => {
  it('sends the digest and the path, without the query string', () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    window.history.pushState({}, '', '/reset-password?token=s3cret');

    reportError(Object.assign(new Error('boom'), { digest: '99' }));

    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe('/crash-report');
    expect(JSON.parse(init.body)).toEqual({ digest: '99', route: '/reset-password' });
    expect(init.keepalive).toBe(true);
  });

  it('never throws when sending fails', () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(() => reportError(new Error('boom'))).not.toThrow();
  });
});
