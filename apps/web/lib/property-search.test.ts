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
