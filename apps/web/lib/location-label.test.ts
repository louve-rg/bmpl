import { describe, it, expect } from 'vitest';
import { locationLabel, formatPrice, type PropertyLocation } from './realestate';

/**
 * Oracle for the seller-location PRIVACY rule: how much of a place may be shown is decided
 * by the listing's `visibility`. Written against web's own implementation BEFORE it moved
 * to @bmpl/shared; it must pass unedited after. Each case names the field that must NOT leak.
 */
const loc = (o: Partial<PropertyLocation>): PropertyLocation => ({ visibility: 'DISTRICT_ONLY', district: 'CAYO', locality: 'San Ignacio', generalAddress: '12 River Rd', ...o });

describe('locationLabel: how much of a seller location may be shown', () => {
  it('DISTRICT_ONLY shows the district and NOTHING finer (no locality, no address)', () => {
    expect(locationLabel(loc({ visibility: 'DISTRICT_ONLY' }))).toBe('Cayo');
    expect(locationLabel(loc({ visibility: 'DISTRICT_ONLY', district: null }))).toBe('Belize');
  });
  it('LOCALITY_ONLY shows locality and district, and NEVER the general address even when present', () => {
    expect(locationLabel(loc({ visibility: 'LOCALITY_ONLY' }))).toBe('San Ignacio, Cayo');
    expect(locationLabel(loc({ visibility: 'LOCALITY_ONLY' }))).not.toContain('River Rd');
    expect(locationLabel(loc({ visibility: 'LOCALITY_ONLY', locality: null }))).toBe('Cayo');
    expect(locationLabel(loc({ visibility: 'LOCALITY_ONLY', locality: null, district: null }))).toBe('Belize');
  });
  it.each(['APPROXIMATE_MAP', 'EXACT_ADDRESS'] as const)('%s shows the general address when there is one, else locality and district', (visibility) => {
    expect(locationLabel(loc({ visibility }))).toBe('12 River Rd');
    expect(locationLabel(loc({ visibility, generalAddress: null }))).toBe('San Ignacio, Cayo');
    expect(locationLabel(loc({ visibility, generalAddress: '' }))).toBe('San Ignacio, Cayo');
    expect(locationLabel(loc({ visibility, generalAddress: null, locality: null, district: null }))).toBe('Belize');
  });
  it('a missing location is just Belize', () => {
    expect(locationLabel(null)).toBe('Belize');
    expect(locationLabel(undefined)).toBe('Belize');
  });
  it('an unrecognised visibility falls to locality and district, never the address', () => {
    const l = loc({ visibility: 'SOMETHING_NEW' as never });
    expect(locationLabel(l)).toBe('San Ignacio, Cayo');
  });
});

describe('formatPrice edges (beside web\'s currency oracle)', () => {
  it('no price is "Price on request"; cents show only when present; a rent without a period has no suffix', () => {
    expect(formatPrice(null, { purpose: 'FOR_SALE', currency: 'USD' })).toBe('Price on request');
    expect(formatPrice(150050, { purpose: 'FOR_SALE', currency: 'USD' })).toBe('US$1,500.50');
    expect(formatPrice(120000, { purpose: 'FOR_RENT', rentalPeriod: null, currency: 'BZD' })).toBe('BZ$1,200');
    expect(formatPrice(120000, { purpose: 'FOR_SALE', rentalPeriod: 'MONTH', currency: 'BZD' })).toBe('BZ$1,200');
  });
});
