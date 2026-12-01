/**
 * Belize Connect on mobile: types for what the EXISTING endpoints return (the
 * public GET /jobs, /jobs/:slug, /jobs/categories and the job-seeker
 * /job-seeker/applications routes the web app calls) and thin wrappers.
 *
 * Nothing here decides anything about a job or an application. Search and
 * filtering are the server's; salary visibility (a hidden salary arrives as
 * `null`), `availability` (OPEN / EXPIRED / CLOSED) and the application
 * `status` are the API's and are rendered as sent. Labels come from
 * @bmpl/shared (the same tables web uses); whether an application can still be
 * withdrawn is the shared `isActiveApplicationStatus` the API itself enforces.
 *
 * KNOWN DUPLICATE TO HOIST: `salaryText` and `locationText` restate web's
 * formatSalary / locationLabel (apps/web/lib/jobs.ts) because this slice may
 * not touch apps/web. They are display formatting of API fields, not decisions,
 * but they should be single-sourced in @bmpl/shared.
 */
import {
  DISTRICT_LABELS,
  EMPLOYMENT_TYPE_LABELS,
  JOB_APPLICATION_STATUS_LABELS,
  SALARY_PERIOD_LABELS,
  WORK_ARRANGEMENT_LABELS,
  isActiveApplicationStatus,
  type JobApplicationStatus,
} from '@bmpl/shared';
import type { ApiClient } from './http';

export interface JobSalary {
  minMinor: number | null;
  maxMinor: number | null;
  period: keyof typeof SALARY_PERIOD_LABELS | null;
  visibility: string;
}

export interface JobCard {
  id: string;
  title: string;
  slug: string;
  employmentType: keyof typeof EMPLOYMENT_TYPE_LABELS;
  workArrangement: keyof typeof WORK_ARRANGEMENT_LABELS | null;
  district: keyof typeof DISTRICT_LABELS | null;
  city: string | null;
  /** Null when the employer hides the salary — the API already applied that rule. */
  salary: JobSalary | null;
  applicationDeadline: string | null;
  publishedAt: string | null;
  company: { name: string; slug: string };
  category: { name: string; slug: string } | null;
}

export interface JobPage {
  total: number;
  page: number;
  pageSize: number;
  items: JobCard[];
}

export interface JobDetail extends JobCard {
  /** Server-computed: is this listing taking applications? */
  availability?: 'OPEN' | 'EXPIRED' | 'CLOSED';
  description: string;
  responsibilities: string | null;
  requirements: string | null;
  preferredQualifications: string | null;
  openings: number | null;
  benefits: string[];
  skills: { name: string; required: boolean }[];
}

export interface JobCategory {
  id: string;
  name: string;
  slug: string;
}

export interface ApplicationListItem {
  id: string;
  jobSlug: string;
  jobTitle: string;
  company: string;
  status: JobApplicationStatus;
  submittedAt: string;
}

export interface ApplicationDetail extends ApplicationListItem {
  coverLetter: string | null;
  timeline: { from: JobApplicationStatus | null; to: JobApplicationStatus; note: string | null; at: string }[];
  interviews: { id: string; scheduledAt: string; mode: string; location: string | null; status: string }[];
}

export interface JobFilters {
  q?: string;
  category?: string;
}

/** Only non-empty filters are sent; the API does the filtering. */
export function buildJobsQuery(f: JobFilters, page = 1): string {
  const p = new URLSearchParams();
  if (f.q?.trim()) p.set('q', f.q.trim());
  if (f.category) p.set('category', f.category);
  p.set('page', String(page));
  return `?${p.toString()}`;
}

export function jobsApi(api: Pick<ApiClient, 'get' | 'post'>) {
  return {
    search: (f: JobFilters, page = 1) => api.get<JobPage>(`/jobs${buildJobsQuery(f, page)}`),
    detail: (slug: string) => api.get<JobDetail>(`/jobs/${encodeURIComponent(slug)}`),
    categories: () => api.get<JobCategory[]>('/jobs/categories'),
    applications: () => api.get<ApplicationListItem[]>('/job-seeker/applications'),
    application: (id: string) => api.get<ApplicationDetail>(`/job-seeker/applications/${encodeURIComponent(id)}`),
    withdraw: (id: string) => api.post<unknown>(`/job-seeker/applications/${encodeURIComponent(id)}/withdraw`),
  };
}

export const hasMoreJobs = (p: Pick<JobPage, 'page' | 'pageSize' | 'total'>): boolean => p.page * p.pageSize < p.total;

/** Append a page the server returned; a repeated id is kept once. */
export function appendJobs(cur: JobPage | null, next: JobPage): JobPage {
  const seen = new Set((cur?.items ?? []).map((j) => j.id));
  return { ...next, items: [...(cur?.items ?? []), ...next.items.filter((j) => !seen.has(j.id))] };
}

const dollars = (minor: number): string => `$${(minor / 100).toFixed(2)}`;

/** The salary the API sent, in words. A null salary is hidden by the API: nothing is shown. */
export function salaryText(s: JobSalary | null | undefined): string | null {
  if (!s) return null;
  const period = s.period ? ` ${SALARY_PERIOD_LABELS[s.period]}` : '';
  const { minMinor: lo, maxMinor: hi } = s;
  if (lo != null && hi != null && lo !== hi) return `${dollars(lo)} – ${dollars(hi)}${period}`;
  const v = lo ?? hi;
  return v == null ? null : `${dollars(v)}${period}`;
}

export function locationText(j: Pick<JobCard, 'city' | 'district' | 'workArrangement'>): string {
  if (j.workArrangement === 'REMOTE') return 'Remote';
  const parts = [j.city, j.district ? DISTRICT_LABELS[j.district] : null].filter(Boolean);
  return parts.length ? parts.join(', ') : 'Belize';
}

export const employmentText = (j: Pick<JobCard, 'employmentType'>): string => EMPLOYMENT_TYPE_LABELS[j.employmentType] ?? j.employmentType;

/** The application status in the shared table's words; an unknown one is shown raw, not hidden. */
export const applicationStatusText = (status: string): string =>
  (JOB_APPLICATION_STATUS_LABELS as Record<string, string>)[status] ?? status;

/** Same predicate the API's withdraw endpoint enforces. */
export const canWithdraw = (status: JobApplicationStatus): boolean => isActiveApplicationStatus(status);

/** Words for why a listing is not taking applications, from the SERVER's availability; null when open or unknown. */
export function closedNotice(availability: JobDetail['availability']): string | null {
  if (availability === 'CLOSED') return 'The employer has closed this listing.';
  if (availability === 'EXPIRED') return 'The application deadline has passed.';
  return null;
}
