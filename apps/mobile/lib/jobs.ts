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
 */
import {
  DISTRICT_LABELS,
  EMPLOYMENT_TYPE_LABELS,
  JOB_APPLICATION_STATUS_LABELS,
  SALARY_PERIOD_LABELS,
  WORK_ARRANGEMENT_LABELS,
  formatJobSalary,
  jobLocationLabel,
  isActiveApplicationStatus,
  type JobApplicationMethod,
  type JobApplicationStatus,
  type JobQuestionType,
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

/** A screening question, as GET /jobs/:slug returns it (already ordered by the API). */
export interface JobQuestion {
  id: string;
  prompt: string;
  type: JobQuestionType;
  required: boolean;
  options: string[] | null;
}

export interface JobDetail extends JobCard {
  applicationMethod?: JobApplicationMethod;
  externalUrl?: string | null;
  applicationEmail?: string | null;
  questions?: JobQuestion[];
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

/** The body of POST /job-seeker/applications. No resumeId: mobile has no resume upload, and it is optional. */
export interface ApplicationSubmission {
  jobId: string;
  coverLetter?: string;
  answers?: { questionId: string; text?: string; choices?: string[] }[];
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
    apply: (body: ApplicationSubmission) => api.post<unknown>('/job-seeker/applications', body),
    withdraw: (id: string) => api.post<unknown>(`/job-seeker/applications/${encodeURIComponent(id)}/withdraw`),
  };
}

export const hasMoreJobs = (p: Pick<JobPage, 'page' | 'pageSize' | 'total'>): boolean => p.page * p.pageSize < p.total;

/** Append a page the server returned; a repeated id is kept once. */
export function appendJobs(cur: JobPage | null, next: JobPage): JobPage {
  const seen = new Set((cur?.items ?? []).map((j) => j.id));
  return { ...next, items: [...(cur?.items ?? []), ...next.items.filter((j) => !seen.has(j.id))] };
}

/** The salary the API sent, in words; the rule (hidden, exact, range) is @bmpl/shared's, shared with web. */
export const salaryText = (s: JobSalary | null | undefined): string | null => formatJobSalary(s);

export const locationText = (j: Pick<JobCard, 'city' | 'district' | 'workArrangement'>): string => jobLocationLabel(j);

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
