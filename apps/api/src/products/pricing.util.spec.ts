import { describe, expect, it } from 'vitest';
import { effectiveUnitPrice } from './pricing.util';

/**
 * GOLDEN: the expected values below were fixed from the implementation as it
 * stood BEFORE the rule moved to @bmpl/shared (variant sale, variant price,
 * product sale, product price). They are literals, not computed from the
 * shared rule, so this spec fails if the API's answer ever changes.
 */
const product = { priceMinor: 1000n, salePriceMinor: null };
const productOnSale = { priceMinor: 1000n, salePriceMinor: 800n };

describe('effectiveUnitPrice (golden, pre-hoist values)', () => {
  it.each([
    ['no variant, no sale', product, undefined, 1000n],
    ['no variant, product sale', productOnSale, undefined, 800n],
    ['variant null', productOnSale, null, 800n],
    ['variant with neither inherits product (no sale)', product, { priceMinor: null, salePriceMinor: null }, 1000n],
    ['variant with neither inherits product sale', productOnSale, { priceMinor: null, salePriceMinor: null }, 800n],
    ['variant price beats product sale', productOnSale, { priceMinor: 1500n, salePriceMinor: null }, 1500n],
    ['variant sale beats variant price', product, { priceMinor: 1500n, salePriceMinor: 1200n }, 1200n],
    ['variant sale alone beats product sale', productOnSale, { priceMinor: null, salePriceMinor: 700n }, 700n],
    ['variant sale of zero is still a sale (not falsy-skipped)', product, { priceMinor: 1500n, salePriceMinor: 0n }, 0n],
    ['variant price of zero is still a price', productOnSale, { priceMinor: 0n, salePriceMinor: null }, 0n],
  ] as const)('%s', (_n, p, v, expected) => {
    expect(effectiveUnitPrice(p as never, v as never)).toBe(expected);
  });
});
