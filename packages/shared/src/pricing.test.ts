import { describe, expect, it } from 'vitest';
import { effectiveUnitPrice } from './pricing';

// GOLDEN: literals fixed from apps/api/src/products/pricing.util.ts as it stood
// BEFORE this rule moved here (same table as the API's pricing.util.spec.ts).
const P = { priceMinor: 1000, salePriceMinor: null as number | null };
const PS = { priceMinor: 1000, salePriceMinor: 800 as number | null };
const none = { priceMinor: null, salePriceMinor: null };

describe('effectiveUnitPrice (golden, pre-hoist values)', () => {
  it.each([
    ['no variant, no sale', P, undefined, 1000],
    ['no variant, product sale', PS, undefined, 800],
    ['variant null', PS, null, 800],
    ['variant with neither inherits product', P, none, 1000],
    ['variant with neither inherits product sale', PS, none, 800],
    ['variant price beats product sale', PS, { priceMinor: 1500, salePriceMinor: null }, 1500],
    ['variant sale beats variant price', P, { priceMinor: 1500, salePriceMinor: 1200 }, 1200],
    ['variant sale alone beats product sale', PS, { priceMinor: null, salePriceMinor: 700 }, 700],
    ['zero variant sale is a real sale', P, { priceMinor: 1500, salePriceMinor: 0 }, 0],
    ['zero variant price is a real price', PS, { priceMinor: 0, salePriceMinor: null }, 0],
  ] as const)('%s', (_n, p, v, expected) => {
    expect(effectiveUnitPrice(p, v)).toBe(expected);
  });

  it('works on BigInt minor units unchanged', () => {
    expect(effectiveUnitPrice({ priceMinor: 1000n, salePriceMinor: 800n }, { priceMinor: 1500n, salePriceMinor: null })).toBe(1500n);
  });
});
