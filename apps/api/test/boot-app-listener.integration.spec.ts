import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { bootApp, type TestContext } from './helpers';

/**
 * MDF-1827 — the harness guarantee `bootApp()` now makes, and the one a later
 * refactor is most likely to take away by accident.
 *
 * `bootApp()` binds the HTTP server (`app.listen(0, '127.0.0.1')`). That is not
 * cosmetic: supertest closes a server it started ITSELF on EVERY request
 * completion (`supertest/lib/test.js:60-63` sets `_server` only when
 * `address()` was null; `:125-150` closes it when each request finishes). An
 * UNBOUND server therefore gets its shared ephemeral listener closed by the
 * first caller to finish — and in a race where nineteen callers return fast and
 * one is still reading its response, that close resets the stragglers. Under
 * Linux the reset surfaces as `Error: read ECONNRESET`; under Windows it does
 * not, so a local run cannot catch a regression here and CI reds instead.
 *
 * Measured in a Linux container (node 24.12.0, plain http.Server + supertest
 * 7.2.2, 20 trials, nineteen fast 400s plus one slow 201):
 *   unbound — 247 read-mode resets / 400 requests, 153 of 400 responses arrived
 *   bound   —   0 resets           / 400 requests, 400 of 400 responses arrived
 *
 * The third test is the one that matters most and the reason this file exists
 * rather than a comment: 190 spec files each binding a real listener makes a
 * LEAKED listener the obvious new failure mode, so `app.close()` releasing the
 * port is asserted rather than assumed.
 */
describe('bootApp() binds a listener and gives it back (MDF-1827)', () => {
  let ctx: TestContext;

  beforeAll(async () => {
    ctx = await bootApp();
  });

  afterAll(async () => {
    await ctx.app.close();
  });

  it('hands supertest a server that is ALREADY listening on a real port', () => {
    expect(ctx.server.listening).toBe(true);
    const addr = ctx.server.address() as AddressInfo | null;
    expect(addr).not.toBeNull();
    expect(typeof (addr as AddressInfo).port).toBe('number');
    expect((addr as AddressInfo).port).toBeGreaterThan(0);
  });

  it('keeps that one listener across a batch of concurrent requests, instead of one per request', async () => {
    const before = (ctx.server.address() as AddressInfo).port;

    let listenEvents = 0;
    const onListening = () => {
      listenEvents += 1;
    };
    ctx.server.on('listening', onListening);

    // Twenty at once, then four sequential — the shape that, on an UNBOUND server,
    // produced one listen/close pair for the batch and a fresh pair per sequential
    // request. Bound, supertest must never listen or close at all.
    const statuses = await Promise.all(
      Array.from({ length: 20 }, () => request(ctx.server).get('/api/health').then((r) => r.status)),
    );
    for (let i = 0; i < 4; i += 1) await request(ctx.server).get('/api/health');

    ctx.server.off('listening', onListening);

    // The positive control: the requests really were served, so a zero below means
    // "supertest added no listener", not "nothing ran".
    expect(statuses).toHaveLength(20);
    for (const s of statuses) expect(s).toBe(200);

    expect(listenEvents).toBe(0);
    expect(ctx.server.listening).toBe(true);
    expect((ctx.server.address() as AddressInfo).port).toBe(before);
  });

  it('releases the port on app.close(), so 190 spec files do not leak 190 listeners', async () => {
    const own = await bootApp();
    const port = (own.server.address() as AddressInfo).port;
    expect(own.server.listening).toBe(true);
    expect(port).not.toBe((ctx.server.address() as AddressInfo).port);

    await own.app.close();

    expect(own.server.listening).toBe(false);
    expect(own.server.address()).toBeNull();
  });
});
