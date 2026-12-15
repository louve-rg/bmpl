import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';

const calls: string[] = [];
let job: Record<string, unknown> = {};
let codeReply: unknown;

vi.mock('expo-document-picker', () => ({}));
vi.mock('expo-image-picker', () => ({}));
vi.mock('expo-router', () => ({
  Redirect: () => null,
  useRouter: () => ({ replace: () => {} }),
  useLocalSearchParams: () => ({ id: 'leg1' }),
}));
vi.mock('../lib/auth-context', () => ({ useAuth: () => ({ me: { id: 'u1', roles: [] } }) }));
vi.mock('../lib/api', () => ({
  mobileApi: {
    get: async (path: string) => {
      calls.push(path);
      const v = path.endsWith('/code') ? codeReply : job;
      if (v instanceof Error) throw v;
      return v;
    },
    post: async () => ({}),
  },
}));

import Leg from '../app/jobs/[id]';

const door = { kind: 'ADDRESS', name: 'Pat', phone: null, address: '1 Street', area: 'Town', instructions: null, navigationUrl: null };
const leg = (over: Record<string, unknown> = {}) => ({ id: 'leg1', jobKind: 'FIRST_MILE', reference: 'REF-1', status: 'IN_TRANSIT', statusLabel: 'On the way', nextActionLabel: null, modeLabel: 'Road', addressUnlocked: true, contactUnlocked: true, pickup: door, dropoff: door, parcel: { description: 'Box', pieces: 1, weightGrams: null }, feeMinor: 100, handoffCodeHeldBy: 'the terminal staff', pinAttemptsRemaining: 5, legStatus: 'IN_PROGRESS', ...over });
const BLOCKED = /cannot move forward until staff resolve it/;
const reads = () => calls.filter((c) => c === '/driver/shipping-jobs/leg1').length;
const tick = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
const open = async () => {
  render(<Leg />);
  await screen.findByText(/REF-1/);
};

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  cleanup();
  calls.length = 0;
  codeReply = { code: '123456' };
});
afterEach(() => vi.useRealTimers());

describe('driver job screen', () => {
  it('a job with an open issue notices by itself when staff resolve it', async () => {
    job = leg({ legStatus: 'EXCEPTION' });
    await open();
    expect(screen.getByText(BLOCKED)).toBeTruthy();
    job = leg();
    await tick(10_000);
    expect(screen.queryByText(BLOCKED)).toBeNull();
    expect(screen.getByText("I've arrived")).toBeTruthy();
    // Resolved and the driver has the next step again: nothing left to watch.
    const after = reads();
    await tick(30_000);
    expect(reads()).toBe(after);
  });

  it('does not poll a job the driver can act on', async () => {
    job = leg();
    await open();
    await tick(30_000);
    expect(reads()).toBe(1);
  });

  it('Refresh reads the job again', async () => {
    job = leg();
    await open();
    job = leg({ statusLabel: 'Cancelled by staff', status: 'CANCELLED' });
    fireEvent.click(screen.getByText('Refresh'));
    expect(await screen.findByText('Cancelled by staff')).toBeTruthy();
    expect(screen.queryByText("I've arrived")).toBeNull();
  });

  it('Try again after a failed code load asks for the code again', async () => {
    job = leg({ status: 'ARRIVING' });
    codeReply = new Error('nope');
    await open();
    await screen.findByText(/Could not load your code/);
    codeReply = { code: '123456' };
    fireEvent.click(screen.getByText('Try again'));
    expect(await screen.findByText('123456')).toBeTruthy();
  });
});
