import { beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

// jsdom + react-native-web, NOT a device. The handover code on a shipment leg: tries left, the lock, and quick reasons for a failed attempt.
let job: Record<string, unknown> = {};
let postFailure: Error | null = null;
/** What the next read returns once a POST has failed (the server counted the try). */
let afterFailure: Record<string, unknown> | null = null;
const posted: Array<{ path: string; body: unknown }> = [];

vi.mock('expo-document-picker', () => ({}));
vi.mock('expo-image-picker', () => ({}));
vi.mock('expo-router', () => ({ Redirect: () => null, useRouter: () => ({ replace: () => {} }), useLocalSearchParams: () => ({ id: 'leg1' }) }));
vi.mock('../lib/auth-context', () => ({ useAuth: () => ({ me: { id: 'u1', roles: [] } }) }));
vi.mock('../lib/api', () => ({
  mobileApi: {
    get: async (path: string) => (path.endsWith('/code') ? { code: '123456' } : job),
    post: async (path: string, body: unknown) => {
      posted.push({ path, body });
      if (postFailure) {
        if (afterFailure) job = afterFailure;
        throw postFailure;
      }
      return {};
    },
  },
}));

import Leg from '../app/jobs/[id]';
import { ApiError } from '../lib/http';

const door = { kind: 'ADDRESS', name: 'Pat', phone: null, address: '1 Street', area: 'Town', instructions: null, navigationUrl: null };
const leg = (over: Record<string, unknown> = {}) => ({
  id: 'leg1', jobKind: 'LAST_MILE', reference: 'REF-1', status: 'ARRIVING', statusLabel: 'Arriving', nextActionLabel: null, modeLabel: 'Road',
  addressUnlocked: true, contactUnlocked: true, pickup: door, dropoff: door, parcel: { description: 'Box', pieces: 1, weightGrams: null },
  feeMinor: 100, handoffCodeHeldBy: 'the person receiving it', pinAttemptsRemaining: 5, legStatus: 'IN_PROGRESS', ...over,
});
const open = async () => {
  render(<Leg />);
  await screen.findByText(/REF-1/);
};
const triesText = /tr(y|ies) left/;

beforeEach(() => {
  cleanup();
  job = leg();
  postFailure = null;
  afterFailure = null;
  posted.length = 0;
});

describe('handover code: tries left and the lock', () => {
  it('says nothing about tries before any wrong code', async () => {
    await open();
    expect(screen.getByText('Complete handover')).toBeTruthy();
    expect(screen.queryByText(triesText)).toBeNull();
  });

  it.each([
    [3, '3 tries left before this handover locks.'],
    [1, '1 try left before this handover locks.'],
  ])('%i left is shown', async (n, words) => {
    job = leg({ pinAttemptsRemaining: n });
    await open();
    expect(screen.getByText(words)).toBeTruthy();
  });

  it('at zero the handover is locked: no code box, no button, and it says who to contact', async () => {
    job = leg({ pinAttemptsRemaining: 0 });
    await open();
    expect(screen.getByText(/This handover is locked after too many wrong codes/)).toBeTruthy();
    expect(screen.queryByText('Complete handover')).toBeNull();
    expect(screen.queryByPlaceholderText('Code')).toBeNull();
  });

  it('a wrong code shows the server’s words and then the new count', async () => {
    await open();
    postFailure = new ApiError('server', 'Incorrect code. Please try again.', 400);
    afterFailure = leg({ pinAttemptsRemaining: 4 });
    fireEvent.change(screen.getByPlaceholderText('Code'), { target: { value: '000000' } });
    fireEvent.change(screen.getByPlaceholderText('Who took it'), { target: { value: 'Pat' } });
    fireEvent.click(screen.getByText('Complete handover'));
    expect(await screen.findByText('Incorrect code. Please try again.')).toBeTruthy();
    await waitFor(() => expect(screen.getByText('4 tries left before this handover locks.')).toBeTruthy());
  });

  it('the count belongs to the handover only: not shown when collecting or at a hub', async () => {
    job = leg({ jobKind: 'FIRST_MILE', status: 'DRIVER_ACCEPTED', requiresPickupPin: true, pinAttemptsRemaining: 2 });
    await open();
    expect(screen.getByText('Confirm pickup')).toBeTruthy();
    expect(screen.queryByText(triesText)).toBeNull();
  });
});

describe('quick reasons for a failed attempt', () => {
  it('fill the reason box and are sent as the reason, still editable', async () => {
    await open();
    fireEvent.click(screen.getByText('Report an issue'));
    fireEvent.click(screen.getByText('Recipient not available'));
    const box = screen.getByPlaceholderText('Reason') as HTMLTextAreaElement;
    expect(box.value).toBe('Recipient not available');
    fireEvent.change(box, { target: { value: 'Recipient not available, phone off' } });
    fireEvent.click(screen.getByText('Send report'));
    await screen.findByText(/Your report was sent/);
    expect(posted).toEqual([{ path: '/driver/shipping-jobs/leg1/report-issue', body: { reason: 'Recipient not available, phone off' } }]);
  });

  it('are offered on a report, not when passing on a job', async () => {
    job = leg({ status: 'ASSIGNED' });
    await open();
    fireEvent.click(screen.getByText('Pass on this job'));
    expect(screen.queryByText('Recipient not available')).toBeNull();
  });
});
