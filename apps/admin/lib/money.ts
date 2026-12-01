/**
 * The admin formatter for bare-dollar staff tables. Amounts are INTEGER MINOR UNITS (BZD cents),
 * as the API returns them; this is the only place that divides by 100.
 *
 * Two deliberately different functions:
 *  - `money(n)`        — n is a number. It cannot be handed null, so an absent
 *                        amount can never silently print as "$0.00".
 *  - `moneyOrDash(n)`  — table/detail cells where "not recorded" is real data:
 *                        null/undefined prints an em dash, never "$0.00" / "null".
 *
 * This prints a BARE dollar amount ($12.50, always two decimals, no currency
 * label) for staff tables. It is NOT the product's currency form. A label that
 * names the currency is `formatBZD` from @bmpl/shared ("BZ$1,500", whole
 * amounts drop cents), which marketing and properties use. Other admin screens
 * still carry their own BZ$ / US$ / bare-$ formatting; see the PR that folded
 * the two pages for the list.
 */
export const money = (minor: number): string => `$${(minor / 100).toFixed(2)}`;

export const moneyOrDash = (minor: number | null | undefined): string => (minor == null ? '—' : money(minor));
