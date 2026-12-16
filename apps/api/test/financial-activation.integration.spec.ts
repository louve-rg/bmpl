/**
 * Financial activation control: real-money movement is OFF by default, is
 * refused centrally inside WalletService.postTransaction, the refusal is
 * audited, simulation money is unaffected, and the admin contract can only
 * ever turn the control off.
 *
 * Synthetic data only. Nothing here enables real money: the "both keys" tests
 * prove that ONE key alone is not enough, and no test sets both.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { randomUUID } from 'node:crypto';
import { LedgerError, type DraftTransaction } from '@bmpl/wallet';
import { bootApp, cookiesOf, resetDb, seedLimitedAdmin, seedRoles, seedSuperAdmin, type TestContext } from './helpers';
import { ENV } from '../src/config/config.module';
import { WalletService } from '../src/wallet/wallet.service';

let ctx: TestContext;
let wallet: WalletService;
let env: Record<string, unknown>;
let admin: string[];
let seq = 0;
const uniq = () => `${(seq += 1).toString(36)}${Date.now().toString(36)}`;

const get = (c: string[], p: string) => request(ctx.server).get(`/api/${p}`).set('Cookie', c);
const put = (c: string[], p: string, b: object) => request(ctx.server).put(`/api/${p}`).set('Cookie', c).send(b);

/** Two synthetic accounts and a balanced draft between them. */
async function draft(reference: string) {
  const a = await ctx.prisma.walletAccount.create({ data: { type: 'SYSTEM_ESCROW', currency: 'BZD' } });
  const b = await ctx.prisma.walletAccount.create({ data: { type: 'SYSTEM_TOPUP_CLEARING', currency: 'BZD' } });
  return {
    type: 'TOPUP' as const,
    currency: 'BZD' as const,
    reference,
    description: 'synthetic',
    lines: [
      { accountId: a.id, direction: 'CREDIT' as const, amountMinor: 500n },
      { accountId: b.id, direction: 'DEBIT' as const, amountMinor: 500n },
    ],
  };
}
const post = (d: Awaited<ReturnType<typeof draft>>, isTest: boolean) =>
  ctx.prisma.$transaction((tx) => wallet.postTransaction(tx, d, isTest));

beforeAll(async () => {
  ctx = await bootApp();
  await resetDb(ctx.prisma);
  await seedRoles(ctx.prisma);
  const a = await seedSuperAdmin(ctx.prisma);
  admin = cookiesOf(await request(ctx.server).post('/api/auth/login').send({ email: a.email, password: a.password }));
  wallet = ctx.app.get(WalletService);
  env = ctx.app.get(ENV);
});
afterAll(async () => {
  await ctx.app.close();
});
beforeEach(async () => {
  env.FINANCIAL_REAL_MONEY_ACTIVATION = 'disabled';
  await ctx.prisma.financialActivation.deleteMany();
});

describe('financial activation control', () => {
  it('A - defaults to OFF with no row at all, and an administrator can see that', async () => {
    const res = await get(admin, 'admin/wallet/financial-activation');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ realMoneyEnabled: false, envKeyEnabled: false, effective: false });
    expect(res.body).toHaveProperty('refusals24h');
    expect(res.body).toHaveProperty('lastRefusalAt');
  });

  it('B - refuses a real-money posting while OFF: nothing is written, and the refusal is audited', async () => {
    const reference = `fa-real-${uniq()}`;
    const d = await draft(reference);
    await expect(post(d, false)).rejects.toMatchObject({ name: 'LedgerError', code: 'MONEY_MOVEMENT_DISABLED' });
    expect(await ctx.prisma.walletTransaction.count({ where: { reference } })).toBe(0);
    // Survives the rolled-back transaction because it is written on its own connection.
    const rows = await ctx.prisma.auditLog.findMany({ where: { action: 'WALLET_MONEY_MOVEMENT_REFUSED' } });
    expect(rows.filter((r) => (r.newValue as { reference?: string })?.reference === reference)).toHaveLength(1);

    const status = await get(admin, 'admin/wallet/financial-activation');
    expect(status.body.refusals24h).toBeGreaterThanOrEqual(1);
    expect(status.body.lastRefusalAt).not.toBeNull();
  });

  it('C - a retried refusal for the same reference is audited once', async () => {
    const reference = `fa-retry-${uniq()}`;
    const d = await draft(reference);
    await expect(post(d, false)).rejects.toBeInstanceOf(LedgerError);
    await expect(post(d, false)).rejects.toBeInstanceOf(LedgerError);
    const rows = await ctx.prisma.auditLog.findMany({ where: { action: 'WALLET_MONEY_MOVEMENT_REFUSED' } });
    expect(rows.filter((r) => (r.newValue as { reference?: string })?.reference === reference)).toHaveLength(1);
  });

  it('D - simulation (isTest) money is NOT governed by the gate', async () => {
    const reference = `fa-test-${uniq()}`;
    const txn = await post(await draft(reference), true);
    expect(txn.status).toBe('POSTED');
    expect(txn.isTest).toBe(true);
  });

  it('E - one key is not enough: DB flag on with the env key off still refuses', async () => {
    await ctx.prisma.financialActivation.create({ data: { id: 'singleton', realMoneyEnabled: true } });
    env.FINANCIAL_REAL_MONEY_ACTIVATION = 'disabled';
    await expect(post(await draft(`fa-e-${uniq()}`), false)).rejects.toMatchObject({ code: 'MONEY_MOVEMENT_DISABLED' });
  });

  it('F - one key is not enough: env key on with the DB flag off (or absent) still refuses', async () => {
    env.FINANCIAL_REAL_MONEY_ACTIVATION = 'enabled';
    await expect(post(await draft(`fa-f1-${uniq()}`), false)).rejects.toMatchObject({ code: 'MONEY_MOVEMENT_DISABLED' });
    await ctx.prisma.financialActivation.create({ data: { id: 'singleton', realMoneyEnabled: false } });
    await expect(post(await draft(`fa-f2-${uniq()}`), false)).rejects.toMatchObject({ code: 'MONEY_MOVEMENT_DISABLED' });
  });

  it('G - the admin contract cannot turn real money ON', async () => {
    const res = await put(admin, 'admin/wallet/financial-activation', { enabled: true, reason: 'trying to switch it on' });
    expect(res.status).toBe(400);
    expect((await get(admin, 'admin/wallet/financial-activation')).body.realMoneyEnabled).toBe(false);
  });

  it('H - turning it OFF works, is audited once, and is idempotent', async () => {
    await ctx.prisma.financialActivation.create({ data: { id: 'singleton', realMoneyEnabled: true } });
    const res = await put(admin, 'admin/wallet/financial-activation', { enabled: false, reason: 'incident drill' });
    expect(res.status).toBe(200);
    expect(res.body.realMoneyEnabled).toBe(false);
    const again = await put(admin, 'admin/wallet/financial-activation', { enabled: false, reason: 'incident drill again' });
    expect(again.status).toBe(200);
    const rows = await ctx.prisma.auditLog.findMany({ where: { action: 'FINANCIAL_ACTIVATION_CHANGED' } });
    expect(rows).toHaveLength(1);
    expect(rows[0]!.previousValue).toEqual({ realMoneyEnabled: true });
    expect(rows[0]!.newValue).toEqual({ realMoneyEnabled: false });
    expect(rows[0]!.reason).toBe('incident drill');
    expect(rows[0]!.actorId).not.toBeNull();
  });

  it('I - requires a reason, and the right permission', async () => {
    expect((await put(admin, 'admin/wallet/financial-activation', { enabled: false })).status).toBe(400);
    const email = `fa-lim-${uniq()}@example.bz`;
    const lim = await seedLimitedAdmin(ctx.prisma, email, ['wallet.read']);
    const c = cookiesOf(await request(ctx.server).post('/api/auth/login').send({ email, password: lim.password }));
    expect((await get(c, 'admin/wallet/financial-activation')).status).toBe(200); // may read
    expect((await put(c, 'admin/wallet/financial-activation', { enabled: false, reason: 'no permission' })).status).toBe(403);
    expect((await request(ctx.server).get('/api/admin/wallet/financial-activation')).status).toBe(401);
  });

  // ---- wallet-to-wallet transfer (the seventh posting site) ----
  async function customer() {
    const email = `fa-c-${uniq()}@example.bz`;
    const reg = await request(ctx.server).post('/api/auth/register').send({ email, password: 'CustomerPass123', firstName: 'C', lastName: 'U', acceptedTerms: true });
    expect(reg.status).toBe(201);
    const u = await ctx.prisma.user.findUniqueOrThrow({ where: { email } });
    return { cookies: cookiesOf(reg), userId: u.id };
  }
  const acct = async (userId: string) =>
    (await ctx.prisma.walletAccount.findFirst({ where: { userId, type: 'USER', currency: 'BZD' } })) ??
    ctx.prisma.walletAccount.create({ data: { userId, type: 'USER', currency: 'BZD' } });
  /** Fixture only: a ledger credit written straight to the table with the given classification. */
  async function seedCredit(userId: string, amountMinor: bigint, isTest: boolean) {
    const a = await acct(userId);
    const clearing =
      (await ctx.prisma.walletAccount.findFirst({ where: { type: 'SYSTEM_TOPUP_CLEARING', userId: null, currency: 'BZD' } })) ??
      (await ctx.prisma.walletAccount.create({ data: { type: 'SYSTEM_TOPUP_CLEARING', currency: 'BZD' } }));
    await ctx.prisma.walletTransaction.create({
      data: {
        type: 'TOPUP', status: 'POSTED', currency: 'BZD', isTest, reference: `fa-seed-${uniq()}`, postedAt: new Date(),
        entries: { create: [{ accountId: a.id, direction: 'CREDIT', amountMinor }, { accountId: clearing.id, direction: 'DEBIT', amountMinor }] },
      },
    });
    await ctx.prisma.walletAccount.update({ where: { id: a.id }, data: { cachedBalanceMinor: { increment: amountMinor } } });
  }
  const send = (c: string[], to: string, amountMinor: number) =>
    request(ctx.server).post('/api/wallet/transfers').set('Cookie', c).send({ recipientUserId: to, amountMinor, idempotencyKey: randomUUID() });
  const transfersFrom = (userId: string) =>
    ctx.prisma.walletTransaction.count({ where: { type: 'TRANSFER', entries: { some: { account: { userId } } } } });

  it('J - a simulation transfer between simulation wallets still works while OFF', async () => {
    const s = await customer();
    const r = await customer();
    await seedCredit(s.userId, 10_000n, true);
    const res = await send(s.cookies, r.userId, 1_000);
    expect(res.status).toBe(201);
    expect(res.body.isTest).toBe(true);
  });

  it('K - a transfer of REAL-funded money is refused while OFF (same gate), nothing moves, refusal audited', async () => {
    const s = await customer();
    const r = await customer();
    await seedCredit(s.userId, 10_000n, false);
    const res = await send(s.cookies, r.userId, 1_000);
    expect(res.status).toBe(409);
    expect(await transfersFrom(s.userId)).toBe(0);
    const rows = await ctx.prisma.auditLog.findMany({ where: { action: 'WALLET_MONEY_MOVEMENT_REFUSED' } });
    expect(rows.some((x) => (x.newValue as { type?: string })?.type === 'TRANSFER')).toBe(true);
  });

  it('L - a MIXED transfer is refused whatever the gate says: simulation money never lands in a real-funded wallet', async () => {
    const s = await customer();
    const r = await customer();
    await seedCredit(s.userId, 10_000n, true);
    await seedCredit(r.userId, 5_000n, false); // recipient holds real money
    const res = await send(s.cookies, r.userId, 1_000);
    expect(res.status).toBe(409);
    expect(await transfersFrom(s.userId)).toBe(0);
  });
});

/**
 * MDF-1817: the double-entry balancing rule is WIRED INTO the one sanctioned
 * posting path, not merely correct in isolation.
 *
 * WHAT THIS CLAIMS, precisely: that the sanctioned posting path REFUSES a
 * malformed draft. It does not claim to prove the four refusal rules
 * themselves - those are already proven, as a pure function, in
 * packages/wallet/src/index.test.ts:24-60. What was never proven is that
 * anything CALLS them.
 *
 * WHY THIS EXISTS, which a green suite would never have told you. Before these
 * tests, exactly TWO places in the whole repository constructed a ledger draft,
 * and neither could notice the call going missing:
 *   1. packages/wallet/src/index.test.ts (l27, l39, l50, l59) calls
 *      assertBalanced DIRECTLY - blind to the call site by construction.
 *   2. this file, draft() above (l29-44) - the only draft that ever reached
 *      postTransaction, and it is BALANCED.
 * So deleting the assertBalanced(draft) call from wallet.service.ts reddened
 * nothing anywhere in the suite. That is an enumeration of every input, not a sampling:
 * a green run would only have shown that the tests somebody happened to run
 * missed it, whereas listing every draft shows none of them CAN catch it.
 *
 * The tripwire (src/wallet/financial-activation.tripwire.spec.ts) asserts the
 * call's position in the source. These assert its effect at runtime, and the
 * part a position check cannot give you: that a refused draft writes NOTHING,
 * rather than throwing after a partial write.
 *
 * Each draft below is deliberately malformed. None of them can move money -
 * that is the point - and all are between two synthetic SYSTEM accounts.
 */
describe('the balancing rule is enforced inside postTransaction', () => {
  /** Two synthetic system accounts to draw a malformed draft between. */
  async function accounts() {
    const a = await ctx.prisma.walletAccount.create({ data: { type: 'SYSTEM_ESCROW', currency: 'BZD' } });
    const b = await ctx.prisma.walletAccount.create({ data: { type: 'SYSTEM_TOPUP_CLEARING', currency: 'BZD' } });
    return [a.id, b.id] as const;
  }
  const malformed = (reference: string, lines: DraftTransaction['lines']): DraftTransaction & { reference: string } => ({
    type: 'TOPUP',
    currency: 'BZD',
    reference,
    description: 'synthetic malformed draft',
    lines,
  });
  const send = (d: DraftTransaction & { reference: string }) => ctx.prisma.$transaction((tx) => wallet.postTransaction(tx, d, true));
  const written = async () => ({
    transactions: await ctx.prisma.walletTransaction.count(),
    entries: await ctx.prisma.walletLedgerEntry.count(),
  });

  it('refuses an UNBALANCED draft - debits and credits that do not net to zero - and writes nothing', async () => {
    const [a, b] = await accounts();
    const before = await written();
    await expect(
      send(
        malformed(`unbalanced-${uniq()}`, [
          { accountId: a, direction: 'CREDIT', amountMinor: 500n },
          { accountId: b, direction: 'DEBIT', amountMinor: 400n },
        ]),
      ),
    ).rejects.toMatchObject({ name: 'LedgerError', code: 'UNBALANCED' });
    expect(await written()).toEqual(before);
  });

  it('refuses a SINGLE_SIDED draft - two credits and no debit - and writes nothing', async () => {
    const [a, b] = await accounts();
    const before = await written();
    await expect(
      send(
        malformed(`single-sided-${uniq()}`, [
          { accountId: a, direction: 'CREDIT', amountMinor: 500n },
          { accountId: b, direction: 'CREDIT', amountMinor: 500n },
        ]),
      ),
    ).rejects.toMatchObject({ name: 'LedgerError', code: 'SINGLE_SIDED' });
    expect(await written()).toEqual(before);
  });

  it('refuses a NON_POSITIVE_AMOUNT draft - a zero line that nets to zero and would otherwise look balanced - and writes nothing', async () => {
    const [a, b] = await accounts();
    const before = await written();
    // This one is the reason a net-zero check alone is not enough: the sum IS
    // zero, so only the per-line positivity rule can refuse it.
    await expect(
      send(
        malformed(`non-positive-${uniq()}`, [
          { accountId: a, direction: 'CREDIT', amountMinor: 0n },
          { accountId: b, direction: 'DEBIT', amountMinor: 0n },
        ]),
      ),
    ).rejects.toMatchObject({ name: 'LedgerError', code: 'NON_POSITIVE_AMOUNT' });
    expect(await written()).toEqual(before);
  });

  it('refuses an EMPTY draft - no lines at all - and writes nothing', async () => {
    const before = await written();
    await expect(send(malformed(`empty-${uniq()}`, []))).rejects.toMatchObject({ name: 'LedgerError', code: 'EMPTY' });
    expect(await written()).toEqual(before);
  });

  it('positive control: the SAME shape, balanced, posts - so the four refusals above are about the draft and not about this harness', async () => {
    const [a, b] = await accounts();
    const before = await written();
    const txn = await send(
      malformed(`balanced-control-${uniq()}`, [
        { accountId: a, direction: 'CREDIT', amountMinor: 500n },
        { accountId: b, direction: 'DEBIT', amountMinor: 500n },
      ]),
    );
    expect(txn.id).toBeTruthy();
    const after = await written();
    expect(after.transactions).toBe(before.transactions + 1);
    expect(after.entries).toBe(before.entries + 2);
  });
});
