// Pin the zone BEFORE any Date is formatted. Belize is UTC-6, no DST.
process.env.TZ = 'America/Belize';

import { afterEach, describe, expect, it, vi } from 'vitest';
import { deadlineInfo, fmtDate, fmtDateOnly } from './jobs';

/**
 * An employer picks a DATE (application deadline, start date); it is stored at
 * UTC midnight. fmtDate renders in the viewer's zone, which shows the PREVIOUS
 * day in Belize. Both behaviours are pinned so nobody merges the two
 * formatters back together: fmtDate for real timestamps, fmtDateOnly for dates.
 */
describe('date-only values in Belize (UTC-6)', () => {
  afterEach(() => vi.useRealTimers());

  it('fmtDate (timestamp formatter) shows the previous day for a UTC-midnight date', () => {
    expect(fmtDate('2026-12-20T00:00:00.000Z')).toContain('19');
  });

  it('fmtDateOnly shows the calendar day that was entered', () => {
    expect(fmtDateOnly('2026-12-20T00:00:00.000Z')).toContain('20');
    expect(fmtDateOnly('2026-12-20T00:00:00.000Z')).not.toContain('19');
    expect(fmtDateOnly(null)).toBe('—');
    expect(fmtDateOnly('not a date')).toBe('—');
  });

  it('deadlineInfo counts days to the entered date, not the day before', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-17T15:00:00Z')); // Dec 17, 09:00 in Belize
    expect(deadlineInfo('2026-12-20T00:00:00.000Z')?.label).toBe('Closes in 3 days');
    vi.setSystemTime(new Date('2026-12-19T15:00:00Z')); // Dec 19 in Belize
    expect(deadlineInfo('2026-12-20T00:00:00.000Z')?.label).toBe('Closes tomorrow');
    vi.setSystemTime(new Date('2026-12-20T15:00:00Z')); // the entered day itself
    expect(deadlineInfo('2026-12-20T00:00:00.000Z')?.label).toBe('Closes today');
    vi.setSystemTime(new Date('2026-12-21T15:00:00Z'));
    expect(deadlineInfo('2026-12-20T00:00:00.000Z')?.closed).toBe(true);
  });

  it('matches the live walk at 02:18 Belize on Nov 29 (typed 11-30 / 12-05 / typed-today)', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-29T08:18:00Z')); // 02:18 Nov 29 in Belize
    expect(deadlineInfo('2026-11-30T00:00:00.000Z')?.label).toBe('Closes tomorrow');
    expect(deadlineInfo('2026-12-05T00:00:00.000Z')?.label).toBe('Closes in 6 days');
    expect(deadlineInfo('2026-11-29T00:00:00.000Z')?.label).toBe('Closes today');
  });

  it('closes at the END of the entered day in Belize (shared rule), not the evening before', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-21T05:30:00Z')); // Dec 20, 23:30 in Belize
    expect(deadlineInfo('2026-12-20T00:00:00.000Z')?.label).toBe('Closes today');
    expect(deadlineInfo('2026-12-20T00:00:00.000Z')?.closed).toBe(false);
    vi.setSystemTime(new Date('2026-12-21T06:00:00Z')); // Dec 21, 00:00 in Belize
    expect(deadlineInfo('2026-12-20T00:00:00.000Z')?.closed).toBe(true);
  });
});
