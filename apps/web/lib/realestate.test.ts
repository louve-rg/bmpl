import { describe, it, expect } from 'vitest';
import { formatPrice } from './realestate';

describe('formatPrice currency labelling', () => {
  it('labels BZD as BZ$ and USD as US$ — never converted', () => {
    expect(formatPrice(25000000, { purpose: 'FOR_SALE', currency: 'BZD' })).toBe('BZ$250,000');
    expect(formatPrice(25000000, { purpose: 'FOR_SALE', currency: 'USD' })).toBe('US$250,000');
  });
  it('keeps the rental period suffix', () => {
    expect(formatPrice(120000, { purpose: 'FOR_RENT', rentalPeriod: 'MONTH', currency: 'USD' })).toBe('US$1,200/mo');
  });
  it('defaults to BZ$ when currency is absent', () => {
    expect(formatPrice(100, { purpose: 'FOR_SALE' })).toBe('BZ$1');
  });
});
