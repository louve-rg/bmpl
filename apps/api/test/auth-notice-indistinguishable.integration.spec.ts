/**
 * MDF-24 — password reset and verification resend must not reveal whether an
 * address has an account. A uniform body is only half of that: if the account
 * path sends mail and the no-account path returns at once, response time tells
 * them apart. So this spec compares the two paths on EVERYTHING a caller can
 * observe — status, body, headers — and on the two things a caller can infer:
 * how many times the mail transport was used, and how long the request took
 * (with the transport slowed to a known delay so a missing send is unmistakable).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import type { MockInstance } from 'vitest';
import { EmailService } from '../src/email/email.service';
import { bootApp, resetDb, seedRoles, type TestContext } from './helpers';

const SEND_DELAY_MS = 150;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const VOLATILE_HEADERS = new Set(['date', 'etag', 'x-request-id', 'set-cookie']);

let ctx: TestContext;
let sendSpy: MockInstance<EmailService['send']>;
const recipients = () => sendSpy.mock.calls.map((c) => (c[0] as { to: string }).to);

beforeAll(async () => {
  ctx = await bootApp();
  await resetDb(ctx.prisma);
  await seedRoles(ctx.prisma);
});
afterAll(async () => {
  await ctx.app.close();
});
// Installed per test: the vitest config restores spies between tests.
beforeEach(() => {
  sendSpy = vi.spyOn(ctx.app.get(EmailService), 'send').mockImplementation(async () => {
    await sleep(SEND_DELAY_MS); // a real provider round trip, made large and constant
    return true;
  });
});

const register = (email: string) =>
  request(ctx.server).post('/api/auth/register').send({ email, password: 'CustomerPass123', firstName: 'N', lastName: 'T', acceptedTerms: true });

interface Observed {
  status: number;
  body: unknown;
  headers: Record<string, string>;
  ms: number;
  sends: string[];
}

async function observe(route: string, email: string): Promise<Observed> {
  sendSpy.mockClear();
  const t0 = performance.now();
  const res = await request(ctx.server).post(`/api/auth/${route}`).send({ email });
  const ms = performance.now() - t0;
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(res.headers)) if (!VOLATILE_HEADERS.has(k)) headers[k] = String(v);
  return { status: res.status, body: res.body, headers, ms, sends: recipients() };
}

const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]!;

/** A realistic spread of "what the address is": each is a case an attacker must not be able to tell apart. */
async function seedCases() {
  const tag = Math.random().toString(36).slice(2, 8);
  const real = `ind_real_${tag}@example.bz`; // unverified, live account: the path that really sends
  const verified = `ind_verified_${tag}@example.bz`;
  const deleted = `ind_deleted_${tag}@example.bz`;
  const unknown = `ind_nobody_${tag}@example.bz`;
  for (const e of [real, verified, deleted]) expect((await register(e)).status).toBe(201);
  await ctx.prisma.user.update({ where: { email: verified }, data: { emailVerifiedAt: new Date() } });
  await ctx.prisma.user.update({ where: { email: deleted }, data: { deletedAt: new Date() } });
  return { real, verified, deleted, unknown };
}

describe.each([
  ['forgot-password', ['real', 'verified'] as const], // verified accounts still get a reset
  ['resend-verification', ['real'] as const], // only an unverified live account gets mail
])('%s', (route, sendingCases) => {
  it('answers a real, a verified, a deleted and an unknown address identically in status, body and headers', async () => {
    const c = await seedCases();
    const seen = {
      real: await observe(route, c.real),
      verified: await observe(route, c.verified),
      deleted: await observe(route, c.deleted),
      unknown: await observe(route, c.unknown),
    };
    expect(seen.real.status).toBe(201);
    for (const k of ['verified', 'deleted', 'unknown'] as const) {
      expect(seen[k].status).toBe(seen.real.status);
      expect(seen[k].body).toEqual(seen.real.body);
      expect(seen[k].headers).toEqual(seen.real.headers);
    }
  });

  it('uses the mail transport exactly once for every case, so the work done does not reveal the account', async () => {
    const c = await seedCases();
    for (const name of ['real', 'verified', 'deleted', 'unknown'] as const) {
      const o = await observe(route, c[name]);
      expect(o.sends, name).toHaveLength(1);
      // Control: where mail is genuinely owed it goes to the caller's address; elsewhere to the reserved sink.
      if ((sendingCases as readonly string[]).includes(name)) expect(o.sends[0], name).toBe(c[name]);
      else expect(o.sends[0], name).toBe('timing-guard@example.invalid');
    }
  });

  it('takes the same time whether or not the address has an account', async () => {
    const c = await seedCases();
    const times: Record<string, number[]> = { real: [], verified: [], deleted: [], unknown: [] };
    for (let i = 0; i < 5; i++) {
      for (const name of ['real', 'verified', 'deleted', 'unknown'] as const) times[name]!.push((await observe(route, c[name])).ms);
    }
    const m = Object.fromEntries(Object.entries(times).map(([k, v]) => [k, median(v)]));
    // Every path paid the (slowed) send: none returns early. A path that skipped it would sit ~150 ms lower.
    for (const k of Object.keys(m)) expect(m[k], k).toBeGreaterThanOrEqual(SEND_DELAY_MS);
    // And the spread between the paths is small next to the send delay.
    const spread = Math.max(...Object.values(m)) - Math.min(...Object.values(m));
    expect(spread).toBeLessThan(SEND_DELAY_MS / 2);
  });

  it('control: the real path really does issue a token, the unknown and deleted paths issue none', async () => {
    const c = await seedCases();
    const count = () =>
      route === 'forgot-password' ? ctx.prisma.passwordResetToken.count() : ctx.prisma.emailVerificationToken.count();
    const before = await count();
    await observe(route, c.unknown);
    await observe(route, c.deleted);
    expect(await count()).toBe(before);
    await observe(route, c.real);
    expect(await count()).toBe(before + 1);
  });
});
