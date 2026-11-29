import { describe, it, expect, afterEach } from 'vitest';
import { formatPrice, fmtDate, fmtDateOnly } from './realestate';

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

describe('fmtDateOnly — a date-only value keeps its calendar day west of UTC', () => {
  const originalTz = process.env.TZ;
  afterEach(() => {
    if (originalTz === undefined) delete process.env.TZ;
    else process.env.TZ = originalTz;
  });

  it('renders 2026-12-20T00:00:00Z as Dec 20 under Belize (UTC-6)', () => {
    process.env.TZ = 'America/Belize';
    // The bug stated as an assertion: the zone-local formatter shows the day BEFORE.
    expect(fmtDate('2026-12-20T00:00:00.000Z')).toContain('19');
    expect(fmtDateOnly('2026-12-20T00:00:00.000Z')).toContain('20');
    expect(fmtDateOnly('2026-12-20T00:00:00.000Z')).not.toContain('19');
  });

  it('handles empty and invalid input', () => {
    expect(fmtDateOnly(null)).toBe('—');
    expect(fmtDateOnly('nope')).toBe('—');
  });
});
