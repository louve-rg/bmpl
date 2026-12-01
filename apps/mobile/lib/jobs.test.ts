import { describe, expect, it } from 'vitest';
import { JOB_APPLICATION_STATUSES, isActiveApplicationStatus } from '@bmpl/shared';
import {
  appendJobs,
  applicationStatusText,
  buildJobsQuery,
  canWithdraw,
  closedNotice,
  hasMoreJobs,
  jobsApi,
  locationText,
  salaryText,
  type JobCard,
} from './jobs';

describe('queries go to the API', () => {
  it('sends only non-empty filters, and always the page', () => {
    expect(buildJobsQuery({}, 1)).toBe('?page=1');
    expect(buildJobsQuery({ q: '  cook ', category: 'food' }, 2)).toBe('?q=cook&category=food&page=2');
  });
  it('uses the existing routes', async () => {
    const calls: string[] = [];
    const rec = (m: string) => async (p: string) => (calls.push(`${m} ${p}`), {} as never);
    const api = jobsApi({ get: rec('GET'), post: rec('POST') } as never);
    await api.search({ q: 'x' });
    await api.detail('a b');
    await api.categories();
    await api.applications();
    await api.application('1');
    await api.withdraw('1');
    expect(calls).toEqual([
      'GET /jobs?q=x&page=1',
      'GET /jobs/a%20b',
      'GET /jobs/categories',
      'GET /job-seeker/applications',
      'GET /job-seeker/applications/1',
      'POST /job-seeker/applications/1/withdraw',
    ]);
  });
});

describe('paging', () => {
  const j = (id: string) => ({ id }) as JobCard;
  it('more pages exist while page*pageSize < total', () => {
    expect(hasMoreJobs({ page: 1, pageSize: 20, total: 21 })).toBe(true);
    expect(hasMoreJobs({ page: 2, pageSize: 20, total: 40 })).toBe(false);
  });
  it('a row repeated across pages is kept once', () => {
    const a = { total: 3, page: 1, pageSize: 2, items: [j('1'), j('2')] };
    const b = { total: 3, page: 2, pageSize: 2, items: [j('2'), j('3')] };
    expect(appendJobs(a, b).items.map((x) => x.id)).toEqual(['1', '2', '3']);
  });
});

describe('API fields in words', () => {
  it('a null salary (hidden by the API) shows nothing', () => {
    expect(salaryText(null)).toBeNull();
  });
  it('range, single figure, one bound', () => {
    expect(salaryText({ minMinor: 100000, maxMinor: 150000, period: 'MONTH', visibility: 'RANGE' })).toBe('$1000.00 – $1500.00 per month');
    expect(salaryText({ minMinor: 100000, maxMinor: 100000, period: 'HOUR', visibility: 'EXACT' })).toBe('$1000.00 per hour');
    expect(salaryText({ minMinor: null, maxMinor: 500, period: null, visibility: 'RANGE' })).toBe('$5.00');
  });
  it('location', () => {
    expect(locationText({ city: 'Belmopan', district: 'CAYO', workArrangement: 'ONSITE' })).toBe('Belmopan, Cayo');
    expect(locationText({ city: null, district: null, workArrangement: 'REMOTE' })).toBe('Remote');
    expect(locationText({ city: null, district: null, workArrangement: null })).toBe('Belize');
  });
  it('application status uses the shared words; an unknown status is shown, not hidden', () => {
    expect(applicationStatusText('REJECTED')).toBe('Not selected');
    expect(applicationStatusText('SOMETHING_NEW')).toBe('SOMETHING_NEW');
  });
  it('closed notices come from the server availability only', () => {
    expect(closedNotice('CLOSED')).toBe('The employer has closed this listing.');
    expect(closedNotice('EXPIRED')).toBe('The application deadline has passed.');
    expect(closedNotice('OPEN')).toBeNull();
    expect(closedNotice(undefined)).toBeNull();
  });
});

describe('withdraw is offered exactly when the API allows it', () => {
  it('matches the shared rule the API enforces, for every status', () => {
    for (const s of JOB_APPLICATION_STATUSES) expect(canWithdraw(s)).toBe(isActiveApplicationStatus(s));
    expect(canWithdraw('SUBMITTED')).toBe(true);
    expect(canWithdraw('REJECTED')).toBe(false);
    expect(canWithdraw('WITHDRAWN')).toBe(false);
  });
});
