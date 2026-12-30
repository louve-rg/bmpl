import { beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

// jsdom + react-native-web, NOT a device. The handover code on a shipment leg: tries left, the lock, and quick reasons for a failed attempt.
let job: Record<string, unknown> = {};
let postFailure: Error | null = null;
/** What the next read returns once a POST has failed (the server counted the try). */
let afterFailure: Record<string, unknown> | null = null;
const posted: Array<{ path: string; body: unknown }> = [];
/** Server replies to wrong codes, in order: the refusal sentence and the job as the next read returns it. */
let script: Array<{ message: string; next: Record<string, unknown> }> = [];

vi.mock('expo-document-picker', () => ({}));
vi.mock('expo-image-picker', () => ({}));
vi.mock('expo-router', () => ({ Redirect: () => null, useRouter: () => ({ replace: () => {} }), useLocalSearchParams: () => ({ id: 'leg1' }) }));
vi.mock('../lib/auth-context', () => ({ useAuth: () => ({ me: { id: 'u1', roles: [] } }) }));
vi.mock('../lib/api', () => ({
  mobileApi: {
    get: async (path: string) => (path.endsWith('/code') ? { code: '123456' } : job),
    post: async (path: string, body: unknown) => {
      posted.push({ path, body });
      const step = script.shift();
      if (step) {
        job = step.next;
        throw new ApiError('server', step.message, 400);
      }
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
  script = [];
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

  it('the real sequence: five wrong codes, the API moves the leg to EXCEPTION, then the lock is said plainly', async () => {
    await open();
    const exception = (n: number) => leg({ pinAttemptsRemaining: n, legStatus: n === 0 ? 'EXCEPTION' : 'IN_PROGRESS' });
    script = [4, 3, 2, 1, 0].map((n) => ({
      message: n > 0 ? `That code is not right. ${n} ${n === 1 ? 'try' : 'tries'} left.` : 'That code is not right, and that was the last try.',
      next: exception(n),
    }));
    fireEvent.change(screen.getByPlaceholderText('Who took it'), { target: { value: 'Pat' } });
    for (let i = 0; i < 5; i += 1) {
      fireEvent.change(screen.getByPlaceholderText('Code'), { target: { value: '000000' } });
      fireEvent.click(screen.getByText('Complete handover'));
      await waitFor(() => expect(posted.length).toBe(i + 1));
      if (i < 4) await screen.findByText(`${4 - i} ${4 - i === 1 ? 'try' : 'tries'} left before this handover locks.`);
    }
    expect(await screen.findByText(/This handover is locked after too many wrong codes/)).toBeTruthy();
    // The leg is in EXCEPTION now: the one banner is the lock, not the generic open-issue one, and nothing can be typed.
    expect(screen.queryByText(/An issue is open on this job/)).toBeNull();
    expect(screen.queryByText('Complete handover')).toBeNull();
    expect(screen.queryByPlaceholderText('Code')).toBeNull();
  });

  it('an EXCEPTION leg with tries still left is the generic open issue, not a lock', async () => {
    job = leg({ legStatus: 'EXCEPTION', pinAttemptsRemaining: 5 });
    await open();
    expect(screen.getByText(/An issue is open on this job/)).toBeTruthy();
    expect(screen.queryByText(/locked after too many wrong codes/)).toBeNull();
  });

  it('a collection (pickup) lock cannot be told apart: the generic banner only, whatever the handover counter says', async () => {
    job = leg({ jobKind: 'FIRST_MILE', status: 'DRIVER_ACCEPTED', legStatus: 'EXCEPTION', requiresPickupPin: true, pinAttemptsRemaining: 0 });
    await open();
    expect(screen.getByText(/An issue is open on this job/)).toBeTruthy();
    expect(screen.queryByText(/locked after too many wrong codes/)).toBeNull();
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
