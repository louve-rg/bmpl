import { beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

// jsdom + react-native-web, NOT a device. Can a driver reach and use "Report an issue" at each leg status?
// The API allows it from DRIVER_ACCEPTED, PICKUP_CONFIRMED, IN_TRANSIT and ARRIVING (shipment-driver.service.ts REPORTABLE_COURIER_STATUSES).
let job: Record<string, unknown> = {};
const posted: Array<{ path: string; body: unknown }> = [];

vi.mock('expo-document-picker', () => ({}));
vi.mock('expo-image-picker', () => ({}));
vi.mock('expo-router', () => ({ Redirect: () => null, useRouter: () => ({ replace: () => {} }), useLocalSearchParams: () => ({ id: 'leg1' }) }));
vi.mock('../lib/auth-context', () => ({ useAuth: () => ({ me: { id: 'u1', roles: [] } }) }));
vi.mock('../lib/api', () => ({
  mobileApi: {
    get: async () => job,
    post: async (path: string, body: unknown) => {
      posted.push({ path, body });
      return {};
    },
  },
}));

import Leg from '../app/jobs/[id]';

const door = { kind: 'ADDRESS', name: 'Pat', phone: null, address: '1 Street', area: 'Town', instructions: null, navigationUrl: null };
const leg = (over: Record<string, unknown> = {}) => ({
  id: 'leg1', jobKind: 'FIRST_MILE', reference: 'REF-1', status: 'DRIVER_ACCEPTED', statusLabel: 'Accepted', nextActionLabel: null, modeLabel: 'Road',
  addressUnlocked: true, contactUnlocked: true, pickup: door, dropoff: door, parcel: { description: 'Box', pieces: 1, weightGrams: null },
  feeMinor: 100, handoffCodeHeldBy: 'the sender', pinAttemptsRemaining: 5, requiresPickupPin: true, legStatus: 'IN_PROGRESS', ...over,
});
const open = async () => {
  render(<Leg />);
  await screen.findByText(/REF-1/);
};

beforeEach(() => {
  cleanup();
  job = leg();
  posted.length = 0;
});

describe('Report an issue by leg status', () => {
  it('a driver who has accepted but not yet collected can report a failed collection', async () => {
    await open();
    fireEvent.click(screen.getByText('Report an issue'));
    fireEvent.change(screen.getByPlaceholderText('Reason'), { target: { value: 'Nobody at the pickup' } });
    fireEvent.click(screen.getByText('Send report'));
    await waitFor(() => expect(posted.length).toBe(1));
    const sent = posted[0];
    expect(sent?.path).toMatch(/leg1/);
    expect(JSON.stringify(sent?.body)).toContain('Nobody at the pickup');
    expect(await screen.findByText(/Your report was sent/)).toBeTruthy();
  });

  it.each(['PICKUP_CONFIRMED', 'IN_TRANSIT', 'ARRIVING'])('%s still offers the report control', async (status) => {
    job = leg({ status });
    await open();
    expect(screen.getByText('Report an issue')).toBeTruthy();
  });

  it.each(['ASSIGNED', 'DELIVERED', 'CANCELLED'])('%s does not offer it', async (status) => {
    job = leg({ status });
    await open();
    expect(screen.queryByText('Report an issue')).toBeNull();
  });

  it('a leg already in EXCEPTION does not offer it, even at an accepted status', async () => {
    job = leg({ legStatus: 'EXCEPTION' });
    await open();
    expect(screen.queryByText('Report an issue')).toBeNull();
  });
});
