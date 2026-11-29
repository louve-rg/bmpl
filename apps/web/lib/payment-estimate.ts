/**
 * Monthly payment ESTIMATE for a for-sale listing: standard amortisation of
 * (price - down payment) over `years` at an annual rate the BUYER types in.
 * The rate has NO default: BML does not know any lender's rate, so none is invented.
 * Works in whole minor units of the listing's own currency; never converts currency.
 * This is arithmetic on the user's inputs, not a loan offer and not a valuation.
 */
export interface PaymentEstimateInput {
  /** Listing price in minor units (cents). */
  priceMinor: number;
  /** Down payment as a whole percent 0-90. */
  downPaymentPercent: number;
  /** Annual interest rate in percent, e.g. 8.5. Must be >= 0. */
  annualRatePercent: number;
  /** Term in whole years, 1-40. */
  years: number;
}

export interface PaymentEstimate {
  downPaymentMinor: number;
  loanMinor: number;
  monthlyMinor: number;
  totalInterestMinor: number;
}

export function estimateMonthlyPayment(i: PaymentEstimateInput): PaymentEstimate | null {
  const { priceMinor, downPaymentPercent, annualRatePercent, years } = i;
  if (![priceMinor, downPaymentPercent, annualRatePercent, years].every(Number.isFinite)) return null;
  if (priceMinor <= 0 || downPaymentPercent < 0 || downPaymentPercent > 90) return null;
  if (annualRatePercent < 0 || annualRatePercent > 100 || !Number.isInteger(years) || years < 1 || years > 40) return null;
  const downPaymentMinor = Math.round((priceMinor * downPaymentPercent) / 100);
  const loanMinor = priceMinor - downPaymentMinor;
  const n = years * 12;
  const r = annualRatePercent / 100 / 12;
  const monthly = r === 0 ? loanMinor / n : (loanMinor * r) / (1 - Math.pow(1 + r, -n));
  const monthlyMinor = Math.round(monthly);
  return { downPaymentMinor, loanMinor, monthlyMinor, totalInterestMinor: Math.round(monthly * n) - loanMinor };
}
