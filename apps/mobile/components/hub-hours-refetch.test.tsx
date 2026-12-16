import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';

// MDF-1783: out-of-date terminal hours re-read themselves; the courier never has to refresh by hand.
// jsdom + react-native-web, NOT a device: AppState here is react-native-web's, driven by the page's visibility.
const jobs: Array<Record<string, unknown> | Error> = [];
let gets = 0;
vi.mock('expo-document-picker', () => ({}));
vi.mock('expo-image-picker', () => ({}));
vi.mock('expo-router', () => ({ Redirect: () => null, useRouter: () => ({ replace: () => {} }), useLocalSearchParams: () => ({ id: 'leg1' }) }));
vi.mock('../lib/auth-context', () => ({ useAuth: () => ({ me: { id: 'u1', roles: [] } }) }));
vi.mock('../lib/api', () => ({
  mobileApi: {
    get: async (path: string) => {
      if (path.endsWith('/code')) return { code: '123456' };
      gets += 1;
      const j = jobs[Math.min(gets - 1, jobs.length - 1)]!;
      if (j instanceof Error) throw new Error('Network request failed');
      return j;
    },
    post: async () => ({}),
  },
}));

import Leg from '../app/jobs/[id]';
import { FOREGROUND_REFETCH_GAP_MS, MAX_SHOWN_AGE_MS, resetHubHoursRefetchThrottle, useLiveHubHours } from '../lib/use-live-hub-hours';
import { hubHoursSummary } from '../lib/driver-legs';

const AT = '2026-12-16T15:00:00.000Z';
const OLD = '2026-12-16T14:50:00.000Z'; // ten minutes before the device clock: the screen cannot trust it
const hours = (at: string) => ({ hubId: 'h1', at, configured: true, isOpen: true, openTime: '08:00', closeTime: '17:30', isException: false, reason: null, nextOpen: null });
const door = { kind: 'ADDRESS', name: 'Pat', phone: '5015551234', address: '1 Street', area: 'Town', instructions: null, navigationUrl: 'https://maps.example/d' };
const leg = (at: string) => ({
  id: 'leg1', jobKind: 'FIRST_MILE', reference: 'REF-1', status: 'ASSIGNED', statusLabel: 'Offered', nextActionLabel: null, modeLabel: 'Road',
  addressUnlocked: true, contactUnlocked: true, pickup: door,
  dropoff: { kind: 'HUB', name: 'Belize City Terminal', phone: '5015550000', address: '2 Road', area: 'Belize City', instructions: null, navigationUrl: 'https://maps.example/h', hours: hours(at) },
  parcel: { description: 'Box', pieces: 1, weightGrams: null }, feeMinor: 100, handoffCodeHeldBy: 'the terminal staff', pinAttemptsRemaining: 5, legStatus: 'ASSIGNED',
});

beforeEach(() => {
  cleanup();
  jobs.length = 0;
  gets = 0;
  resetHubHoursRefetchThrottle();
  vi.useFakeTimers({ shouldAdvanceTime: true });
  vi.setSystemTime(new Date(AT));
});
afterEach(() => vi.useRealTimers());

describe('the leg screen corrects its own terminal hours', () => {
  it('shows old hours neutrally, re-reads the job by itself, and then shows the right label with no tap', async () => {
    jobs.push(leg(OLD), leg(AT));
    render(<Leg />);
    await screen.findByText('Open now · closes 5:30 PM');
    expect(gets).toBe(2); // the first read, and the one the screen made for itself
    expect(screen.queryByText(/refresh to update/)).toBeNull();
  });

  it('while the answer has not come, the label is neutral and does not ask the courier to refresh', async () => {
    jobs.push(leg(OLD)); // the server keeps answering with old data
    render(<Leg />);
    await screen.findByText('Hours may be out of date · updating');
    expect(screen.queryByText(/refresh to update/)).toBeNull();
    expect(screen.queryByText(/Open now/)).toBeNull();
  });

  it('a re-read that fails leaves the neutral label and no error banner', async () => {
    jobs.push(leg(OLD), new Error('offline'));
    render(<Leg />);
    await screen.findByText('Hours may be out of date · updating');
    await vi.waitFor(() => expect(gets).toBe(2));
    expect(screen.getByText('Hours may be out of date · updating')).toBeTruthy();
    expect(screen.queryByText(/No connection|Could not load/)).toBeNull();
  });
});

describe('a same-day change reaches a leg screen left open', () => {
  it('re-reads by itself once the data is old enough and shows the new hours', async () => {
    const closed = leg(AT);
    const after = new Date(Date.parse(AT) + MAX_SHOWN_AGE_MS).toISOString();
    closed.dropoff.hours = { ...hours(after), isOpen: false, isException: true, reason: 'Closed early' } as never;
    jobs.push(leg(AT), closed);
    render(<Leg />);
    await screen.findByText('Open now · closes 5:30 PM');
    expect(gets).toBe(1);
    await act(async () => void (await vi.advanceTimersByTimeAsync(MAX_SHOWN_AGE_MS)));
    await vi.waitFor(() => expect(screen.queryByText(/Open now/)).toBeNull());
    expect(gets).toBe(2);
  });
});

describe('a terminal with no schedule yet (MDF-1830)', () => {
  it('shows nothing, then shows the hours once they are entered, with no tap', async () => {
    const bare = leg(AT);
    bare.dropoff.hours = { ...hours(AT), configured: false } as never;
    jobs.push(bare, leg(new Date(Date.parse(AT) + MAX_SHOWN_AGE_MS).toISOString()));
    render(<Leg />);
    await screen.findByText(/Belize City Terminal/);
    expect(screen.queryByText(/Open now|Hours may/)).toBeNull();
    await act(async () => void (await vi.advanceTimersByTimeAsync(MAX_SHOWN_AGE_MS)));
    await screen.findByText('Open now · closes 5:30 PM');
  });
});

describe('returning to the app re-reads the hours', () => {
  function Probe({ refetch }: { refetch: () => unknown }) {
    const live = useLiveHubHours(hours(AT), refetch);
    return <span>{live.stale ? 'STALE' : 'FRESH'}</span>;
  }
  const state = (s: 'visible' | 'hidden') => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => s });
    act(() => void document.dispatchEvent(new Event('visibilitychange')));
  };

  it('AppState becoming active re-reads, going to the background does not, and fast repeats are ignored', () => {
    const refetch = vi.fn();
    state('visible');
    render(<Probe refetch={refetch} />);
    state('hidden');
    expect(refetch).not.toHaveBeenCalled();
    act(() => void vi.advanceTimersByTime(FOREGROUND_REFETCH_GAP_MS + 1));
    state('visible');
    expect(refetch).toHaveBeenCalledTimes(1);
    state('hidden');
    state('visible');
    expect(refetch).toHaveBeenCalledTimes(1);
  });

  it('asks nothing while the app is out of view, however old the data gets', () => {
    const refetch = vi.fn();
    state('visible');
    render(<Probe refetch={refetch} />);
    state('hidden');
    act(() => void vi.advanceTimersByTime(3 * MAX_SHOWN_AGE_MS));
    expect(refetch).not.toHaveBeenCalled();
  });

  it('the words: "updating" when the screen re-reads, the old instruction when nothing will', () => {
    expect(hubHoursSummary(hours(AT) as never, true, true)?.text).toBe('Hours may be out of date · updating');
    expect(hubHoursSummary(hours(AT) as never, true)?.text).toBe('Hours may be out of date · refresh to update');
  });
});
