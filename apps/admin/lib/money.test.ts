import { describe, expect, it } from 'vitest';
import { bzd, bzdOrDash, currencyPrefix, money, moneyOrDash } from './money';
import { money as dispatchMoney } from './dispatch';

describe('admin money formatter (minor units)', () => {
  it('prints BZ$ for BZD and US$ for USD, two decimals, never a bare $', () => {
    expect(money(2000, 'BZD')).toBe('BZ$20.00');
    expect(money(5, 'BZD')).toBe('BZ$0.05');
    expect(money(0, 'BZD')).toBe('BZ$0.00');
    expect(money(2000, 'USD')).toBe('US$20.00');
    expect(money(5, 'USD')).toBe('US$0.05');
  });

  it('never converts: the same minor units print the same digits in either currency', () => {
    expect(money(123456, 'BZD').replace('BZ$', '')).toBe(money(123456, 'USD').replace('US$', ''));
  });

  it('an unknown currency prints its own code, never a bare $', () => {
    expect(money(1250, 'EUR')).toBe('EUR 12.50');
    expect(currencyPrefix('EUR')).not.toBe('$');
  });

  it('moneyOrDash prints an em dash for absent amounts, never a zero amount / null / NaN', () => {
    for (const v of [null, undefined]) {
      for (const c of ['BZD', 'USD']) {
        const out = moneyOrDash(v, c);
        expect(out).toBe('—');
        expect(out).not.toMatch(/\$|null|NaN/);
      }
    }
    expect(moneyOrDash(0, 'BZD')).toBe('BZ$0.00');
    expect(moneyOrDash(1250, 'BZD')).toBe('BZ$12.50');
    expect(moneyOrDash(1250, 'USD')).toBe('US$12.50');
  });

  it('bzd / bzdOrDash are the BZD-only shorthand', () => {
    expect(bzd(1250)).toBe('BZ$12.50');
    expect(bzdOrDash(1250)).toBe('BZ$12.50');
    expect(bzdOrDash(null)).toBe('—');
  });

  it("lib/dispatch's exported money keeps its em-dash-for-null behaviour (BZD)", () => {
    expect(dispatchMoney(null)).toBe('—');
    expect(dispatchMoney(undefined)).toBe('—');
    expect(dispatchMoney(300)).toBe('BZ$3.00');
  });
});
