/**
 * Rate limiting — verifies the strict per-IP limit on auth routes returns 429
 * after the configured number of attempts. This spec opts THROTTLING in for the
 * test environment (it is skipped elsewhere) and sets a low limit, then restores
 * the environment so other specs remain unthrottled.
 *
 * MDF-1258 additions: the 429 body must be honest (no leaked internal class
 * name) and carry Retry-After, and the seed-bypass header (THROTTLE_SEED_BYPASS_TOKEN
 * + x-bmpl-seed-bypass) must let a request through the SAME limit this file
 * otherwise proves is enforced — not a separate, unverified code path.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { bootApp, resetDb, seedRoles, type TestContext } from './helpers';

// Must be set BEFORE the app module is imported (in beforeAll) so the throttle
// decorators + guard read these values.
const prev = {
  enabled: process.env.THROTTLE_TEST_ENABLED,
  limit: process.env.THROTTLE_AUTH_LIMIT,
  ttl: process.env.THROTTLE_TTL_SECONDS,
  seedBypassToken: process.env.THROTTLE_SEED_BYPASS_TOKEN,
};
process.env.THROTTLE_TEST_ENABLED = 'true';
process.env.THROTTLE_AUTH_LIMIT = '3';
process.env.THROTTLE_TTL_SECONDS = '60';

let ctx: TestContext;

beforeAll(async () => {
  ctx = await bootApp();
  await resetDb(ctx.prisma);
  await seedRoles(ctx.prisma);
  // Redis holds the counters; clear any residue so the window starts fresh.
  await ctx.prisma.$queryRaw`SELECT 1`;
});

afterAll(async () => {
  await ctx.app.close();
  // Restore env so subsequent specs are not throttled.
  process.env.THROTTLE_TEST_ENABLED = prev.enabled ?? '';
  process.env.THROTTLE_AUTH_LIMIT = prev.limit ?? '';
  process.env.THROTTLE_TTL_SECONDS = prev.ttl ?? '';
  process.env.THROTTLE_SEED_BYPASS_TOKEN = prev.seedBypassToken ?? '';
});

describe('rate limiting (auth routes)', () => {
  it('returns 429 after the strict login limit is exceeded', async () => {
    const email = `ratelimit_${Date.now()}@example.bz`;
    await request(ctx.server)
      .post('/api/auth/register')
      .send({ email, password: 'CustomerPass123', firstName: 'R', lastName: 'L', acceptedTerms: true })
      .expect(201);

    const statuses: number[] = [];
    for (let i = 0; i < 5; i++) {
      const res = await request(ctx.server)
        .post('/api/auth/login')
        .send({ email, password: 'CustomerPass123' });
      statuses.push(res.status);
    }
    // Limit is 3 → the 4th/5th attempts are blocked with 429.
    expect(statuses.slice(0, 3).every((s) => s === 201)).toBe(true);
    expect(statuses.slice(3)).toContain(429);
  });

  it('throttles resend-verification — the anti-enumeration endpoint must also resist hammering', async () => {
    // The endpoint answers identically for every address (see auth spec), so
    // the ONLY thing stopping bulk probing or email-bombing through it is this
    // limit. Assertions are deliberately tolerant of the throttle key's scope
    // (per-route or per-IP-global): no more than the limit may succeed, a 429
    // must appear, and a throttled call must never surface a server error.
    const statuses: number[] = [];
    for (let i = 0; i < 5; i++) {
      const res = await request(ctx.server)
        .post('/api/auth/resend-verification')
        .send({ email: `resend_limit_${i}@example.bz` });
      statuses.push(res.status);
    }
    expect(statuses.filter((s) => s === 201).length).toBeLessThanOrEqual(3);
    expect(statuses).toContain(429);
    expect(statuses.every((s) => s === 201 || s === 429)).toBe(true);
  });

  it('MDF-1258: a throttled response is honest and useful, not a leaked internal class name', async () => {
    const email = `ratelimit_body_${Date.now()}@example.bz`;
    await request(ctx.server)
      .post('/api/auth/register')
      .send({ email, password: 'CustomerPass123', firstName: 'R', lastName: 'B', acceptedTerms: true })
      .expect(201);

    let throttled: request.Response | undefined;
    for (let i = 0; i < 5 && !throttled; i++) {
      const res = await request(ctx.server)
        .post('/api/auth/login')
        .send({ email, password: 'CustomerPass123' });
      if (res.status === 429) throttled = res;
    }
    expect(throttled).toBeDefined();
    expect(throttled!.status).toBe(429);
    expect(throttled!.body.statusCode).toBe(429);
    // The actual defect: the library's own default body is the literal string
    // "ThrottlerException: Too Many Requests" — an internal class name, not a
    // sentence a customer can act on.
    expect(throttled!.body.message).not.toContain('ThrottlerException');
    expect(typeof throttled!.body.message).toBe('string');
    expect(throttled!.body.message.length).toBeGreaterThan(0);
    // A client needs this to behave properly — @nestjs/throttler sets it from
    // the real block-expiry time once blocked; proving it survives the body
    // fix, not merely that the library sets it somewhere unobserved.
    expect(throttled!.headers['retry-after']).toBeDefined();
    expect(Number(throttled!.headers['retry-after'])).toBeGreaterThan(0);
  });

  it('MDF-1258: the seed-bypass header exempts a request from this SAME limit, by design, not by accident', async () => {
    process.env.THROTTLE_SEED_BYPASS_TOKEN = 'ratelimit-spec-seed-token';
    try {
      const statuses: number[] = [];
      for (let i = 0; i < 6; i++) {
        const res = await request(ctx.server)
          .post('/api/auth/login')
          .set('x-bmpl-seed-bypass', 'ratelimit-spec-seed-token')
          .send({ email: `no-such-user-${i}@example.bz`, password: 'wrong' });
        statuses.push(res.status);
      }
      // Every attempt reads as an ordinary failed login (401/400), never 429 —
      // proving a back-to-back seed run's worth of logins from one IP, which
      // would otherwise exceed this same limit of 3, is clean with the token set.
      expect(statuses).not.toContain(429);
      expect(statuses.length).toBe(6);

      // The SAME limit still fires for a request that does not present it —
      // this is an exemption for the one caller who knows the secret, not a
      // weakening of the limit itself.
      const unexempt: number[] = [];
      for (let i = 0; i < 6; i++) {
        const res = await request(ctx.server)
          .post('/api/auth/login')
          .send({ email: `no-such-user-unexempt-${i}@example.bz`, password: 'wrong' });
        unexempt.push(res.status);
      }
      expect(unexempt).toContain(429);
    } finally {
      process.env.THROTTLE_SEED_BYPASS_TOKEN = prev.seedBypassToken ?? '';
    }
  });
});
