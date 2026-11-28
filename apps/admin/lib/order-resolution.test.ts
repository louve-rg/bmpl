import { describe, expect, it } from 'vitest';
import { moneyEffect, reasonError } from './order-resolution';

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
    expect(moneyEffect(pay([hold('AUTHORIZED', 5500)]))).toContain('$55.00 held in escrow returns to the customer');
  });
  it('says no money moves for a plain wallet hold', () => {
    expect(moneyEffect(pay([hold('HELD', 5500)]))).toContain('none moves back');
  });
  it('says nothing is held when there is no payment or only released holds', () => {
    expect(moneyEffect(null)).toContain('none moves');
    expect(moneyEffect(pay([hold('RELEASED', 5500)]))).toContain('none moves');
  });
});
