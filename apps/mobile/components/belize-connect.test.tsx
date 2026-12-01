import { beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

// Only the native edges are faked: the router and the API client. Screens, UI
// primitives and lib code are the real ones.
const routes: Record<string, unknown> = {};
const calls: string[] = [];
let params: Record<string, string> = {};

vi.mock('expo-router', () => ({
  Stack: { Screen: () => null },
  useRouter: () => ({ push: () => {}, replace: () => {} }),
  useFocusEffect: () => {},
  useLocalSearchParams: () => params,
}));
vi.mock('../lib/api', () => ({
  mobileApi: {
    get: async (path: string) => {
      calls.push(`GET ${path}`);
      const r = routes[path];
      if (r instanceof Error) throw r;
      if (r === undefined) throw new Error(`unmocked GET ${path}`);
      return typeof r === 'function' ? (r as () => unknown)() : r;
    },
    post: async (path: string) => {
      calls.push(`POST ${path}`);
      const r = routes[`POST ${path}`];
      if (r instanceof Error) throw r;
      return {};
    },
  },
}));

import { ApiError } from '../lib/http';
import { JobsScreen } from './jobs-screen';
import JobDetailScreen from '../app/belize-connect/job/[slug]';
import ApplicationsScreen from '../app/belize-connect/applications/index';
import ApplicationDetailScreen from '../app/belize-connect/applications/[id]';

const card = (o: Record<string, unknown> = {}) => ({
  id: 'j1', title: 'Barista', slug: 'barista', employmentType: 'FULL_TIME', workArrangement: 'ONSITE', district: 'BELIZE',
  city: 'Belize City', salary: null, applicationDeadline: null, publishedAt: null,
  company: { name: 'Cafe Co', slug: 'cafe-co' }, category: null, ...o,
});
const job = (o: Record<string, unknown> = {}) => ({
  ...card(), description: 'Make coffee.', responsibilities: null, requirements: null, preferredQualifications: null,
  openings: null, benefits: [], skills: [], availability: 'OPEN', ...o,
});
const application = (o: Record<string, unknown> = {}) => ({
  id: 'a1', jobSlug: 'barista', jobTitle: 'Barista', company: 'Cafe Co', status: 'SUBMITTED', submittedAt: '2026-01-02T00:00:00Z',
  coverLetter: null, timeline: [], interviews: [], ...o,
});

beforeEach(() => {
  cleanup();
  for (const k of Object.keys(routes)) delete routes[k];
  calls.length = 0;
  params = {};
});

describe('job discovery', () => {
  it('lists what the API returns, with salary only when the API sent one', async () => {
    routes['/jobs/categories'] = [];
    routes['/jobs?page=1'] = {
      total: 2, page: 1, pageSize: 20,
      items: [
        card(),
        card({ id: 'j2', title: 'Chef', slug: 'chef', salary: { minMinor: 150000, maxMinor: 200000, period: 'MONTH', visibility: 'RANGE' } }),
      ],
    };
    render(<JobsScreen />);
    await waitFor(() => expect(screen.getByText('Chef')).toBeTruthy());
    expect(screen.getByText('Barista')).toBeTruthy();
    expect(screen.getByText('BZ$1,500 – BZ$2,000 per month')).toBeTruthy();
    expect(screen.queryAllByText(/\$/).length).toBe(1); // the hidden-salary job shows none
  });

  it('says so when there are no jobs, and when a search matches none', async () => {
    routes['/jobs/categories'] = [];
    routes['/jobs?page=1'] = { total: 0, page: 1, pageSize: 20, items: [] };
    render(<JobsScreen />);
    await waitFor(() => expect(screen.getByText('No jobs are listed right now')).toBeTruthy());
    cleanup();
    routes['/jobs?q=zzz&page=1'] = { total: 0, page: 1, pageSize: 20, items: [] };
    render(<JobsScreen />);
    fireEvent.change(screen.getByLabelText('Search jobs'), { target: { value: 'zzz' } });
    await waitFor(() => expect(screen.getByText('No jobs match')).toBeTruthy(), { timeout: 3000 });
    expect(calls).toContain('GET /jobs?q=zzz&page=1'); // filtering was asked of the API
  });

  it('shows an error with a retry, not a blank screen', async () => {
    routes['/jobs/categories'] = [];
    routes['/jobs?page=1'] = new ApiError('server', 'Jobs are down.', 500);
    render(<JobsScreen />);
    await waitFor(() => expect(screen.getByText('Jobs are down.')).toBeTruthy());
    expect(screen.getByText('Try again')).toBeTruthy();
  });
});

describe('job detail defers to the server on availability', () => {
  it('a listing the API says is OPEN is not called closed, even with a deadline long past', async () => {
    params = { slug: 'barista' };
    routes['/jobs/barista'] = job({ availability: 'OPEN', applicationDeadline: '2001-01-01T00:00:00Z' });
    render(<JobDetailScreen />);
    await waitFor(() => expect(screen.getByText('Make coffee.')).toBeTruthy());
    expect(screen.queryByText('The application deadline has passed.')).toBeNull();
    expect(screen.queryByText('The employer has closed this listing.')).toBeNull();
  });
  it('a listing the API says is CLOSED is shown closed, even with a deadline far ahead', async () => {
    params = { slug: 'barista' };
    routes['/jobs/barista'] = job({ availability: 'CLOSED', applicationDeadline: '2099-01-01T00:00:00Z' });
    render(<JobDetailScreen />);
    await waitFor(() => expect(screen.getByText('The employer has closed this listing.')).toBeTruthy());
  });
  it('a missing job reads as an error the person can retry', async () => {
    params = { slug: 'gone' };
    routes['/jobs/gone'] = new ApiError('server', 'Job not found.', 404);
    render(<JobDetailScreen />);
    await waitFor(() => expect(screen.getByText('Job not found.')).toBeTruthy());
  });
});

describe('my applications', () => {
  it('lists them with the API status in the shared words, and says so when there are none', async () => {
    routes['/job-seeker/applications'] = [application(), application({ id: 'a2', jobTitle: 'Chef', status: 'REJECTED' })];
    render(<ApplicationsScreen />);
    await waitFor(() => expect(screen.getByText('Submitted')).toBeTruthy());
    expect(screen.getByText('Not selected')).toBeTruthy();
    cleanup();
    routes['/job-seeker/applications'] = [];
    render(<ApplicationsScreen />);
    await waitFor(() => expect(screen.getByText('You have not applied to any jobs yet')).toBeTruthy());
  });

  it('a non-customer sees the server refusal rather than an empty list', async () => {
    routes['/job-seeker/applications'] = new ApiError('server', 'You do not have an approved role for this action.', 403);
    render(<ApplicationsScreen />);
    await waitFor(() => expect(screen.getByText('You do not have an approved role for this action.')).toBeTruthy());
  });

  it('shows the API status even when its own history ends somewhere else, and offers no withdraw', async () => {
    params = { id: 'a1' };
    routes['/job-seeker/applications/a1'] = application({
      status: 'REJECTED',
      timeline: [{ from: 'SUBMITTED', to: 'HIRED', note: null, at: '2026-01-03T00:00:00Z' }],
    });
    render(<ApplicationDetailScreen />);
    // A phone that took the latest history entry as the status would say "Hired" and offer withdraw.
    await waitFor(() => expect(screen.getAllByText('Not selected').length).toBeGreaterThan(0));
    expect(screen.queryByText('Withdraw application')).toBeNull();
  });

  it('withdraw asks the API, then shows the status the API now holds', async () => {
    params = { id: 'a1' };
    let status = 'SUBMITTED';
    routes['/job-seeker/applications/a1'] = () => application({ status });
    render(<ApplicationDetailScreen />);
    await waitFor(() => expect(screen.getByText('Withdraw application')).toBeTruthy());
    status = 'WITHDRAWN';
    fireEvent.click(screen.getByText('Withdraw application'));
    await waitFor(() => expect(screen.getByText('Withdrawn')).toBeTruthy());
    expect(calls).toContain('POST /job-seeker/applications/a1/withdraw');
    expect(screen.queryByText('Withdraw application')).toBeNull();
  });
});
