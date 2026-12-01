import { describe, expect, it } from 'vitest';
import { moneyEffect, reasonError, returnedAmountSentence } from './order-resolution';

const hold = (status: string, amountMinor: number) => ({ id: 'h', status, amountMinor, authorizedAt: null, releasedAt: null });
const pay = (holds: ReturnType<typeof hold>[]) => ({ id: 'p', paymentNumber: 'PAY-1', status: 'AUTHORIZED', amountMinor: 5500, holds });

describe('reasonError', () => {
  it('matches the API rule: 4 to 500 characters after trimming', () => {
    expect(reasonError('')).not.toBeNull();
    expect(reasonError('  abc ')).not.toBeNull();
    expect(reasonError('abcd')).toBeNull();
    expect(reasonError('x'.repeat(500))).toBeNull();
    expect(reasonError('x'.repeat(501))).toMatch(/under 500/);
  });
});

describe('moneyEffect', () => {
  it('says escrowed money returns to the customer when a hold is authorized', () => {
    expect(moneyEffect(pay([hold('AUTHORIZED', 5500)]), 'BZD')).toContain('BZ$55.00 held in escrow returns to the customer');
  });
  it('says no money moves for a plain wallet hold', () => {
    expect(moneyEffect(pay([hold('HELD', 5500)]), 'BZD')).toContain('none moves back');
  });
  it('says nothing is held when there is no payment or only released holds', () => {
    expect(moneyEffect(null, 'BZD')).toContain('none moves');
    expect(moneyEffect(pay([hold('RELEASED', 5500)]), 'BZD')).toContain('none moves');
  });
});

describe('returnedAmountSentence', () => {
  it('formats the amount the server says it returned (minor units)', () => {
    expect(returnedAmountSentence(2000, 'BZD')).toBe("BZ$20.00 was returned to the customer's wallet.");
    expect(returnedAmountSentence(4800, 'BZD')).toContain('BZ$48.00');
  });
  it('says nothing for null/undefined/NaN - never BZ$0.00, null or NaN', () => {
    for (const v of [null, undefined, Number.NaN]) expect(returnedAmountSentence(v, 'BZD')).toBeNull();
  });
  it('an explicit zero says no money had moved', () => {
    expect(returnedAmountSentence(0, 'BZD')).toBe('No money had moved, so none was returned.');
  });
});
