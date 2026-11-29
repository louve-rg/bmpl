import { describe, expect, it } from 'vitest';
import { money, moneyOrDash } from './money';
import { money as dispatchMoney } from './dispatch';

describe('admin money formatter (minor units)', () => {
  it('formats integer minor units as dollars', () => {
    expect(money(2000)).toBe('$20.00');
    expect(money(5)).toBe('$0.05');
    expect(money(0)).toBe('$0.00');
  });

  it('moneyOrDash prints an em dash for absent amounts, never $0.00 / null / NaN', () => {
    for (const v of [null, undefined]) {
      const out = moneyOrDash(v);
      expect(out).toBe('—');
      expect(out).not.toMatch(/\$|null|NaN/);
    }
    expect(moneyOrDash(0)).toBe('$0.00');
    expect(moneyOrDash(1250)).toBe('$12.50');
  });

  it("lib/dispatch's exported money keeps its em-dash-for-null behaviour", () => {
    expect(dispatchMoney(null)).toBe('—');
    expect(dispatchMoney(undefined)).toBe('—');
    expect(dispatchMoney(300)).toBe('$3.00');
  });
});
