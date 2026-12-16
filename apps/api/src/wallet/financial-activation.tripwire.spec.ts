/**
 * TRIPWIRE: nothing may move money around the activation gate.
 *
 * The real-money gate lives inside WalletService.postTransaction, the single
 * writer of ledger transactions. This test scans the API source and fails
 * LOUDLY when a change would route around it. If it fails, do not edit the
 * allowlists to make it pass: route the new movement through
 * WalletService.postTransaction instead, and get the owner's approval for any
 * new money-movement site (root CLAUDE.md section 4).
 */
import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

const SRC = join(__dirname, '..');

function sources(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) sources(p, out);
    else if (p.endsWith('.ts') && !/\.(spec|test)\.ts$/.test(p)) out.push(p);
  }
  return out;
}

const files = sources(SRC).map((p) => ({ rel: relative(SRC, p).split(sep).join('/'), text: readFileSync(p, 'utf8') }));
const filesWith = (re: RegExp) => files.filter((f) => re.test(f.text)).map((f) => f.rel).sort();

// Every file that may post to the ledger. A new entry is a new money-movement
// site and needs explicit owner approval, not just a green test.
const POSTING_SITES = ['payments/payments.service.ts', 'settlement/settlement.service.ts', 'wallet/wallet.service.ts'];

describe('financial activation tripwire', () => {
  it('only WalletService writes ledger transactions or entries', () => {
    expect(filesWith(/walletTransaction\s*\.\s*(create|createMany|upsert|update|updateMany)\b/)).toEqual(['wallet/wallet.service.ts']);
    expect(filesWith(/walletLedgerEntry\s*\.\s*(create|createMany|upsert|update|updateMany|delete|deleteMany)\b/)).toEqual([]);
  });

  it('only WalletService writes a cached wallet balance', () => {
    const writers = filesWith(/cachedBalanceMinor\s*:\s*\{\s*(increment|decrement|set)|cachedBalanceMinor\s*:\s*(?!true\b|false\b)[^{\s]/); // `: true` is a Prisma select (a read), not a write
    expect(writers.filter((f) => f !== 'wallet/wallet.service.ts')).toEqual([]);
  });

  it('postTransaction is only called from the known posting sites', () => {
    expect(filesWith(/\bpostTransaction\s*\(/)).toEqual(POSTING_SITES);
  });

  it('nothing may call the per-call gate helper with a literal', () => {
    // The old per-call boolean gated nothing (every caller passed true).
    expect(filesWith(/assertMoneyMovementEnabled\s*\(/)).toEqual([]);
  });

  it('postTransaction has no "enabled" parameter and requires isTest', () => {
    const wallet = files.find((f) => f.rel === 'wallet/wallet.service.ts')!.text;
    const sig = /async postTransaction\(([^)]*)\)/.exec(wallet)?.[1] ?? '';
    expect(sig).toMatch(/isTest: boolean/);
    expect(sig).not.toMatch(/enabled/);
    expect(sig).not.toMatch(/isTest\s*=/); // no default: a forgotten flag must not compile
  });

  it('postTransaction consults the activation gate for real money', () => {
    const wallet = files.find((f) => f.rel === 'wallet/wallet.service.ts')!.text;
    const body = wallet.slice(wallet.indexOf('async postTransaction('));
    const gateAt = body.indexOf('assertRealMoneyAllowed');
    const createAt = body.indexOf('walletTransaction.create');
    expect(gateAt).toBeGreaterThan(-1);
    expect(gateAt).toBeLessThan(createAt); // checked BEFORE anything is written
  });

  it('postTransaction balances the draft before writing anything', () => {
    // MDF-1817. assertBalanced's four refusals (UNBALANCED, EMPTY,
    // SINGLE_SIDED, NON_POSITIVE_AMOUNT) are proven as a PURE FUNCTION in
    // packages/wallet/src/index.test.ts, and proven to map to the right HTTP
    // status in src/common/ledger-error.filter.spec.ts. Neither notices if the
    // CALL goes missing from the one sanctioned posting path: before MDF-1817
    // every draft in the whole test corpus was balanced, so deleting
    // `assertBalanced(draft)` reddened nothing anywhere. Same check, and the
    // same ordering argument, as the activation gate above.
    const wallet = files.find((f) => f.rel === 'wallet/wallet.service.ts')!.text;
    const body = wallet.slice(wallet.indexOf('async postTransaction('));
    const balanceAt = body.indexOf('assertBalanced(');
    const createAt = body.indexOf('walletTransaction.create');
    expect(balanceAt).toBeGreaterThan(-1);
    expect(balanceAt).toBeLessThan(createAt); // refused BEFORE anything is written
  });

  it('no code path turns real-money activation on', () => {
    const svc = files.find((f) => f.rel === 'wallet/financial-activation.service.ts')!.text;
    expect(svc).not.toMatch(/data\s*:\s*\{[^}]*realMoneyEnabled\s*:\s*true/);
    expect(svc).not.toMatch(/create\s*:\s*\{[^}]*realMoneyEnabled\s*:\s*true/);
    expect(filesWith(/financialActivation\s*\.\s*(create|upsert|update|updateMany|delete)\b/)).toEqual(['wallet/financial-activation.service.ts']);
  });
});
