/**
 * The one display formatter for money in apps/web (MDF-1750).
 *
 * The currency is REQUIRED and must come from the record being shown, so a
 * figure never asserts a currency the data did not give it, and a call site
 * that does not know its currency fails to compile instead of printing a bare
 * "$". BZD reads BZ$, USD reads US$. There is no conversion and no exchange
 * rate anywhere; an unrecognised code is shown as the code itself, never
 * guessed into BZ$.
 */
const PREFIX: Record<string, string> = { BZD: 'BZ$', USD: 'US$' };

export const money = (minor: number, currency: string): string =>
  `${PREFIX[currency] ?? `${currency} `}${(minor / 100).toFixed(2)}`;
