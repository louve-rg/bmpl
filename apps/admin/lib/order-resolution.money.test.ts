import { describe, expect, it } from 'vitest';
import { moneyEffect, returnedAmountSentence } from './order-resolution';

const hold = (status: string, amountMinor: number) => ({ id: 'h', status, amountMinor, authorizedAt: null, releasedAt: null });
const pay = (holds: ReturnType<typeof hold>[]) => ({ id: 'p', paymentNumber: 'PAY-1', status: 'X', amountMinor: 1, holds });

// Characterization: pins the money text printed today (bare "$", no currency label).
describe('returnedAmountSentence money (characterization)', () => {
  it('prints bare-$ amounts', () => {
    expect(returnedAmountSentence(123456, 'BZD')).toBe("BZ$1234.56 was returned to the customer's wallet.");
    expect(returnedAmountSentence(5, 'BZD')).toBe("BZ$0.05 was returned to the customer's wallet.");
    expect(returnedAmountSentence(250000, 'BZD')).toBe("BZ$2500.00 was returned to the customer's wallet.");
  });
  it('0 / null print no amount', () => {
    expect(returnedAmountSentence(0, 'BZD')).toBe('No money had moved, so none was returned.');
    expect(returnedAmountSentence(null, 'BZD')).toBeNull();
  });
});

describe('moneyEffect money (characterization)', () => {
  it('sums AUTHORIZED holds only, bare $', () => {
    expect(moneyEffect(pay([hold('AUTHORIZED', 123456), hold('AUTHORIZED', 5), hold('HELD', 250000)]), 'BZD')).toBe(
      "BZ$1234.61 held in escrow returns to the customer's wallet. The payment is cancelled.",
    );
    expect(moneyEffect(pay([hold('AUTHORIZED', 250000)]), 'BZD')).toBe(
      "BZ$2500.00 held in escrow returns to the customer's wallet. The payment is cancelled.",
    );
  });
  it('HELD-only prints no amount', () => {
    expect(moneyEffect(pay([hold('HELD', 123456)]), 'BZD')).toBe(
      "The customer's wallet hold is released and the payment is cancelled. No money has moved yet, so none moves back.",
    );
  });
});
