import { describe, it, expect } from 'vitest';
import { estimateMonthlyPayment } from './payment-estimate';

describe('estimateMonthlyPayment', () => {
  it('amortises like a standard loan (BZ$200,000 at 6% over 30 years = ~BZ$1,199.10)', () => {
    const e = estimateMonthlyPayment({ priceMinor: 20000000, downPaymentPercent: 0, annualRatePercent: 6, years: 30 })!;
    expect(e.monthlyMinor).toBe(119910);
    expect(e.loanMinor).toBe(20000000);
  });
  it('takes the down payment off the loan', () => {
    const e = estimateMonthlyPayment({ priceMinor: 20000000, downPaymentPercent: 20, annualRatePercent: 0, years: 20 })!;
    expect(e.downPaymentMinor).toBe(4000000);
    expect(e.loanMinor).toBe(16000000);
    expect(e.monthlyMinor).toBe(66667);
    expect(e.totalInterestMinor).toBe(0);
  });
  it('refuses nonsense instead of guessing', () => {
    expect(estimateMonthlyPayment({ priceMinor: 100, downPaymentPercent: 95, annualRatePercent: 5, years: 10 })).toBeNull();
    expect(estimateMonthlyPayment({ priceMinor: 100, downPaymentPercent: 10, annualRatePercent: NaN, years: 10 })).toBeNull();
    expect(estimateMonthlyPayment({ priceMinor: 100, downPaymentPercent: 10, annualRatePercent: 5, years: 0 })).toBeNull();
  });
});
