/**
 * MDF-1199. WalletTransaction.isTest has no database default, so a writer that forgets to decide which world a
 * row belongs to fails instead of producing a row that reads as real money. (The service path was already safe:
 * WalletService.postTransaction takes `isTest: boolean` as a required parameter, asserted in
 * financial-activation.tripwire.spec.ts. This pins the DATABASE half, which that source-text scanner cannot.)
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bootApp, resetDb, type TestContext } from './helpers';

let ctx: TestContext;
beforeAll(async () => {
  ctx = await bootApp();
  await resetDb(ctx.prisma);
});
afterAll(async () => { await ctx.app.close(); });

describe('wallet_transactions.isTest must be decided by the writer', () => {
  it('the column is NOT NULL and carries no default', async () => {
    const rows = await ctx.prisma.$queryRaw<Array<{ is_nullable: string; column_default: string | null }>>`
      SELECT is_nullable, column_default FROM information_schema.columns
      WHERE table_schema = current_schema() AND table_name = 'wallet_transactions' AND column_name = 'isTest'`;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toEqual({ is_nullable: 'NO', column_default: null });
  });

  it('a raw insert that omits isTest is rejected, and one that states it is accepted', async () => {
    await expect(
      ctx.prisma.$executeRaw`INSERT INTO wallet_transactions (id, type, status, currency) VALUES ('mdf1199-omit', 'TOPUP', 'POSTED', 'BZD')`,
    ).rejects.toThrow(/23502/); // not_null_violation: isTest is the only required column left unset
    await expect(
      ctx.prisma.$executeRaw`INSERT INTO wallet_transactions (id, type, status, currency, "isTest") VALUES ('mdf1199-stated', 'TOPUP', 'POSTED', 'BZD', true)`,
    ).resolves.toBe(1);
    await ctx.prisma.$executeRaw`DELETE FROM wallet_transactions WHERE id = 'mdf1199-stated'`;
  });
});
