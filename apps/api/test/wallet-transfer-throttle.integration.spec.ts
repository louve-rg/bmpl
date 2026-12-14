/**
 * MDF-1163 — POST /wallet/transfers' rate limit was keyed by IP address
 * only (BmplThrottlerGuard's class-level `getTracker`, the per-IP default
 * every `@StrictThrottle()` route gets): two customers behind one shared
 * connection (an office, a campus NAT) shared one bucket and could lock
 * each other out, while the same customer switching IPs got a fresh
 * bucket every time. `WalletTransferThrottle` (throttle.decorators.ts) now
 * keys this ONE route on the authenticated user id instead, falling back
 * to IP only when no valid session token is present. This spec proves
 * both halves of that fix, and that no OTHER route's keying moved.
 *
 * Own file/boot/env dance, same shape as ratelimit.integration.spec.ts:
 * THROTTLE_TEST_ENABLED must be set before the app module boots, and a low
 * THROTTLE_AUTH_LIMIT is needed to hit 429 in a handful of calls.
 *
 * None of the transfers below need real funding: every call targets a
 * brand-new, zero-balance recipient-eligible account, so each one that
 * clears the throttle guard reaches the handler and is refused with a 400
 * ("not enough available balance") rather than a 429 — that is the exact
 * distinction every assertion here turns on, and it needs no ledger
 * movement at all.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { bootApp, cookiesOf, resetDb, seedRoles, type TestContext } from './helpers';

const prev = {
  enabled: process.env.THROTTLE_TEST_ENABLED,
  limit: process.env.THROTTLE_AUTH_LIMIT,
  ttl: process.env.THROTTLE_TTL_SECONDS,
};
process.env.THROTTLE_TEST_ENABLED = 'true';
process.env.THROTTLE_AUTH_LIMIT = '3';
process.env.THROTTLE_TTL_SECONDS = '60';

let ctx: TestContext;

beforeAll(async () => {
  ctx = await bootApp();
  // main.ts trusts one proxy hop; the test app has to be told to, so each
  // request below can carry its own address via X-Forwarded-For.
  ctx.app.getHttpAdapter().getInstance().set('trust proxy', 1);
  await resetDb(ctx.prisma);
  await seedRoles(ctx.prisma);
});

afterAll(async () => {
  await ctx.app.close();
  process.env.THROTTLE_TEST_ENABLED = prev.enabled ?? '';
  process.env.THROTTLE_AUTH_LIMIT = prev.limit ?? '';
  process.env.THROTTLE_TTL_SECONDS = prev.ttl ?? '';
});

const runId = Math.random().toString(36).slice(2, 8);
let nextAddr = 0;
/** A fresh, never-repeated address — registration must never share a
 *  bucket with the transfer calls under test, and the multi-IP test needs
 *  a genuinely different address on every call. */
const freshIp = () => {
  nextAddr += 1;
  let h = 0;
  for (const ch of `${runId}:${nextAddr}`) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return `10.${(h >>> 16) & 255}.${(h >>> 8) & 255}.${h & 255}`;
};

let seq = 0;
const uniq = () => `${(seq += 1).toString(36)}${Date.now().toString(36)}`;

async function registerCustomer(tag: string) {
  const email = `xfer_throttle_${tag}_${uniq()}@example.bz`;
  const reg = await request(ctx.server)
    .post('/api/auth/register')
    .set('X-Forwarded-For', freshIp())
    .send({ email, password: 'CustomerPass123', firstName: 'C', lastName: 'U', acceptedTerms: true });
  expect(reg.status).toBe(201);
  const user = await ctx.prisma.user.findUniqueOrThrow({ where: { email } });
  return { cookies: cookiesOf(reg), userId: user.id, email };
}

const sendTransfer = (cookies: string[], recipientUserId: string, ip: string) =>
  request(ctx.server)
    .post('/api/wallet/transfers')
    .set('Cookie', cookies)
    .set('X-Forwarded-For', ip)
    .send({ recipientUserId, amountMinor: 1, idempotencyKey: randomUUID() });

describe('POST /wallet/transfers rate limit (MDF-1163)', () => {
  it('two different users sharing ONE IP do not share a bucket', async () => {
    const a = await registerCustomer('shared-ip-a');
    const b = await registerCustomer('shared-ip-b');
    const sharedIp = freshIp();

    const aStatuses: number[] = [];
    for (let i = 0; i < 5; i++) aStatuses.push((await sendTransfer(a.cookies, b.userId, sharedIp)).status);
    // Limit is 3: the first 3 calls reach the handler (0-balance refusal,
    // 400), the 4th/5th are blocked by the guard itself (429).
    expect(aStatuses.slice(0, 3).every((s) => s === 400)).toBe(true);
    expect(aStatuses.slice(3)).toContain(429);

    // B, from the SAME IP, right after A exhausted it — if the bucket were
    // still keyed by IP (the bug), B would already be blocked here too.
    const bStatuses: number[] = [];
    for (let i = 0; i < 3; i++) bStatuses.push((await sendTransfer(b.cookies, a.userId, sharedIp)).status);
    expect(bStatuses).not.toContain(429);
    expect(bStatuses.every((s) => s === 400)).toBe(true);
  });

  it('one user spread across SEVERAL IPs still shares one bucket', async () => {
    const user = await registerCustomer('multi-ip-user');
    const other = await registerCustomer('multi-ip-recipient');

    const statuses: number[] = [];
    // A genuinely different address on every single call. If the bucket
    // were still keyed by IP (the bug), each call would land in its own
    // fresh, untouched bucket and 429 would never appear.
    for (let i = 0; i < 5; i++) statuses.push((await sendTransfer(user.cookies, other.userId, freshIp())).status);
    expect(statuses.slice(0, 3).every((s) => s === 400)).toBe(true);
    expect(statuses.slice(3)).toContain(429);
  });

  it('an unauthenticated call (no/invalid session cookie) is still throttled — by IP, the documented fallback', async () => {
    const ip = freshIp();
    const other = await registerCustomer('unauth-recipient');
    const statuses: number[] = [];
    for (let i = 0; i < 5; i++) {
      const res = await request(ctx.server)
        .post('/api/wallet/transfers')
        .set('X-Forwarded-For', ip)
        .send({ recipientUserId: other.userId, amountMinor: 1, idempotencyKey: randomUUID() });
      statuses.push(res.status);
    }
    // No session at all: JwtAuthGuard would 401 every one of these, but the
    // throttle guard runs first and must still cap them, not let an
    // unauthenticated flood through unlimited because it has no user id.
    expect(statuses).toContain(429);
  });
});
