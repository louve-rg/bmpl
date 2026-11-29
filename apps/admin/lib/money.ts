/**
 * The one admin money formatter. Amounts are INTEGER MINOR UNITS (BZD cents),
 * as the API returns them; this is the only place that divides by 100.
 *
 * Two deliberately different functions:
 *  - `money(n)`        — n is a number. It cannot be handed null, so an absent
 *                        amount can never silently print as "$0.00".
 *  - `moneyOrDash(n)`  — table/detail cells where "not recorded" is real data:
 *                        null/undefined prints an em dash, never "$0.00" / "null".
 *
 * Prefix variants that carry a currency (BZ$, BZD, US$ in settlements) are NOT
 * this formatter and stay where they are.
 */
export const money = (minor: number): string => `$${(minor / 100).toFixed(2)}`;

export const moneyOrDash = (minor: number | null | undefined): string => (minor == null ? '—' : money(minor));
