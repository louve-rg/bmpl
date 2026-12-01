import { describe, expect, it } from 'vitest';
import { money } from './dispatch';

/**
 * Characterization ("oracle") test. lib/dispatch.ts:27 re-exports `moneyOrDash`
 * AS `money`, so the dispatch detail page's `money(...)` is the null-tolerant
 * bare-"$" formatter (not lib/money's strict `money`). Pins today's output.
 */
describe('lib/dispatch money (re-export of moneyOrDash)', () => {
  it('prints a bare $ with two decimals', () => {
    expect(money(123456)).toBe('BZ$1234.56');
    expect(money(5)).toBe('BZ$0.05');
    expect(money(0)).toBe('BZ$0.00');
    expect(money(250000)).toBe('BZ$2500.00');
    expect(money(700)).toBe('BZ$7.00');
  });
  it('null / undefined print an em dash', () => {
    expect(money(null)).toBe('—');
    expect(money(undefined)).toBe('—');
  });
});
