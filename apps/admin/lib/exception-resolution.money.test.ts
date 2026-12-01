import { describe, expect, it } from 'vitest';
import { confirmLabel } from './exception-resolution';

// Characterization: pins the money text confirmLabel prints today (bare "$", no currency label).
describe('confirmLabel money (characterization)', () => {
  it('RETURN prints the bare-$ amount', () => {
    expect(confirmLabel('RETURN', { available: true, totalMinor: 123456 })).toBe('Prepare return — BZ$1234.56');
    expect(confirmLabel('RETURN', { available: true, totalMinor: 5 })).toBe('Prepare return — BZ$0.05');
    expect(confirmLabel('RETURN', { available: true, totalMinor: 250000 })).toBe('Prepare return — BZ$2500.00');
  });
  it('REROUTE prints the bare-$ amount', () => {
    expect(confirmLabel('REROUTE', { available: true, totalMinor: 123456 })).toBe('Prepare reroute — BZ$1234.56');
    expect(confirmLabel('REROUTE', { available: true, totalMinor: 5 })).toBe('Prepare reroute — BZ$0.05');
  });
  it('zero / unavailable prints no amount', () => {
    expect(confirmLabel('RETURN', { available: true, totalMinor: 0 })).toBe('Record as pending — no charge');
    expect(confirmLabel('REROUTE', { available: false, totalMinor: 123456 })).toBe('Record as pending — no charge');
  });
});
