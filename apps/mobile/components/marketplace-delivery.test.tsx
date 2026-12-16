import { beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

// jsdom + react-native-web, NOT a device. A driver's own marketplace delivery: read it, accept it, pass on it.
let job: Record<string, unknown> = {};
let acceptedJob: Record<string, unknown> | null = null;
let writeFailure: Error | null = null;
const posted: Array<{ path: string; body: unknown }> = [];
const replaced: string[] = [];

vi.mock('expo-document-picker', () => ({}));
vi.mock('expo-image-picker', () => ({}));
vi.mock('expo-router', () => ({
  Redirect: () => null,
  useRouter: () => ({ replace: (p: string) => replaced.push(p) }),
  useLocalSearchParams: () => ({ id: 'd1' }),
}));
vi.mock('../lib/auth-context', () => ({ useAuth: () => ({ me: { id: 'u1', roles: [] } }) }));
vi.mock('../lib/api', () => ({
  mobileApi: {
    get: async () => job,
    post: async (path: string, body: unknown) => {
      if (writeFailure) throw writeFailure;
      posted.push({ path, body });
      if (acceptedJob && path.endsWith('/accept')) job = acceptedJob;
      return {};
    },
  },
}));

import Delivery from '../app/deliveries/[id]';
import { ApiError } from '../lib/http';

const offered = (over: Record<string, unknown> = {}) => ({
  id: 'd1', status: 'ASSIGNED', statusLabel: 'Offered to you', orderNumber: 'BML-1001', vendor: { businessName: 'Corner Store' }, feeMinor: 1250, currency: 'BZD',
  deliveryAddress: { fullName: null, phone: null, addressLine1: null, addressLine2: null, city: 'Belize City', district: 'BELIZE' }, addressUnlocked: false,
  navigationUrl: null, deliveryInstructions: null,
  pickupLocation: { label: 'Main shop', addressLine1: '1 Front St', addressLine2: null, city: 'Belize City', district: 'BELIZE', navigationUrl: null, pickupInstructions: null },
  items: [{ productTitle: 'Rice', variantTitle: '5 lb', quantity: 2 }], ...over,
});
const accepted = () => offered({
  status: 'DRIVER_ACCEPTED', statusLabel: 'Accepted', addressUnlocked: true, navigationUrl: 'https://maps.example/x', deliveryInstructions: 'Blue gate',
  deliveryAddress: { fullName: 'Pat Lee', phone: '5015550000', addressLine1: '9 Back Rd', addressLine2: null, city: 'Belize City', district: 'BELIZE' },
});
const open = async () => {
  render(<Delivery />);
  await screen.findByText('Order BML-1001');
};

beforeEach(() => {
  cleanup();
  job = offered();
  acceptedJob = null;
  writeFailure = null;
  posted.length = 0;
  replaced.length = 0;
});

describe('a marketplace delivery offered to the driver', () => {
  it('shows what the API gave before accepting: the fee in its own currency, the area only, and no contact details', async () => {
    await open();
    screen.getByText('BZ$12.50');
    screen.getByText('Offered to you');
    screen.getByText('From Corner Store');
    screen.getByText('2 × Rice (5 lb)');
    screen.getByText('Belize City, BELIZE');
    screen.getByText('The street address, name and phone number appear once you accept.');
    expect(screen.queryByText('Call')).toBeNull();
    expect(screen.queryByText('Navigate')).toBeNull();
    screen.getByText('Accept job');
    screen.getByText('Pass on this job');
  });

  it('shows the area only before accepting even if the payload carried more: the precise location is gated on the unlock flag', async () => {
    job = offered({
      addressUnlocked: false, navigationUrl: 'https://maps.example/precise', deliveryInstructions: 'Blue gate',
      deliveryAddress: { fullName: 'Pat Lee', phone: '5015550000', addressLine1: '9 Back Rd', addressLine2: null, city: 'Belize City', district: 'BELIZE' },
      pickupLocation: { label: 'Main shop', addressLine1: '1 Front St', city: 'Belize City', district: 'BELIZE', navigationUrl: null, pickupInstructions: 'Ask for Sam' },
    });
    await open();
    screen.getByText('Belize City, BELIZE');
    for (const hidden of ['Pat Lee', '9 Back Rd, Belize City, BELIZE', 'Blue gate', 'Ask for Sam', 'Navigate', 'Call']) expect(screen.queryByText(hidden)).toBeNull();
    screen.getByText('The street address, name and phone number appear once you accept.');
  });

  it('a payload with no unlock flag is treated as not unlocked', async () => {
    job = offered({ addressUnlocked: undefined, deliveryAddress: { fullName: 'Pat Lee', phone: '5015550000', addressLine1: '9 Back Rd', city: 'Belize City', district: 'BELIZE' } });
    await open();
    expect(screen.queryByText('Pat Lee')).toBeNull();
    expect(screen.queryByText('Call')).toBeNull();
  });

  it('accepting posts to the accept route, then shows the unlocked address, Navigate and Call, and says later steps are on the website', async () => {
    acceptedJob = accepted();
    await open();
    fireEvent.click(screen.getByText('Accept job'));
    await screen.findByText('Pat Lee');
    expect(posted).toEqual([{ path: '/driver/jobs/d1/accept', body: {} }]);
    screen.getByText('9 Back Rd, Belize City, BELIZE');
    screen.getByText('Blue gate');
    screen.getByText('Navigate');
    screen.getByText('Call');
    expect(screen.queryByText('Accept job')).toBeNull();
    expect(screen.queryByText('Pass on this job')).toBeNull();
    screen.getByText(/done on the website for now/);
  });

  it('passing on a job needs a reason, sends it, and returns to the list', async () => {
    await open();
    fireEvent.click(screen.getByText('Pass on this job'));
    const box = screen.getByPlaceholderText('Reason');
    fireEvent.change(box, { target: { value: 'no' } });
    fireEvent.click(screen.getByText('Pass on job'));
    await screen.findByText(/at least 3 characters/);
    expect(posted).toEqual([]);
    fireEvent.change(box, { target: { value: 'Too far away' } });
    fireEvent.click(screen.getByText('Pass on job'));
    await waitFor(() => expect(replaced).toEqual(['/jobs']));
    expect(posted).toEqual([{ path: '/driver/jobs/d1/decline', body: { reason: 'Too far away' } }]);
  });

  it('a refusal from the server is shown in its own words and the job stays offered', async () => {
    writeFailure = new ApiError('server', 'This offer has expired.', 409);
    await open();
    fireEvent.click(screen.getByText('Accept job'));
    await screen.findByText('This offer has expired.');
    screen.getByText('Accept job');
  });

  it('a write that gets no answer is "unknown", not failed: Accept is withheld until the status is checked', async () => {
    writeFailure = new ApiError('network', 'Network request failed');
    await open();
    fireEvent.click(screen.getByText('Accept job'));
    await screen.findByText(/can’t tell whether “Accept job” went through/);
    expect(screen.queryByText('Accept job')).toBeNull();
    screen.getByText('Check status');
  });

  it('offers no action for a delivery that is already done', async () => {
    job = offered({ status: 'DELIVERED', statusLabel: 'Delivered', addressUnlocked: true });
    await open();
    expect(screen.queryByText('Accept job')).toBeNull();
    expect(screen.queryByText('Pass on this job')).toBeNull();
    expect(screen.queryByText(/done on the website/)).toBeNull();
  });
});
