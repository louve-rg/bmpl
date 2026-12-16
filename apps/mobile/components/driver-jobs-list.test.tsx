import { useEffect } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';

const calls: string[] = [];
const pushed: string[] = [];
const lists: Record<string, unknown> = {};

vi.mock('expo-router', () => ({
  Redirect: () => null,
  useRouter: () => ({ push: (p: string) => pushed.push(p) }),
  useFocusEffect: (cb: () => void) => useEffect(cb, [cb]),
}));
vi.mock('../lib/auth-context', () => ({ useAuth: () => ({ me: { id: 'u1', roles: [] } }) }));
vi.mock('../lib/api', () => ({
  mobileApi: {
    get: async (path: string) => {
      calls.push(path);
      if (path === '/driver/profile') return null;
      if (path === '/driver/eligibility') return { eligible: true, reasons: [], reasonDetails: [] };
      // What the server's badge route would say: it counts work this screen does not show.
      if (path === '/driver/jobs/counts') return { assigned: 7, active: 7, available: 7, completed: 7 };
      const scope = path.split('scope=')[1]!;
      const v = lists[scope] ?? [];
      if (v instanceof Error) throw v;
      return v;
    },
  },
}));

import Jobs from '../app/jobs/index';

const EXPIRES = '2026-12-20T18:30:00.000Z';
const job = (id: string, over: Record<string, unknown> = {}) => ({ id, kind: 'FIRST_MILE', kindLabel: 'Shipping pickup', reference: `REF-${id}`, pickup: { name: null, area: 'Town' }, dropoff: { name: 'Hub', area: null }, load: '1 parcel', status: 'ASSIGNED', statusLabel: 'Offered', view: 'available', feeMinor: 100, offerExpiresAt: null, ...over });
const market = (id: string) => job(id, { kind: 'MARKETPLACE' });
const claimable = (id: string) => job(id, { claim: { claimPath: `/driver/jobs/legs/${id}/claim` } });
const tabs = () => screen.getAllByRole('tab').map((t) => t.textContent);
const tab = (name: RegExp) => screen.getByRole('tab', { name });
const deadline = () => screen.queryByText(/^Offer expires /);

beforeEach(() => {
  cleanup();
  calls.length = 0;
  pushed.length = 0;
  for (const k of Object.keys(lists)) delete lists[k];
});

describe('driver job list', () => {
  it('each tab badge counts the jobs that tab shows, not the ones it hides', async () => {
    lists.assigned = [job('a1', { view: 'assigned' }), claimable('c0')];
    lists.active = [claimable('c9')];
    lists.available = [job('o1'), job('o2'), claimable('c1'), market('m3')];
    render(<Jobs />);
    await screen.findByText('REF-a1');
    // A driver's own marketplace delivery counts and shows; unclaimed work stays on the website.
    expect(tabs()).toEqual(['Assigned (1)', 'Active (0)', 'Offered (3)', 'Completed (0)']);
  });

  it('opens a marketplace delivery on its own screen and a shipment leg on the leg screen', async () => {
    lists.assigned = [job('a1', { view: 'assigned' }), market('m1')];
    render(<Jobs />);
    fireEvent.click(await screen.findByText('REF-m1'));
    fireEvent.click(screen.getByText('REF-a1'));
    expect(pushed).toEqual(['/deliveries/m1', '/jobs/a1']);
  });

  it('does not say there is nothing and then that there is more', async () => {
    lists.assigned = [claimable('c1'), claimable('c2')];
    render(<Jobs />);
    expect(await screen.findByText(/^2 jobs here are unclaimed work/)).toBeTruthy();
    expect(screen.queryByText(/^Nothing /)).toBeNull();
    expect(screen.queryByText(/more job/)).toBeNull();
  });

  it('opens on the first tab with work it can actually show', async () => {
    lists.active = [claimable('c1')];
    lists.available = [job('o1')];
    render(<Jobs />);
    expect(await screen.findByText('REF-o1')).toBeTruthy();
  });

  it('shows when an offer expires, on the offered tab only', async () => {
    lists.available = [job('o1', { offerExpiresAt: EXPIRES })];
    lists.assigned = [job('a1', { view: 'assigned', offerExpiresAt: EXPIRES })];
    render(<Jobs />);
    await screen.findByText('REF-a1');
    expect(deadline()).toBeNull();
    fireEvent.click(tab(/^Offered/));
    await screen.findByText('REF-o1');
    const when = new Date(EXPIRES).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
    expect(deadline()!.textContent).toBe(`Offer expires ${when}`);
  });

  it('invents no deadline when the server sends none', async () => {
    lists.available = [job('o1')];
    render(<Jobs />);
    await screen.findByText('REF-o1');
    expect(deadline()).toBeNull();
  });

  it('writes a fee in the currency the server named, and guesses none when it names none', async () => {
    lists.available = [
      job('o1', { feeMinor: 150000, currency: 'USD' }),
      job('o2', { feeMinor: 150050, currency: 'BZD' }),
      job('o3', { feeMinor: 150000, currency: null }),
      job('o4', { feeMinor: 2500 }),
    ];
    render(<Jobs />);
    await screen.findByText('REF-o1');
    expect(screen.getByText('US$1,500')).toBeTruthy();
    expect(screen.getByText('BZ$1,500.50')).toBeTruthy();
    expect(screen.getByText('$1,500')).toBeTruthy();
    expect(screen.getByText('$25')).toBeTruthy();
    expect(screen.queryByText('BZ$25')).toBeNull();
    expect(screen.queryByText('BZ$1,500')).toBeNull();
  });

  it('keeps the open list when another tab cannot be counted, and shows no number for it', async () => {
    lists.assigned = [job('a1', { view: 'assigned' })];
    lists.completed = new Error('boom');
    render(<Jobs />);
    await screen.findByText('REF-a1');
    expect(tabs()).toEqual(['Assigned (1)', 'Active (0)', 'Offered (0)', 'Completed']);
    expect(screen.queryByText('boom')).toBeNull();
  });
});
