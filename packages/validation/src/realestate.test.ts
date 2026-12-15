import { describe, expect, it } from 'vitest';
import { propertySearchNumericParamsSchema } from './realestate';

describe('propertySearchNumericParamsSchema (MDF-1719: priceMin/priceMax had no upper bound at all)', () => {
  it('accepts an ordinary price range', () => {
    const r = propertySearchNumericParamsSchema.safeParse({ priceMin: '100000', priceMax: '500000' });
    expect(r.success).toBe(true);
  });

  it('accepts exactly the ceiling, in whole dollars', () => {
    const r = propertySearchNumericParamsSchema.safeParse({ priceMax: '1000000000' });
    expect(r.success).toBe(true);
  });

  it('rejects one dollar past the ceiling, as a 400-shaped validation error, not a crash', () => {
    const r = propertySearchNumericParamsSchema.safeParse({ priceMax: '1000000001' });
    expect(r.success).toBe(false);
    if (!r.success) expect(r.error.issues[0]?.message).toBe('priceMax is too large.');
  });

  it('rejects an absurdly long digit string that Number() turns into Infinity -- the exact MDF-1719 crash input, as a validation error here, never reaching BigInt(Infinity)', () => {
    const absurd = '9'.repeat(320); // past ~1.8e308 (Number.MAX_VALUE), Number(...) is Infinity
    expect(Number(absurd)).toBe(Infinity);
    const r = propertySearchNumericParamsSchema.safeParse({ priceMax: absurd });
    expect(r.success).toBe(false);
  });

  it('rejects a merely huge, still-finite digit string too -- the ceiling catches more than just the Infinity case', () => {
    const r = propertySearchNumericParamsSchema.safeParse({ priceMax: '9'.repeat(20) });
    expect(Number.isFinite(Number('9'.repeat(20)))).toBe(true);
    expect(r.success).toBe(false);
  });

  it('priceMin has the same ceiling as priceMax', () => {
    const r = propertySearchNumericParamsSchema.safeParse({ priceMin: '9'.repeat(320) });
    expect(r.success).toBe(false);
  });
});
