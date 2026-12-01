import { describe, expect, it } from 'vitest';
import {
  appendProperties,
  buildPropertiesQuery,
  factsLine,
  formatPrice,
  hasMoreProperties,
  invalidNumericFields,
  locationLabel,
  priceOf,
  type PropertyCard,
  type PropertyPage,
} from './realestate';

describe('price: labelled in its own currency, never converted', () => {
  it('labels BZD as BZ$ and USD as US$ - never converted', () => {
    expect(formatPrice(20000000, { purpose: 'FOR_SALE', currency: 'BZD' })).toBe('BZ$200,000');
    expect(formatPrice(20000000, { purpose: 'FOR_SALE', currency: 'USD' })).toBe('US$200,000');
  });

  it('the same minor amount reads the same digits in either currency: no exchange rate is applied', () => {
    const bzd = formatPrice(12345600, { purpose: 'FOR_SALE', currency: 'BZD' });
    const usd = formatPrice(12345600, { purpose: 'FOR_SALE', currency: 'USD' });
    expect(bzd.replace('BZ$', '')).toBe(usd.replace('US$', ''));
    expect(usd).not.toContain('BZ$');
  });

  it('a USD rent keeps US$ and its period; cents show only when present', () => {
    expect(formatPrice(150050, { purpose: 'FOR_RENT', rentalPeriod: 'MONTH', currency: 'USD' })).toBe('US$1,500.50/mo');
    expect(formatPrice(120000, { purpose: 'FOR_RENT', rentalPeriod: 'WEEK', currency: 'BZD' })).toBe('BZ$1,200/wk');
  });

  it('no price is "Price on request", never a number', () => {
    expect(formatPrice(null, { purpose: 'FOR_SALE', currency: 'USD' })).toBe('Price on request');
  });

  it('priceOf reads the card own currency', () => {
    expect(priceOf({ priceMinor: 100000, purpose: 'FOR_SALE', rentalPeriod: null, currency: 'USD' })).toBe('US$1,000');
  });
});

describe('search query', () => {
  it('sends only what was filled in, plus the page', () => {
    expect(buildPropertiesQuery({})).toBe('?page=1');
    expect(buildPropertiesQuery({ q: '  beach ', purpose: 'FOR_RENT', district: 'BELIZE', bedrooms: '3' }, 2)).toBe('?q=beach&purpose=FOR_RENT&district=BELIZE&bedrooms=3&page=2');
  });

  it('a price range always carries its currency (BZD unless USD is chosen) and is never converted', () => {
    expect(buildPropertiesQuery({ priceMin: '100,000' })).toContain('currency=BZD');
    const usd = new URLSearchParams(buildPropertiesQuery({ priceMin: '100000', priceMax: '250000', currency: 'USD' }));
    expect(usd.get('currency')).toBe('USD');
    expect(usd.get('priceMin')).toBe('100000');
    expect(usd.get('priceMax')).toBe('250000');
  });

  it('no price means no currency is sent', () => {
    expect(buildPropertiesQuery({ currency: 'USD' })).not.toContain('currency');
  });

  it('a malformed number is dropped, not sent', () => {
    expect(buildPropertiesQuery({ bedrooms: 'abc', priceMin: '1e5' })).toBe('?page=1');
    expect(invalidNumericFields({ bedrooms: 'abc', priceMax: '12.5', priceMin: '' })).toEqual(['bedrooms']);
  });
});

describe('location and facts', () => {
  it('respects the listing visibility and never invents a place', () => {
    expect(locationLabel({ visibility: 'DISTRICT_ONLY', district: 'CAYO', locality: 'Hidden' })).toBe('Cayo');
    expect(locationLabel({ visibility: 'LOCALITY_ONLY', district: 'CAYO', locality: 'San Ignacio' })).toBe('San Ignacio, Cayo');
    expect(locationLabel({ visibility: 'APPROXIMATE_MAP', district: 'CAYO', generalAddress: 'Near the river' })).toBe('Near the river');
    expect(locationLabel(null)).toBe('Belize');
  });

  it('facts are only the figures the API sent', () => {
    expect(factsLine({ bedrooms: 3, bathrooms: null, propertySize: 1200, landSize: null, areaUnit: 'SQ_FT' })).toBe('3 bed · 1,200 sq ft');
    expect(factsLine({ bedrooms: null, bathrooms: null, propertySize: null, landSize: null, areaUnit: null })).toBe('');
  });
});

describe('paging', () => {
  const card = (id: string) => ({ id }) as PropertyCard;
  const page = (n: number, ids: string[], total = 5): PropertyPage => ({ total, page: n, pageSize: 2, items: ids.map(card) });
  it('has more until the last page, and an id repeated across pages is kept once', () => {
    expect(hasMoreProperties(page(1, ['a', 'b']))).toBe(true);
    expect(hasMoreProperties(page(3, ['e']))).toBe(false);
    const merged = appendProperties(page(1, ['a', 'b']), page(2, ['b', 'c']));
    expect(merged.items.map((p) => p.id)).toEqual(['a', 'b', 'c']);
    expect(merged.page).toBe(2);
  });
});
