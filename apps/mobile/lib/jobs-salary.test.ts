import { describe, expect, it } from 'vitest';
import { locationText, salaryText } from './jobs';

/**
 * ORACLES, copied verbatim from before the hoist. Web's rule is what the shared
 * function now implements; mobile's old rule is kept to document exactly where
 * the two disagreed, so the change is stated rather than silent.
 */
type S = { minMinor: number | null; maxMinor: number | null; period: 'HOUR' | 'MONTH' | null; visibility: string };
const PERIOD = { HOUR: 'per hour', MONTH: 'per month' };
const d = (m: number) => { const x = m / 100; return `BZ$${x.toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: x % 1 === 0 ? 0 : 2 })}`; };

const preHoistWeb = (s: S | null): string | null => {
  if (!s || s.visibility === 'HIDDEN') return null;
  const period = s.period ? ` ${PERIOD[s.period]}` : '';
  if (s.visibility === 'EXACT') {
    const v = s.minMinor ?? s.maxMinor;
    return v == null ? null : `${d(v)}${period}`;
  }
  if (s.minMinor != null && s.maxMinor != null && s.minMinor !== s.maxMinor) return `${d(s.minMinor)} – ${d(s.maxMinor)}${period}`;
  const v = s.minMinor ?? s.maxMinor;
  return v == null ? null : `${d(v)}${period}`;
};

const preHoistMobile = (s: S | null): string | null => {
  if (!s) return null;
  const period = s.period ? ` ${PERIOD[s.period]}` : '';
  if (s.minMinor != null && s.maxMinor != null && s.minMinor !== s.maxMinor) return `${d(s.minMinor)} – ${d(s.maxMinor)}${period}`;
  const v = s.minMinor ?? s.maxMinor;
  return v == null ? null : `${d(v)}${period}`;
};

const bounds = [null, 0, 500, 100000, 150000];

describe('salary reads the same on mobile as on web (pre-hoist oracles)', () => {
  it('matches the pre-hoist WEB rule for every visibility, bound and period', () => {
    for (const visibility of ['HIDDEN', 'RANGE', 'EXACT'])
      for (const minMinor of bounds)
        for (const maxMinor of bounds)
          for (const period of [null, 'HOUR', 'MONTH'] as const) {
            const s = { minMinor, maxMinor, period, visibility };
            expect(salaryText(s)).toBe(preHoistWeb(s));
          }
  });

  it('records the cases where mobile used to disagree with web (it now follows web)', () => {
    const diverged = new Set<string>();
    for (const visibility of ['HIDDEN', 'RANGE', 'EXACT'])
      for (const minMinor of bounds)
        for (const maxMinor of bounds) {
          const s = { minMinor, maxMinor, period: null, visibility };
          if (preHoistMobile(s) !== preHoistWeb(s)) diverged.add(visibility);
        }
    // HIDDEN: mobile showed a figure web hides. EXACT with differing bounds: mobile showed a range, web the minimum.
    expect(diverged).toEqual(new Set(['HIDDEN', 'EXACT']));
    expect(salaryText({ minMinor: 100000, maxMinor: 150000, period: null, visibility: 'EXACT' })).toBe('BZ$1,000');
    expect(salaryText({ minMinor: 100000, maxMinor: 150000, period: null, visibility: 'HIDDEN' })).toBeNull();
  });

  it('location is unchanged', () => {
    expect(locationText({ city: 'Belmopan', district: 'CAYO', workArrangement: 'ONSITE' })).toBe('Belmopan, Cayo');
    expect(locationText({ city: null, district: null, workArrangement: 'REMOTE' })).toBe('Remote');
  });
});
