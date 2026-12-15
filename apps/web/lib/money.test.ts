import { describe, expect, it } from 'vitest';
import { money } from './money';

describe('money (the shared display formatter)', () => {
  it('prefixes BZD with BZ$ and USD with US$, never a bare $', () => {
    expect(money(12345, 'BZD')).toBe('BZ$123.45');
    expect(money(12345, 'USD')).toBe('US$123.45');
  });

  it('keeps the same minor amount in either currency -- it never converts', () => {
    expect(money(1000, 'USD').slice(3)).toBe(money(1000, 'BZD').slice(3));
  });

  it('shows an unrecognised currency as its own code instead of guessing BZ$', () => {
    expect(money(500, 'EUR')).toBe('EUR 5.00');
  });
});
