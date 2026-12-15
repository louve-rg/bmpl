import { beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

const calls: string[] = [];
let eligibility: unknown;
let profile: unknown;
vi.mock('../lib/api', () => ({
  mobileApi: {
    get: async (p: string) => {
      calls.push(p);
      const r = p === '/driver/eligibility' ? eligibility : profile;
      if (r instanceof Error) throw r;
      return r;
    },
    patch: async () => ({ availability: 'ONLINE' }),
  },
}));

vi.mock('expo-router', () => ({ useRouter: () => ({ push: () => {} }) }));

import { DriverEligibility, ELIGIBLE_COPY, OFFLINE_COPY } from './driver-eligibility';
import { DriverAvailability } from './driver-availability';

const d = (code: string, message: string) => ({ code, message });
const view = (details: Array<{ code: string; message: string }>) => ({
  eligible: details.length === 0,
  reasons: details.map((x) => x.message),
  reasonDetails: details,
});

beforeEach(() => {
  cleanup();
  calls.length = 0;
  profile = { availability: 'OFFLINE' };
});

describe('driver eligibility', () => {
  it('says so plainly when the driver is eligible, and lists no problems', async () => {
    eligibility = view([]);
    render(<DriverEligibility />);
    expect(await screen.findByText(ELIGIBLE_COPY)).toBeTruthy();
    expect(screen.queryByText('Why you may not be offered work')).toBeNull();
  });
  it('treats OFFLINE alone as a calm note, not a problem', async () => {
    eligibility = view([d('OFFLINE', 'driver is not online')]);
    render(<DriverEligibility />);
    expect(await screen.findByText(OFFLINE_COPY)).toBeTruthy();
    expect(screen.queryByText('Why you may not be offered work')).toBeNull();
    expect(screen.queryByText(ELIGIBLE_COPY)).toBeNull();
  });
  it('shows EVERY reason that applies, in the server words, with OFFLINE kept as the note', async () => {
    eligibility = view([
      d('OFFLINE', 'driver is not online'),
      d('NO_SERVICE_AREAS', 'no active service areas configured — add at least one district you can deliver in'),
      d('LICENCE_EXPIRED', "driver's licence expired"),
    ]);
    render(<DriverEligibility />);
    expect(await screen.findByText(OFFLINE_COPY)).toBeTruthy();
    expect(screen.getByText('• no active service areas configured — add at least one district you can deliver in')).toBeTruthy();
    expect(screen.getByText("• driver's licence expired")).toBeTruthy();
    expect(screen.queryByText('• driver is not online')).toBeNull();
  });
  it('no driver profile: reasonDetails is empty but the sentence from reasons is still shown', async () => {
    eligibility = { eligible: false, reasons: ['start your driver application first'], reasonDetails: [] };
    render(<DriverEligibility />);
    expect(await screen.findByText('• start your driver application first')).toBeTruthy();
    expect(screen.queryByText(ELIGIBLE_COPY)).toBeNull();
  });
  it('shows nothing if the answer cannot be read', async () => {
    eligibility = new Error('boom');
    const { container } = render(<DriverEligibility />);
    await waitFor(() => expect(calls).toContain('/driver/eligibility'));
    expect(container.textContent).toBe('');
  });
  it('re-reads after the driver changes availability', async () => {
    eligibility = view([d('OFFLINE', 'driver is not online')]);
    const { rerender } = render(<DriverEligibility refreshKey={0} />);
    await screen.findByText(OFFLINE_COPY);
    eligibility = view([]);
    rerender(<DriverEligibility refreshKey={1} />);
    expect(await screen.findByText(ELIGIBLE_COPY)).toBeTruthy();
  });
  it('going online through the availability control triggers the re-read', async () => {
    const onChanged = vi.fn();
    render(<DriverAvailability onChanged={onChanged} />);
    fireEvent.click(await screen.findByText('Go online'));
    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
  });
});
