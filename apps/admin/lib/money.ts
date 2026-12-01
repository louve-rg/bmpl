/**
 * The admin money formatter. Amounts are INTEGER MINOR UNITS (cents), as the API returns them;
 * this is the only place that divides by 100.
 *
 * HOUSE CONVENTION: `BZ$` for BZD, `US$` for USD. NEVER a bare `$`, and NEVER a conversion
 * (no exchange rate exists in this product: a USD amount prints as US$, it is not turned into BZ$).
 *
 * The currency is a REQUIRED argument on purpose. A bare `$` was never evidence the amount is
 * BZD, so every call site must say which currency it is printing, from where the data came from:
 *  - a payload that carries `currency` passes it through (`money(p.amountMinor, p.currency)`);
 *  - a payload with no currency field passes 'BZD' only where the source column is BZD-only
 *    (see the comment at that site); `bzd()` / `bzdOrDash()` are the named shorthand for that.
 *
 * Two deliberately different shapes:
 *  - `money(n, c)`       — n is a number. It cannot be handed null, so an absent
 *                          amount can never silently print as a zero amount.
 *  - `moneyOrDash(n, c)` — table/detail cells where "not recorded" is real data:
 *                          null/undefined prints an em dash, never "BZ$0.00" / "null".
 *
 * Always two decimals (staff tables). This is NOT `formatBZD` from @bmpl/shared ("BZ$1,500",
 * whole amounts drop cents), which marketing and properties use.
 */
const PREFIX: Record<string, string> = { BZD: 'BZ$', USD: 'US$' };

/** The label for a currency code. An unknown code prints as its own code, never as a bare `$`. */
export const currencyPrefix = (currency: string): string => PREFIX[currency] ?? `${currency} `;

export const money = (minor: number, currency: string): string => `${currencyPrefix(currency)}${(minor / 100).toFixed(2)}`;

export const moneyOrDash = (minor: number | null | undefined, currency: string): string =>
  minor == null ? '—' : money(minor, currency);

/** BZD-only sources: see the provenance comment at each call site. */
export const bzd = (minor: number): string => money(minor, 'BZD');

export const bzdOrDash = (minor: number | null | undefined): string => moneyOrDash(minor, 'BZD');
