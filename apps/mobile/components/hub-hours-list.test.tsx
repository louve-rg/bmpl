import { useEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';

// MDF-1776: an offered job's terminal shows its hours in the list, before the courier accepts. jsdom, NOT a device.
vi.mock('expo-router', () => ({ Redirect: () => null, useRouter: () => ({ push: () => {} }), useFocusEffect: (cb: () => void) => useEffect(cb, [cb]) }));
vi.mock('../lib/auth-context', () => ({ useAuth: () => ({ me: { id: 'u1', roles: [] } }) }));
vi.mock('../lib/api', () => ({
  mobileApi: {
    get: async (path: string) => {
      if (path === '/driver/profile') return null;
      if (path === '/driver/eligibility') return { eligible: true, reasons: [], reasonDetails: [] };
      if (path === '/driver/jobs/counts') return { assigned: 0, active: 0, available: 2, completed: 0 };
      return path.includes('scope=available') ? offered : [];
    },
  },
}));

import Jobs from '../app/jobs/index';

let offered: unknown[] = [];
const h = (o: Record<string, unknown> = {}) => ({ hubId: 'h1', at: '2026-12-16T15:00:00.000Z', configured: true, isOpen: true, openTime: '08:00', closeTime: '17:00', isException: false, reason: null, nextOpen: null, ...o });
const job = (id: string, pickup: unknown) => ({ id, kind: 'LAST_MILE', kindLabel: 'Shipping delivery', reference: `REF-${id}`, pickup, dropoff: { kind: 'ADDRESS', name: null, area: 'Town' }, load: '1 parcel', status: 'ASSIGNED', statusLabel: 'Offered', view: 'available', feeMinor: 100, offerExpiresAt: null });
const hubPlace = (hours: unknown) => ({ kind: 'HUB', name: 'Belize City Terminal', area: 'Belize City', hours });

beforeEach(() => {
  cleanup();
  vi.useFakeTimers({ shouldAdvanceTime: true });
  vi.setSystemTime(new Date('2026-12-16T15:00:00.000Z')); // when the fixtures' snapshots were served
});
afterEach(() => vi.useRealTimers());

describe('a terminal’s hours on an offered job', () => {
  it('shows open and closed terminals’ hours, the name and "Terminal" still there', async () => {
    offered = [job('a', hubPlace(h())), job('b', hubPlace(h({ isOpen: false, closeTime: null, nextOpen: { date: '2026-12-17', openTime: '08:00', closeTime: '17:00' } })))];
    render(<Jobs />);
    await screen.findByText('REF-a');
    screen.getByText('Open now · closes 5:00 PM');
    screen.getByText('Closed · next open Dec 17 at 8:00 AM');
    expect(screen.getAllByText(/Terminal/).length).toBeGreaterThan(1);
  });
  it('an unconfigured terminal shows no status', async () => {
    offered = [job('c', hubPlace(h({ configured: false })))];
    render(<Jobs />);
    await screen.findByText('REF-c');
    expect(screen.queryByText(/Open now|Closed/)).toBeNull();
  });
});
