import { describe, expect, it } from 'vitest';
import { money } from './cart';

describe('money() names the currency of the record it is given (MDF-1747)', () => {
  it('writes BZ$ for BZD and US$ for USD, never a bare $', () => {
    expect(money(12345, 'BZD')).toBe('BZ$123.45');
    expect(money(12345, 'USD')).toBe('US$123.45');
    for (const c of ['BZD', 'USD']) expect(money(0, c)).not.toMatch(/^\$/);
  });

  it('does not convert: the same minor units read the same number in either currency', () => {
    expect(money(25000000, 'BZD').slice(3)).toBe(money(25000000, 'USD').slice(3));
  });
});
