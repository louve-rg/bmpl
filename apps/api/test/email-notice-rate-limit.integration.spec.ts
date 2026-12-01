/**
 * MDF-24 — per-ADDRESS ceiling on password-reset / verification-resend requests.
 * Own file and boot so EMAIL_NOTICE_ADDRESS_LIMIT can be set low, and the per-IP
 * guard is set high to take it out of the picture: what is observed here is this
 * mechanism only. The cap must be identical for real and unknown addresses, or
 * the limiter itself becomes an existence oracle.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import type { MockInstance } from 'vitest';
import { EmailService } from '../src/email/email.service';
import { RedisService } from '../src/redis/redis.service';
import { bootApp, resetDb, seedRoles, type TestContext } from './helpers';

const prev = {
  enabled: process.env.THROTTLE_TEST_ENABLED,
  authLimit: process.env.THROTTLE_AUTH_LIMIT,
  ttl: process.env.THROTTLE_TTL_SECONDS,
  addressLimit: process.env.EMAIL_NOTICE_ADDRESS_LIMIT,
};
process.env.THROTTLE_TEST_ENABLED = 'true';
process.env.THROTTLE_AUTH_LIMIT = '1000';
process.env.THROTTLE_TTL_SECONDS = '60';
process.env.EMAIL_NOTICE_ADDRESS_LIMIT = '3';

let ctx: TestContext;
let sendSpy: MockInstance<EmailService['send']>;
const tag = Math.random().toString(36).slice(2, 8);

beforeAll(async () => {
  ctx = await bootApp();
  await resetDb(ctx.prisma);
  await seedRoles(ctx.prisma);
  // main.ts trusts one proxy hop; the test app does not unless told. Do the same so each request can
  // carry its own client address (below) and this spec exercises the PER-ADDRESS cap alone, with the
  // per-IP bucket (which ratelimit.integration.spec leaves blocked in the shared Redis) out of play.
  ctx.app.getHttpAdapter().getInstance().set('trust proxy', 1);
});
beforeEach(() => {
  sendSpy = vi.spyOn(ctx.app.get(EmailService), 'send').mockResolvedValue(true); // per test: the config restores spies
});
afterAll(async () => {
  await ctx.app.close();
  for (const [k, v] of Object.entries({
    THROTTLE_TEST_ENABLED: prev.enabled,
    THROTTLE_AUTH_LIMIT: prev.authLimit,
    THROTTLE_TTL_SECONDS: prev.ttl,
    EMAIL_NOTICE_ADDRESS_LIMIT: prev.addressLimit,
  })) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

let nextClient = 0;
/** A fresh client address per request, so the per-IP guard never limits this spec. */
const clientIp = () => `10.${Number.parseInt(tag, 36) % 250}.${Math.floor(nextClient / 250)}.${nextClient++ % 250}`;
const post = (route: string, email: string) => request(ctx.server).post(`/api/auth/${route}`).set('X-Forwarded-For', clientIp()).send({ email });
const signUp = (email: string) =>
  request(ctx.server)
    .post('/api/auth/register')
    .set('X-Forwarded-For', clientIp())
    .send({ email, password: 'CustomerPass123', firstName: 'L', lastName: 'R', acceptedTerms: true });
const shape = async (route: string, email: string) => {
  const r = await post(route, email);
  return { status: r.status, body: r.body };
};

describe('per-address notice rate limit (MDF-24)', () => {
  it('stops sending after the limit, and a real address and an unknown one are capped identically', async () => {
    const real = `lim_real_${tag}@example.bz`;
    const unknown = `lim_nobody_${tag}@example.bz`;
    await signUp(real);

    const tokensBefore = await ctx.prisma.passwordResetToken.count();
    sendSpy.mockClear();
    const realShapes = [];
    for (let i = 0; i < 6; i++) realShapes.push(await shape('forgot-password', real));
    // Sends start in the background: wait for them rather than guess how long that takes.
    await vi.waitFor(() => expect(sendSpy.mock.calls.length).toBe(3), { timeout: 3000 });
    const realSends = sendSpy.mock.calls.length;
    const realTokens = (await ctx.prisma.passwordResetToken.count()) - tokensBefore;

    sendSpy.mockClear();
    const unknownShapes = [];
    for (let i = 0; i < 6; i++) unknownShapes.push(await shape('forgot-password', unknown));
    await new Promise((r) => setTimeout(r, 60));
    const unknownSends = sendSpy.mock.calls.length;

    // The caller sees the same thing for every request, capped or not, real or not...
    expect(realShapes).toEqual(unknownShapes);
    expect(new Set(realShapes.map((s) => JSON.stringify(s))).size).toBe(1);
    // ...while the work behind it stops at the limit (3 tokens, 3 mails for the real address).
    expect(realTokens).toBe(3);
    expect(realSends).toBe(3);
    expect(unknownSends).toBe(0); // an unknown address never has mail sent, capped or not
  });

  it('applies the same cap to resend-verification and counts the routes separately', async () => {
    const email = `lim_resend_${tag}@example.bz`;
    await signUp(email);
    const before = await ctx.prisma.emailVerificationToken.count();
    for (let i = 0; i < 6; i++) await post('resend-verification', email);
    expect((await ctx.prisma.emailVerificationToken.count()) - before).toBe(3);
    // Exhausting one route did not use up the other: forgot-password still works for this address.
    const resets = await ctx.prisma.passwordResetToken.count();
    await post('forgot-password', email);
    expect(await ctx.prisma.passwordResetToken.count()).toBe(resets + 1);
  });

  it('is per address: another address, and the same address in another case, are counted correctly', async () => {
    const a = `lim_a_${tag}@example.bz`;
    const b = `lim_b_${tag}@example.bz`;
    for (const e of [a, b]) {
      await signUp(e);
    }
    const before = await ctx.prisma.passwordResetToken.count();
    for (let i = 0; i < 5; i++) await post('forgot-password', a);
    expect((await ctx.prisma.passwordResetToken.count()) - before).toBe(3); // a is capped
    await post('forgot-password', b);
    expect((await ctx.prisma.passwordResetToken.count()) - before).toBe(4); // b is untouched by a's cap
    // Upper-casing the address does not buy a fresh allowance: it lands on the same counter.
    const redis = ctx.app.get(RedisService).client;
    const keysBefore = (await redis.keys('email-notice-limit:forgot-password:*')).length;
    await post('forgot-password', a.toUpperCase());
    expect((await redis.keys('email-notice-limit:forgot-password:*')).length).toBe(keysBefore);
  });

  it('stores no email address in Redis', async () => {
    const keys = await ctx.app.get(RedisService).client.keys('email-notice-limit:*');
    expect(keys.length).toBeGreaterThan(0);
    for (const k of keys) expect(k).not.toMatch(/@|example/);
  });
});
