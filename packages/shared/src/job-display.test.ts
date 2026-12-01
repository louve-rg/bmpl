import { describe, expect, it } from 'vitest';
import { formatJobSalary, jobLocationLabel, type JobSalaryDisplayInput } from './job-display';
import { SALARY_PERIOD_LABELS, type SalaryPeriod } from './jobs';
import { DISTRICT_LABELS, type District } from './districts';

/**
 * ORACLE: web's formatSalary / locationLabel exactly as they stood BEFORE the
 * rule moved here (apps/web/lib/jobs.ts), copied verbatim. The shared rule must
 * agree with it over every input - not merely with itself.
 */
// web's formatBZD (apps/web/lib/marketing.ts) verbatim as it stood before it moved to shared.
const money = (minor: number): string => {
  const dollars = minor / 100;
  const amount = dollars.toLocaleString('en-US', {
    minimumFractionDigits: 0,
    maximumFractionDigits: dollars % 1 === 0 ? 0 : 2,
  });
  return `BZ$${amount}`;
};
function preHoistWebFormatSalary(salary: JobSalaryDisplayInput | null | undefined): string | null {
  if (!salary || salary.visibility === 'HIDDEN') return null;
  const period = salary.period ? ` ${SALARY_PERIOD_LABELS[salary.period]}` : '';
  const { minMinor, maxMinor } = salary;
  if (salary.visibility === 'EXACT') {
    const v = minMinor ?? maxMinor;
    if (v == null) return null;
    return `${money(v)}${period}`;
  }
  if (minMinor != null && maxMinor != null && minMinor !== maxMinor) {
    return `${money(minMinor)} – ${money(maxMinor)}${period}`;
  }
  const v = minMinor ?? maxMinor;
  if (v == null) return null;
  return `${money(v)}${period}`;
}
function preHoistWebLocationLabel(job: { city: string | null; district: District | null; workArrangement?: string | null }): string {
  if (job.workArrangement === 'REMOTE') return 'Remote';
  const parts = [job.city, job.district ? DISTRICT_LABELS[job.district] : null].filter(Boolean);
  return parts.length ? parts.join(', ') : 'Belize';
}

describe('formatJobSalary (golden, pre-hoist literals)', () => {
  it.each([
    ['null salary', null, null],
    ['undefined salary', undefined, null],
    ['HIDDEN with figures shows nothing, never $0.00', { minMinor: 100000, maxMinor: 150000, period: 'MONTH', visibility: 'HIDDEN' }, null],
    ['RANGE with both bounds', { minMinor: 100000, maxMinor: 150000, period: 'MONTH', visibility: 'RANGE' }, 'BZ$1,000 – BZ$1,500 per month'],
    ['RANGE with equal bounds is one figure', { minMinor: 100000, maxMinor: 100000, period: 'HOUR', visibility: 'RANGE' }, 'BZ$1,000 per hour'],
    ['RANGE with only a minimum', { minMinor: 250000, maxMinor: null, period: 'YEAR', visibility: 'RANGE' }, 'BZ$2,500 per year'],
    ['RANGE with only a maximum', { minMinor: null, maxMinor: 500, period: null, visibility: 'RANGE' }, 'BZ$5'],
    ['RANGE with neither bound', { minMinor: null, maxMinor: null, period: 'DAY', visibility: 'RANGE' }, null],
    ['EXACT shows the minimum even when a maximum differs', { minMinor: 100000, maxMinor: 150000, period: 'WEEK', visibility: 'EXACT' }, 'BZ$1,000 per week'],
    ['EXACT falls back to the maximum', { minMinor: null, maxMinor: 150000, period: null, visibility: 'EXACT' }, 'BZ$1,500'],
    ['fractional cents keep two decimals, thousands separated', { minMinor: 150050, maxMinor: 1234567, period: 'MONTH', visibility: 'RANGE' }, 'BZ$1,500.50 – BZ$12,345.67 per month'],
    ['zero is a real figure, not hidden', { minMinor: 0, maxMinor: 0, period: 'HOUR', visibility: 'EXACT' }, 'BZ$0 per hour'],
  ] as const)('%s', (_n, input, expected) => {
    expect(formatJobSalary(input as never)).toBe(expected);
  });
});

describe('jobLocationLabel (golden)', () => {
  it.each([
    ['remote beats city', { city: 'Belmopan', district: 'CAYO', workArrangement: 'REMOTE' }, 'Remote'],
    ['city and district', { city: 'Belmopan', district: 'CAYO', workArrangement: 'ONSITE' }, 'Belmopan, Cayo'],
    ['district only', { city: null, district: 'CAYO', workArrangement: null }, 'Cayo'],
    ['city only', { city: 'Belmopan', district: null }, 'Belmopan'],
    ['nothing known', { city: null, district: null }, 'Belize'],
  ] as const)('%s', (_n, input, expected) => {
    expect(jobLocationLabel(input as never)).toBe(expected);
  });
});

describe('the shared rule agrees with the pre-hoist web rule over a full matrix', () => {
  const bounds = [null, 0, 500, 100000, 150000];
  const periods: (SalaryPeriod | null)[] = [null, 'HOUR', 'MONTH'];
  it('salary', () => {
    for (const visibility of ['HIDDEN', 'RANGE', 'EXACT'])
      for (const minMinor of bounds)
        for (const maxMinor of bounds)
          for (const period of periods) {
            const s = { minMinor, maxMinor, period, visibility };
            expect(formatJobSalary(s)).toBe(preHoistWebFormatSalary(s));
          }
  });
  it('location', () => {
    for (const city of [null, 'Belmopan'])
      for (const district of [null, 'CAYO', 'BELIZE'] as (District | null)[])
        for (const workArrangement of [undefined, null, 'ONSITE', 'REMOTE']) {
          const j = { city, district, workArrangement };
          expect(jobLocationLabel(j)).toBe(preHoistWebLocationLabel(j));
        }
  });
});
