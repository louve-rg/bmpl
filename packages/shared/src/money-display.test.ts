import { describe, expect, it } from 'vitest';
import { formatBZD } from './money-display';

describe('formatBZD (minor units in, BZ$ out)', () => {
  it.each([
    [null, '—'],
    [undefined, '—'],
    [0, 'BZ$0'],
    [25000000, 'BZ$250,000'],
    [150000, 'BZ$1,500'],
    [150050, 'BZ$1,500.50'],
    [5, 'BZ$0.05'],
    [99, 'BZ$0.99'],
    [100, 'BZ$1'],
  ])('%s -> %s', (minor, expected) => {
    expect(formatBZD(minor as number | null | undefined)).toBe(expected);
  });

  it('agrees with web formatBZD as it stood before the move, except where that dropped a trailing zero', () => {
    const preMove = (minor: number): string => {
      const dollars = minor / 100;
      return `BZ$${dollars.toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: dollars % 1 === 0 ? 0 : 2 })}`;
    };
    const differs: number[] = [];
    for (const m of [0, 1, 5, 10, 50, 99, 100, 150, 1050, 150000, 150050, 150055, 25000000, 25000010]) {
      if (formatBZD(m) !== preMove(m)) differs.push(m);
    }
    // only amounts with a single decimal digit ("BZ$1,500.5") differ: now "BZ$1,500.50"
    expect(differs).toEqual([10, 50, 150, 1050, 150050, 25000010]);
    expect(preMove(150050)).toBe('BZ$1,500.5');
  });

  it('treats the input as cents, never as dollars', () => {
    expect(formatBZD(1500)).toBe('BZ$15');
  });
});
