import { money } from './money';

/**
 * A driver job's fee (MDF-1757). Marketplace jobs carry their vendor order's
 * currency. A shipment leg has none yet (schema gap, MDF-1758), so for those the
 * API sends `currency: null` and the amount keeps its old bare-$ form until that
 * column lands -- no currency is guessed. Remove the null branch with MDF-1758.
 */
export const driverFee = (minor: number, currency: string | null): string =>
  currency ? money(minor, currency) : amountWithoutCurrency(minor);

/**
 * THE one place an amount is shown with no currency, for a record that genuinely
 * carries none (MDF-1635). Today that is a shipment leg's driver fee and a
 * return/reroute proposal's price: neither table has a currency column
 * (MDF-1758). Nothing is guessed into BZ$ or US$. When MDF-1758 lands, delete
 * this function and pass the record's own currency to `money()` at its call
 * sites (driverFee's null branch, the shipping detail fee, routing-proposal
 * confirmLabel) -- that is the whole change.
 */
export const amountWithoutCurrency = (minor: number): string => `$${(minor / 100).toFixed(2)}`;
