import { describe, expect, it } from 'vitest';
import { ROLE_CODES } from './roles';
import { SECTION_ROLES } from './role-sections';

/**
 * Golden copy of the mapping as web shipped it when it was hoisted here. A
 * change to who sees a menu section must change this on purpose, in review.
 */
const GOLDEN: Record<string, string[]> = {
  customer: ['CUSTOMER'],
  'belize-connect': ['JOB_SEEKER'],
  'real-estate': ['PROPERTY_OWNER', 'REAL_ESTATE_AGENT'],
  driver: ['DELIVERY_DRIVER'],
  'passenger-driver': ['PASSENGER_DRIVER'],
  'passenger-operator': ['PASSENGER_PROVIDER'],
  carrier: ['SHIPPING_PROVIDER'],
  terminal: [],
  vendor: ['VENDOR'],
  employer: ['EMPLOYER'],
  'property-owner': ['PROPERTY_OWNER'],
  'real-estate-agent': ['REAL_ESTATE_AGENT'],
  marketing: ['VENDOR', 'EMPLOYER', 'PROPERTY_OWNER', 'REAL_ESTATE_AGENT'],
};

describe('SECTION_ROLES', () => {
  it('matches the golden mapping exactly', () => {
    expect(SECTION_ROLES).toEqual(GOLDEN);
  });

  it('only names real role codes', () => {
    for (const roles of Object.values(SECTION_ROLES)) {
      for (const r of roles) expect(ROLE_CODES).toContain(r);
    }
  });

  it('only terminal is empty (an empty list would otherwise mean "nobody")', () => {
    const empty = Object.entries(SECTION_ROLES).filter(([, r]) => r.length === 0).map(([k]) => k);
    expect(empty).toEqual(['terminal']);
  });
});
