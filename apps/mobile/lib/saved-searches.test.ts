import { describe, expect, it } from 'vitest';
import { buildReportBody, reportProblem } from './property-seeker';
import { describeSavedFilters, hasSavableFilters, savedFiltersOf, toPropertyFilters, unsupportedSavedKeys } from './saved-searches';

describe('what gets saved', () => {
  it('keeps only non-empty filters, and a price range always carries its currency (never converted)', () => {
    expect(savedFiltersOf({ q: '', purpose: 'FOR_SALE', priceMax: '250000' })).toEqual({ purpose: 'FOR_SALE', priceMax: '250000', currency: 'BZD' });
    expect(savedFiltersOf({ priceMin: '1000', currency: 'USD' })).toEqual({ priceMin: '1000', currency: 'USD' });
    expect(savedFiltersOf({ bedrooms: 'abc' })).toEqual({});
  });
  it('an empty search is not savable', () => {
    expect(hasSavableFilters({})).toBe(false);
    expect(hasSavableFilters({ district: 'CAYO' })).toBe(true);
  });
});

describe('describing and re-running', () => {
  it('names the currency of a price range', () => {
    expect(describeSavedFilters({ priceMax: '250000', currency: 'BZD' })).toBe('up to BZ$250,000');
    expect(describeSavedFilters({ priceMin: '1000', priceMax: '2000', currency: 'USD' })).toBe('US$1,000–US$2,000');
    expect(describeSavedFilters({ priceMax: '250000', currency: 'CAD' })).toBe('up to CAD 250,000');
    expect(describeSavedFilters({})).toBe('All properties');
  });
  it('assumes no currency for a saved price range that names none', () => {
    expect(describeSavedFilters({ priceMin: '1000', priceMax: '2000' })).toBe('1,000–2,000');
    expect(describeSavedFilters({ priceMax: '250000' })).toBe('up to 250,000');
  });
  it('round-trips what the phone can express and flags what only web could save', () => {
    const saved = { purpose: 'FOR_RENT', district: 'CAYO', priceMax: '900', currency: 'USD', locality: 'San Ignacio', amenities: 'pool' };
    expect(toPropertyFilters(saved)).toEqual({ q: undefined, purpose: 'FOR_RENT', propertyType: undefined, district: 'CAYO', bedrooms: undefined, priceMin: undefined, priceMax: '900', currency: 'USD' });
    expect(unsupportedSavedKeys(saved)).toEqual(['locality', 'amenities']);
    expect(unsupportedSavedKeys({ purpose: 'FOR_RENT', locality: '' })).toEqual([]);
  });
});

describe('report', () => {
  it('sends the note only when one was written', () => {
    expect(buildReportBody('SCAM', '  ')).toEqual({ reason: 'SCAM' });
    expect(buildReportBody('OTHER', ' odd ')).toEqual({ reason: 'OTHER', note: 'odd' });
    expect(reportProblem('x'.repeat(1001))).toMatch(/1000/);
    expect(reportProblem('ok')).toBeNull();
  });
});
