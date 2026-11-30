import { describe, it, expect } from 'vitest';
import { normalizeSearch } from './property-search';

describe('normalizeSearch', () => {
  it('scopes a price range to a currency, defaulting to BZD', () => {
    expect(normalizeSearch({ priceMin: '1000' })).toEqual({ priceMin: '1000', currency: 'BZD' });
    expect(normalizeSearch({ priceMax: '5', currency: 'USD' })).toEqual({ priceMax: '5', currency: 'USD' });
  });
  it('requires a unit with a size minimum', () => {
    expect(normalizeSearch({ minLandSize: '2' })).toEqual({ minLandSize: '2', areaUnit: 'SQ_FT' });
    expect(normalizeSearch({ minLandSize: '2', areaUnit: 'ACRE' })).toEqual({ minLandSize: '2', areaUnit: 'ACRE' });
  });
  it('drops currency/unit and blanks when unused', () => {
    expect(normalizeSearch({ currency: 'USD', areaUnit: 'ACRE', q: ' ', district: 'BELIZE' })).toEqual({ district: 'BELIZE' });
  });
});

import { savedFilters, savedSearchHref, describeSavedFilters } from './property-search';

describe('saved searches', () => {
  it('saves normalised filters without paging or blanks', () => {
    expect(savedFilters({ priceMax: '200000', page: '3', q: ' ', district: 'CAYO' } as never)).toEqual({
      priceMax: '200000', currency: 'BZD', district: 'CAYO',
    });
  });
  it('round-trips to a search URL', () => {
    expect(savedSearchHref({ district: 'CAYO', priceMax: '5' })).toBe('/properties?district=CAYO&priceMax=5');
    expect(savedSearchHref({})).toBe('/properties');
  });
  it('always names the currency of a price range', () => {
    expect(describeSavedFilters({ priceMax: '200000', currency: 'BZD' })).toContain('BZ$200,000');
    expect(describeSavedFilters({ priceMin: '90000', currency: 'USD' })).toContain('US$90,000');
  });
});

import { invalidNumericFields } from './property-search';

describe('malformed numbers never reach the API', () => {
  it('drops a non-numeric value instead of sending NaN-bound input', () => {
    expect(normalizeSearch({ priceMin: 'abc', bedrooms: 'two', minLandSize: '1x', district: 'CAYO' })).toEqual({ district: 'CAYO' });
  });
  it('drops a price that is not a number, and with it the currency that only a price needs', () => {
    expect(normalizeSearch({ priceMax: '$$', currency: 'USD' })).toEqual({});
  });
  it('counts must be whole numbers (the columns are integers)', () => {
    expect(normalizeSearch({ bedrooms: '2.5', bathrooms: '-1', parking: '3' })).toEqual({ parking: '3' });
  });
  it('keeps valid numbers, tolerating thousands commas and spaces', () => {
    expect(normalizeSearch({ priceMin: '250,000', priceMax: '1 000 000.50' })).toEqual({
      priceMin: '250000', priceMax: '1000000.50', currency: 'BZD',
    });
  });
  it('names the invalid fields for the form, ignoring blanks', () => {
    expect(invalidNumericFields({ priceMin: 'abc', bedrooms: '', bathrooms: '2', minLandSize: '1x' })).toEqual(['priceMin', 'minLandSize']);
    expect(invalidNumericFields({ priceMin: '1000' })).toEqual([]);
  });
});
