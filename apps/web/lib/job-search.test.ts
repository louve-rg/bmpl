import { describe, expect, it } from 'vitest';
import { activeFilters, describeSavedFilters, jobsHref, pickFilters, withoutFilter } from './job-search';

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

describe('describeSavedFilters', () => {
  it('summarises the applied filters, most relevant first', () => {
    expect(describeSavedFilters({ q: 'cook', district: 'CAYO', remote: 'true' })).toBe('“cook” · Cayo · Remote');
  });
  it('names a category by its slug when no category list is given', () => {
    expect(describeSavedFilters({ category: 'hospitality' })).toBe('hospitality');
  });
  it('looks up a category name when a category list is given', () => {
    expect(describeSavedFilters({ category: 'hospitality' }, [{ slug: 'hospitality', name: 'Hospitality' }])).toBe('Hospitality');
  });
  it('describes a salary range without inventing a currency label', () => {
    expect(describeSavedFilters({ salaryMin: '2000', salaryMax: '3000' })).toContain('$2000–$3000');
    expect(describeSavedFilters({ salaryMax: '3000' })).toContain('up to $3000');
  });
  it('reads as "All jobs" when nothing is applied', () => {
    expect(describeSavedFilters({})).toBe('All jobs');
  });
});
