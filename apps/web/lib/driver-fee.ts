import { money } from './money';

/**
 * A driver job's fee (MDF-1757). Marketplace jobs carry their vendor order's
 * currency. A shipment leg has none yet (schema gap, MDF-1758), so for those the
 * API sends `currency: null` and the amount keeps its old bare-$ form until that
 * column lands -- no currency is guessed. Remove the null branch with MDF-1758.
 */
export const driverFee = (minor: number, currency: string | null): string =>
  currency ? money(minor, currency) : `$${(minor / 100).toFixed(2)}`;
