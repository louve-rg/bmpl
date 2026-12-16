import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';

// MDF-1776: the courier's leg screen shows a terminal's opening hours. jsdom + react-native-web, NOT a device.
let job: Record<string, unknown> = {};
vi.mock('expo-document-picker', () => ({}));
vi.mock('expo-image-picker', () => ({}));
vi.mock('expo-router', () => ({ Redirect: () => null, useRouter: () => ({ replace: () => {} }), useLocalSearchParams: () => ({ id: 'leg1' }) }));
vi.mock('../lib/auth-context', () => ({ useAuth: () => ({ me: { id: 'u1', roles: [] } }) }));
vi.mock('../lib/api', () => ({ mobileApi: { get: async (path: string) => (path.endsWith('/code') ? { code: '123456' } : job), post: async () => ({}) } }));

import Leg from '../app/jobs/[id]';

const hours = (o: Record<string, unknown> = {}) => ({ hubId: 'h1', at: '2026-12-16T15:00:00.000Z', configured: true, isOpen: true, openTime: '08:00', closeTime: '17:30', isException: false, reason: null, nextOpen: null, ...o });
const door = { kind: 'ADDRESS', name: 'Pat', phone: '5015551234', address: '1 Street', area: 'Town', instructions: null, navigationUrl: 'https://maps.example/d' };
const hub = (h: unknown) => ({ kind: 'HUB', name: 'Belize City Terminal', phone: '5015550000', address: '2 Road', area: 'Belize City', instructions: null, navigationUrl: 'https://maps.example/h', hours: h });
const leg = (over: Record<string, unknown> = {}) => ({ id: 'leg1', jobKind: 'FIRST_MILE', reference: 'REF-1', status: 'ASSIGNED', statusLabel: 'Offered', nextActionLabel: null, modeLabel: 'Road', addressUnlocked: true, contactUnlocked: true, pickup: door, dropoff: hub(hours()), parcel: { description: 'Box', pieces: 1, weightGrams: null }, feeMinor: 100, handoffCodeHeldBy: 'the terminal staff', pinAttemptsRemaining: 5, legStatus: 'ASSIGNED', ...over });
const show = async () => {
  render(<Leg />);
  await screen.findByText(/REF-1/);
};

// The snapshot is served at AT; the device clock is read against it to tell fresh data from old data.
const AT = '2026-12-16T15:00:00.000Z';
beforeEach(() => {
  cleanup();
  vi.useFakeTimers({ shouldAdvanceTime: true });
  vi.setSystemTime(new Date(AT));
});
afterEach(() => vi.useRealTimers());

describe('a terminal’s hours on the leg screen', () => {
  it('open: today’s closing time, as the server resolved it, in 12-hour Belize wall-clock text', async () => {
    job = leg();
    await show();
    screen.getByText('Open now · closes 5:30 PM');
  });
  it('closed: the next day it opens, and an exception’s reason in the server’s words', async () => {
    job = leg({ dropoff: hub(hours({ isOpen: false, openTime: null, closeTime: null, isException: true, reason: 'Public holiday', nextOpen: { date: '2026-12-17', openTime: '08:00', closeTime: '17:30' } })) });
    await show();
    screen.getByText(/Closed · next open Dec 17 at 8:00 AM/);
    screen.getByText(/\(Public holiday\)/);
  });
  it('closed with nothing opening soon says only "Closed"', async () => {
    job = leg({ dropoff: hub(hours({ isOpen: false, openTime: null, closeTime: null })) });
    await show();
    screen.getByText('Closed');
  });
  it('no schedule entered, or no hours at all, or a door: nothing is shown, no status is invented', async () => {
    for (const h of [hours({ configured: false }), null, undefined]) {
      cleanup();
      job = leg({ dropoff: hub(h) });
      await show();
      expect(screen.queryByText(/Open now|Closed/)).toBeNull();
    }
  });
  it('hours are there before the job is accepted, and Navigate and Call are still there', async () => {
    job = leg({ status: 'ASSIGNED', legStatus: 'ASSIGNED' });
    await show();
    screen.getByText('Open now · closes 5:30 PM');
    expect(screen.getAllByText('Navigate').length).toBe(2);
    expect(screen.getAllByText('Call').length).toBe(2);
  });
});

describe('while the leg screen stays open (MDF-1776: the label must not outlive its closing time)', () => {
  // Belize is UTC-6: the fixture snapshot is 09:00 Belize, open until 17:30.
  const later = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));

  it('says Open now before closing and not after it', async () => {
    job = leg();
    await show();
    screen.getByText('Open now · closes 5:30 PM');
    await later(8 * 3_600_000 + 20 * 60_000); // 17:20
    screen.getByText('Open now · closes 5:30 PM');
    await later(11 * 60_000); // 17:31
    expect(screen.queryByText(/Open now/)).toBeNull();
    screen.getByText('Closed');
  });

  it('goes neutral once the Belize day has changed', async () => {
    job = leg();
    await show();
    await later(16 * 3_600_000); // 01:00 next day
    expect(screen.queryByText(/Open now/)).toBeNull();
    screen.getByText('Hours may be out of date · updating'); // MDF-1783: the screen re-reads on its own, so it never tells the courier to refresh
    expect(screen.queryByText(/refresh to update/)).toBeNull();
  });
  it('a snapshot already an hour old when the screen opens (remount from cache) is neutral, not "Open now"', async () => {
    vi.setSystemTime(new Date(Date.parse(AT) + 60 * 60_000));
    job = leg();
    await show();
    expect(screen.queryByText(/Open now/)).toBeNull();
    screen.getByText('Hours may be out of date · updating'); // MDF-1783: the screen re-reads on its own, so it never tells the courier to refresh
    expect(screen.queryByText(/refresh to update/)).toBeNull();
  });
  it('a device clock far behind the server is neutral too, never a confident answer', async () => {
    vi.setSystemTime(new Date(Date.parse(AT) - 60 * 60_000));
    job = leg();
    await show();
    expect(screen.queryByText(/Open now/)).toBeNull();
    screen.getByText('Hours may be out of date · updating'); // MDF-1783: the screen re-reads on its own, so it never tells the courier to refresh
    expect(screen.queryByText(/refresh to update/)).toBeNull();
  });
});
