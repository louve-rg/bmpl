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
