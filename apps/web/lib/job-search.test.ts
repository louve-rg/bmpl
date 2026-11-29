import { describe, expect, it } from 'vitest';
import { activeFilters, jobsHref, pickFilters, withoutFilter } from './job-search';

describe('job-search URL state', () => {
  it('pickFilters keeps only known non-empty keys and takes the first of repeats', () => {
    expect(pickFilters({ q: 'cook', evil: 'x', district: '', sort: ['newest', 'deadline'] })).toEqual({
      q: 'cook',
      sort: 'newest',
    });
  });

  it('jobsHref round-trips every filter and always carries the page', () => {
    const f = { q: 'driver', district: 'CAYO', postedWithinDays: '7', closingSoon: 'true', educationLevel: 'SECONDARY' };
    const url = new URL(jobsHref(f, 3), 'http://x');
    expect(url.pathname).toBe('/jobs');
    expect(Object.fromEntries(url.searchParams)).toEqual({ ...f, page: '3' });
  });

  it('activeFilters yields one chip per filter and none for sort', () => {
    const chips = activeFilters({ district: 'CAYO', postedWithinDays: '7', closingSoon: 'true', sort: 'newest' });
    expect(chips.map((c) => c.key)).toEqual(['district', 'postedWithinDays', 'closingSoon']);
  });

  it('carries city, salaryMax and deadlineBefore through the URL and as chips', () => {
    const f = { city: 'San Ignacio', salaryMax: '3000', deadlineBefore: '2026-12-31' };
    expect(Object.fromEntries(new URL(jobsHref(f, 1), 'http://x').searchParams)).toEqual({ ...f, page: '1' });
    expect(activeFilters(f).map((c) => c.key)).toEqual(['city', 'salaryMax', 'deadlineBefore']);
  });

  it('withoutFilter drops exactly one key', () => {
    expect(withoutFilter({ q: 'a', district: 'CAYO' }, 'q')).toEqual({ district: 'CAYO' });
  });
});
