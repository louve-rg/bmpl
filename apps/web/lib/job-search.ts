/**
 * Belize Connect job-search URL state. The server page and the filter form must
 * agree on which query keys exist and how they read to a person, so both import
 * this file. Filtering itself is server-side (GET /jobs); nothing here filters.
 */
import {
  DISTRICT_LABELS,
  EDUCATION_LEVEL_LABELS,
  EMPLOYMENT_TYPE_LABELS,
  EXPERIENCE_LEVEL_LABELS,
  WORK_ARRANGEMENT_LABELS,
  type District,
  type EducationLevel,
  type EmploymentType,
  type ExperienceLevel,
  type WorkArrangement,
} from '@bmpl/shared';

export const JOB_FILTER_KEYS = [
  'q',
  'category',
  'district',
  'employmentType',
  'workArrangement',
  'remote',
  'city',
  'salaryMin',
  'salaryMax',
  'experienceLevel',
  'educationLevel',
  'postedWithinDays',
  'closingSoon',
  'deadlineBefore',
  'sort',
] as const;
export type JobFilterKey = (typeof JOB_FILTER_KEYS)[number];
export type JobFilterValues = Partial<Record<JobFilterKey, string>>;

export const POSTED_WITHIN_OPTIONS = [
  { value: '1', label: 'Last 24 hours' },
  { value: '3', label: 'Last 3 days' },
  { value: '7', label: 'Last 7 days' },
  { value: '14', label: 'Last 14 days' },
  { value: '30', label: 'Last 30 days' },
] as const;

/** Keep only known, non-empty keys from a raw query record. */
export function pickFilters(raw: Record<string, string | string[] | undefined>): JobFilterValues {
  const out: JobFilterValues = {};
  for (const key of JOB_FILTER_KEYS) {
    const v = raw[key];
    const s = Array.isArray(v) ? v[0] : v;
    if (s) out[key] = s;
  }
  return out;
}

/** `/jobs?...` for the given filters and page; the page is always explicit. */
export function jobsHref(filters: JobFilterValues, page = 1): string {
  const p = new URLSearchParams();
  for (const key of JOB_FILTER_KEYS) {
    const v = filters[key];
    if (v) p.set(key, v);
  }
  p.set('page', String(page));
  return `/jobs?${p.toString()}`;
}

export interface ActiveFilter {
  key: JobFilterKey;
  label: string;
}

/** One removable chip per applied filter; `sort` is a presentation choice, not a filter. */
export function activeFilters(
  f: JobFilterValues,
  categories: { slug: string; name: string }[] = [],
): ActiveFilter[] {
  const out: ActiveFilter[] = [];
  if (f.q) out.push({ key: 'q', label: `“${f.q}”` });
  if (f.category) out.push({ key: 'category', label: categories.find((c) => c.slug === f.category)?.name ?? f.category });
  if (f.district) out.push({ key: 'district', label: DISTRICT_LABELS[f.district as District] ?? f.district });
  if (f.employmentType) out.push({ key: 'employmentType', label: EMPLOYMENT_TYPE_LABELS[f.employmentType as EmploymentType] ?? f.employmentType });
  if (f.workArrangement) out.push({ key: 'workArrangement', label: WORK_ARRANGEMENT_LABELS[f.workArrangement as WorkArrangement] ?? f.workArrangement });
  if (f.remote === 'true') out.push({ key: 'remote', label: 'Remote' });
  if (f.experienceLevel) out.push({ key: 'experienceLevel', label: EXPERIENCE_LEVEL_LABELS[f.experienceLevel as ExperienceLevel] ?? f.experienceLevel });
  if (f.educationLevel) out.push({ key: 'educationLevel', label: EDUCATION_LEVEL_LABELS[f.educationLevel as EducationLevel] ?? f.educationLevel });
  if (f.city) out.push({ key: 'city', label: f.city });
  if (f.salaryMin) out.push({ key: 'salaryMin', label: `Salary from $${f.salaryMin}` });
  if (f.salaryMax) out.push({ key: 'salaryMax', label: `Salary up to $${f.salaryMax}` });
  if (f.postedWithinDays) {
    out.push({ key: 'postedWithinDays', label: POSTED_WITHIN_OPTIONS.find((o) => o.value === f.postedWithinDays)?.label ?? `Last ${f.postedWithinDays} days` });
  }
  if (f.closingSoon === 'true') out.push({ key: 'closingSoon', label: 'Closing within 7 days' });
  if (f.deadlineBefore) out.push({ key: 'deadlineBefore', label: `Apply by ${f.deadlineBefore}` });
  return out;
}

/** Filters with one key removed (chip "x"). */
export function withoutFilter(filters: JobFilterValues, key: JobFilterKey): JobFilterValues {
  const next = { ...filters };
  delete next[key];
  return next;
}

/**
 * Short human summary of a saved search, for the saved-searches list. Reuses the
 * same labels as `activeFilters`; a search with nothing applied reads as "All jobs".
 */
export function describeSavedFilters(
  filters: Record<string, unknown>,
  categories: { slug: string; name: string }[] = [],
): string {
  const s = (k: string) => (filters[k] === undefined || filters[k] === null ? '' : String(filters[k]).trim());
  const parts: string[] = [];
  if (s('q')) parts.push(`“${s('q')}”`);
  if (s('category')) parts.push(categories.find((c) => c.slug === s('category'))?.name ?? s('category'));
  if (s('district')) parts.push(DISTRICT_LABELS[s('district') as District] ?? s('district'));
  if (s('city')) parts.push(s('city'));
  if (s('employmentType')) parts.push(EMPLOYMENT_TYPE_LABELS[s('employmentType') as EmploymentType] ?? s('employmentType'));
  if (s('workArrangement')) parts.push(WORK_ARRANGEMENT_LABELS[s('workArrangement') as WorkArrangement] ?? s('workArrangement'));
  if (s('remote') === 'true') parts.push('Remote');
  if (s('experienceLevel')) parts.push(EXPERIENCE_LEVEL_LABELS[s('experienceLevel') as ExperienceLevel] ?? s('experienceLevel'));
  if (s('educationLevel')) parts.push(EDUCATION_LEVEL_LABELS[s('educationLevel') as EducationLevel] ?? s('educationLevel'));
  if (s('salaryMin') || s('salaryMax')) {
    const lo = s('salaryMin');
    const hi = s('salaryMax');
    parts.push(lo && hi ? `$${lo}–$${hi}` : lo ? `from $${lo}` : `up to $${hi}`);
  }
  if (s('postedWithinDays')) {
    parts.push(POSTED_WITHIN_OPTIONS.find((o) => o.value === s('postedWithinDays'))?.label ?? `Last ${s('postedWithinDays')} days`);
  }
  if (s('closingSoon') === 'true') parts.push('Closing within 7 days');
  if (s('deadlineBefore')) parts.push(`Apply by ${s('deadlineBefore')}`);
  return parts.length ? parts.join(' · ') : 'All jobs';
}
