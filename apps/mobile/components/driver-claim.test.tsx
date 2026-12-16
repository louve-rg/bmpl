import { useEffect } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ApiError } from '../lib/http';

const posted: string[] = [];
const pushed: string[] = [];
const lists: Record<string, unknown[]> = {};
let pool: unknown[] | Error = [];
let claimAnswer: () => Promise<unknown>;

vi.mock('expo-router', () => ({
  Redirect: () => null,
  useRouter: () => ({ push: (p: string) => pushed.push(p) }),
  useFocusEffect: (cb: () => void) => useEffect(cb, [cb]),
}));
vi.mock('../lib/auth-context', () => ({ useAuth: () => ({ me: { id: 'u1', roles: [] } }) }));
vi.mock('../lib/api', () => ({
  mobileApi: {
    get: async (path: string) => {
      if (path === '/driver/profile') return null;
      if (path === '/driver/eligibility') return { eligible: true, reasons: [], reasonDetails: [] };
      if (path === '/driver/jobs/claimable') {
        if (pool instanceof Error) throw pool;
        return pool;
      }
      return lists[path.split('scope=')[1]!] ?? [];
    },
    post: async (path: string) => {
      posted.push(path);
      return claimAnswer();
    },
  },
}));

import Jobs from '../app/jobs/index';
import Unclaimed from '../app/jobs/unclaimed';

const job = (id: string, over: Record<string, unknown> = {}) => ({
  id, kind: 'FIRST_MILE', kindLabel: 'Shipping pickup', reference: `REF-${id}`,
  pickup: { name: null, area: 'Town' }, dropoff: { name: 'Hub', area: null }, load: '1 parcel',
  status: 'PENDING_ASSIGNMENT', statusLabel: 'Waiting', view: 'available', feeMinor: 100, offerExpiresAt: null, ...over,
});
const claim = (path: string, youPassed = false) => ({ claimPath: path, dispatchExhaustedAt: '2026-12-15T15:00:00.000Z', youPassed, inAvailableJobs: !youPassed });
const leg = (id: string, passed = false) => job(id, { claim: claim(`/driver/jobs/legs/${id}/claim`, passed) });
const delivery = (id: string) => job(id, { kind: 'MARKETPLACE', claim: claim(`/driver/jobs/${id}/claim`) });
const refusal = (status: number, message: string) => () => Promise.reject(new ApiError('server', message, status));
const button = (ref: string) => screen.getByRole('button', { name: `Claim ${ref}` });

beforeEach(() => {
  cleanup();
  posted.length = 0;
  pushed.length = 0;
  for (const k of Object.keys(lists)) delete lists[k];
  pool = [];
  claimAnswer = async () => ({});
});

describe('claiming unclaimed work', () => {
  it('the offered tab shows an unclaimed job with a claim button and counts it', async () => {
    lists.available = [leg('c1')];
    render(<Jobs />);
    expect(await screen.findByText('REF-c1')).toBeTruthy();
    expect(screen.getAllByRole('tab').map((t) => t.textContent)).toContain('Offered (1)');
    expect(button('REF-c1')).toBeTruthy();
    expect(screen.queryByText(/on the website/)).toBeNull();
    // Not this driver's job yet, so there is no detail screen to open.
    fireEvent.click(screen.getByText('REF-c1'));
    expect(pushed).toEqual([]);
  });

  it('claims on the server’s own claim path and opens the leg screen', async () => {
    lists.available = [leg('c1')];
    render(<Jobs />);
    await screen.findByText('REF-c1');
    fireEvent.click(button('REF-c1'));
    await waitFor(() => expect(pushed).toEqual(['/jobs/c1']));
    expect(posted).toEqual(['/driver/jobs/legs/c1/claim']);
  });

  it('opens the delivery screen for a marketplace claim', async () => {
    lists.available = [delivery('m1')];
    render(<Jobs />);
    await screen.findByText('REF-m1');
    fireEvent.click(button('REF-m1'));
    await waitFor(() => expect(pushed).toEqual(['/deliveries/m1']));
    expect(posted).toEqual(['/driver/jobs/m1/claim']);
  });

  it('sends one claim at a time', async () => {
    lists.available = [leg('c1'), leg('c2')];
    claimAnswer = () => new Promise(() => {});
    render(<Jobs />);
    await screen.findByText('REF-c1');
    fireEvent.click(button('REF-c1'));
    fireEvent.click(button('REF-c2'));
    expect(posted).toEqual(['/driver/jobs/legs/c1/claim']);
  });

  it.each([
    [409, 'This job already has a driver.'],
    [404, 'Job not found.'],
  ])('a lost race (%i) is told in the server’s words and the row leaves', async (status, message) => {
    lists.available = [leg('c1')];
    claimAnswer = () => {
      lists.available = [];
      return refusal(status, message)();
    };
    render(<Jobs />);
    await screen.findByText('REF-c1');
    fireEvent.click(button('REF-c1'));
    expect(await screen.findByText(`REF-c1: ${message}`)).toBeTruthy();
    await waitFor(() => expect(screen.queryByText('REF-c1')).toBeNull());
    expect(pushed).toEqual([]);
  });

  it('any other refusal stays on its card in the server’s words', async () => {
    lists.available = [leg('c1')];
    claimAnswer = refusal(400, 'You already have the maximum number of active jobs.');
    render(<Jobs />);
    await screen.findByText('REF-c1');
    fireEvent.click(button('REF-c1'));
    expect(await screen.findByText('You already have the maximum number of active jobs.')).toBeTruthy();
    expect(screen.getByText('REF-c1')).toBeTruthy();
    expect(pushed).toEqual([]);
  });

  it('no answer is reported as unknown, never as failed or done', async () => {
    lists.available = [leg('c1')];
    claimAnswer = () => Promise.reject(new ApiError('network', 'Network request failed'));
    render(<Jobs />);
    await screen.findByText('REF-c1');
    fireEvent.click(button('REF-c1'));
    expect(await screen.findByText(/^No answer, so we do not know whether REF-c1 was claimed/)).toBeTruthy();
    expect(pushed).toEqual([]);
  });

  it('links to the unclaimed jobs screen', async () => {
    render(<Jobs />);
    fireEvent.click(await screen.findByRole('button', { name: 'Unclaimed jobs' }));
    expect(pushed).toEqual(['/jobs/unclaimed']);
  });
});

describe('unclaimed jobs screen', () => {
  it('lists the whole pool, saying which ones the driver passed on, and claims one', async () => {
    pool = [leg('c1'), leg('c2', true)];
    render(<Unclaimed />);
    expect(await screen.findByText('REF-c2')).toBeTruthy();
    expect(screen.getAllByText('You passed on this one. You can still claim it.')).toHaveLength(1);
    fireEvent.click(button('REF-c2'));
    await waitFor(() => expect(pushed).toEqual(['/jobs/c2']));
    expect(posted).toEqual(['/driver/jobs/legs/c2/claim']);
  });

  it('says there is none only when the server answered with none', async () => {
    render(<Unclaimed />);
    expect(await screen.findByText('No unclaimed jobs right now.')).toBeTruthy();
  });

  it('shows the server’s refusal to list, not an empty list', async () => {
    pool = new ApiError('server', 'No driver profile.', 403);
    render(<Unclaimed />);
    expect(await screen.findByText('No driver profile.')).toBeTruthy();
    expect(screen.queryByText('No unclaimed jobs right now.')).toBeNull();
  });
});
