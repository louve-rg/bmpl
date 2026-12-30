import { beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

// jsdom + react-native-web, NOT a device. A driver's own marketplace delivery: read it, accept it, pass on it.
let job: Record<string, unknown> = {};
let acceptedJob: Record<string, unknown> | null = null;
let writeFailure: Error | null = null;
/** After a POST ending in the key, the next GET returns the value. */
let afterPost: Record<string, Record<string, unknown>> = {};
const posted: Array<{ path: string; body: unknown }> = [];
const replaced: string[] = [];
const uploads: string[] = [];
let uploadFailure: Error | null = null;
let picked: { uri: string; name: string; mime: string | null; size: number | null } | null = null;

vi.mock('expo-document-picker', () => ({}));
vi.mock('expo-image-picker', () => ({}));
vi.mock('expo-router', () => ({
  Redirect: () => null,
  useRouter: () => ({ replace: (p: string) => replaced.push(p) }),
  useLocalSearchParams: () => ({ id: 'd1' }),
}));
vi.mock('../lib/files', () => ({
  choosePhoto: async () => picked,
  uploadFile: async (_api: unknown, path: string) => {
    if (uploadFailure) throw uploadFailure;
    uploads.push(path);
    return `pod-key-${uploads.length}`;
  },
}));
vi.mock('../lib/auth-context', () => ({ useAuth: () => ({ me: { id: 'u1', roles: [] } }) }));
vi.mock('../lib/api', () => ({
  mobileApi: {
    get: async () => job,
    post: async (path: string, body: unknown) => {
      if (writeFailure) throw writeFailure;
      posted.push({ path, body });
      if (acceptedJob && path.endsWith('/accept')) job = acceptedJob;
      for (const [suffix, next] of Object.entries(afterPost)) if (path.endsWith(suffix)) job = next;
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
  afterPost = {};
  uploads.length = 0;
  uploadFailure = null;
  picked = { uri: 'file:///p.jpg', name: 'p.jpg', mime: 'image/jpeg', size: 1000 };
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

  it('accepting posts to the accept route, then shows the unlocked address, Navigate and Call, and offers the pickup step', async () => {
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
    expect(screen.queryByText(/done on the website for now/)).toBeNull();
    screen.getByText('Confirm pickup');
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
    expect(screen.queryByText('Confirm pickup')).toBeNull();
  });
});

describe('the steps after accepting, on the phone', () => {
  const at = (status: string, statusLabel: string) => ({ ...accepted(), status, statusLabel });

  it('confirming pickup needs the code, sends it to confirm-pickup, then offers Start delivery', async () => {
    job = at('DRIVER_ACCEPTED', 'Accepted');
    afterPost = { '/confirm-pickup': at('PICKUP_CONFIRMED', 'Picked up') };
    await open();
    fireEvent.click(screen.getByText('Confirm pickup'));
    screen.getByText('Enter the pickup code.');
    expect(posted).toEqual([]);
    fireEvent.change(screen.getByPlaceholderText('Pickup code'), { target: { value: ' 4821 ' } });
    fireEvent.click(screen.getByText('Confirm pickup'));
    await screen.findByText('Start delivery (on the way)');
    expect(posted).toEqual([{ path: '/driver/jobs/d1/confirm-pickup', body: { pin: '4821' } }]);
    expect(screen.queryByPlaceholderText('Pickup code')).toBeNull();
  });

  it('the server’s refusal of a wrong code is shown in its words and the field keeps what was typed', async () => {
    job = at('DRIVER_ACCEPTED', 'Accepted');
    writeFailure = new ApiError('server', 'That code is not right. 2 attempts left.', 400);
    await open();
    fireEvent.change(screen.getByPlaceholderText('Pickup code'), { target: { value: '0000' } });
    fireEvent.click(screen.getByText('Confirm pickup'));
    await screen.findByText('That code is not right. 2 attempts left.');
    expect((screen.getByPlaceholderText('Pickup code') as HTMLInputElement).value).toBe('0000');
  });

  it('start delivery then mark arriving post with no code, and each is offered only in its own status', async () => {
    job = at('PICKUP_CONFIRMED', 'Picked up');
    afterPost = { '/in-transit': at('IN_TRANSIT', 'On the way'), '/arriving': at('ARRIVING', 'Arriving') };
    await open();
    expect(screen.queryByText('Mark arriving')).toBeNull();
    fireEvent.click(screen.getByText('Start delivery (on the way)'));
    await screen.findByText('Mark arriving');
    expect(screen.queryByText('Start delivery (on the way)')).toBeNull();
    fireEvent.click(screen.getByText('Mark arriving'));
    await waitFor(() => expect(posted.map((p) => p.path)).toEqual(['/driver/jobs/d1/in-transit', '/driver/jobs/d1/arriving']));
    expect(posted.every((p) => p.body === undefined)).toBe(true);
    await waitFor(() => expect(screen.queryByText('Mark arriving')).toBeNull());
    await screen.findByText('Complete delivery');
    screen.getByText('Report a problem');
    expect(screen.queryByText(/done on the website for now/)).toBeNull();
  });

  it('a step that gets no answer is unknown: it is withheld until the status is checked', async () => {
    job = at('PICKUP_CONFIRMED', 'Picked up');
    writeFailure = new ApiError('network', 'Network request failed');
    await open();
    fireEvent.click(screen.getByText('Start delivery (on the way)'));
    await screen.findByText(/can’t tell whether “Start delivery \(on the way\)” went through/);
    expect(screen.queryByText('Start delivery (on the way)')).toBeNull();
    screen.getByText('Check status');
  });

  it('offers no step before accepting, and none once the delivery is finished', async () => {
    await open();
    for (const t of ['Confirm pickup', 'Start delivery (on the way)', 'Mark arriving']) expect(screen.queryByText(t)).toBeNull();
    cleanup();
    job = at('EXCEPTION', 'Problem reported');
    await open();
    for (const t of ['Confirm pickup', 'Start delivery (on the way)', 'Mark arriving']) expect(screen.queryByText(t)).toBeNull();
  });

  it('keeps Navigate and Call as plain display links through the steps (no dispatch, custody or calling behaviour of its own)', async () => {
    job = at('IN_TRANSIT', 'On the way');
    await open();
    screen.getByText('Navigate');
    screen.getByText('Call');
  });
});

describe('completing the delivery at the door', () => {
  const arriving = () => ({ ...accepted(), status: 'ARRIVING', statusLabel: 'Arriving' });
  const fill = (pin: string, name: string) => {
    fireEvent.change(screen.getByPlaceholderText('Delivery code'), { target: { value: pin } });
    fireEvent.change(screen.getByPlaceholderText('Who received the delivery?'), { target: { value: name } });
  };

  it('needs the code and the recipient before anything is sent', async () => {
    job = arriving();
    await open();
    fireEvent.click(screen.getByText('Complete delivery'));
    screen.getByText('Enter the delivery code the recipient gives you.');
    fill('4821', '');
    fireEvent.click(screen.getByText('Complete delivery'));
    screen.getByText('Enter who received the delivery.');
    expect(posted).toEqual([]);
  });

  it('sends code, recipient and notes to confirm-delivery, trimmed, with no photo field when none were added', async () => {
    job = arriving();
    afterPost = { '/confirm-delivery': { ...arriving(), status: 'DELIVERED', statusLabel: 'Delivered' } };
    await open();
    fill(' 4821 ', ' Pat Lee ');
    fireEvent.change(screen.getByPlaceholderText('Notes (optional)'), { target: { value: '  left with neighbour  ' } });
    fireEvent.click(screen.getByText('Complete delivery'));
    await screen.findByText('Delivered');
    expect(posted).toEqual([{ path: '/driver/jobs/d1/confirm-delivery', body: { pin: '4821', recipientName: 'Pat Lee', notes: 'left with neighbour', podPhotoKeys: undefined } }]);
    expect(screen.queryByText('Complete delivery')).toBeNull();
  });

  it('uploads each proof photo to the pod route and sends the keys with the completion', async () => {
    job = arriving();
    await open();
    fireEvent.click(screen.getByText('Add a proof photo (optional)'));
    await screen.findByText('1 proof photo added');
    fireEvent.click(screen.getByText('Add a proof photo (optional)'));
    await screen.findByText('2 proof photos added');
    expect(uploads).toEqual(['/driver/jobs/d1/pod/upload', '/driver/jobs/d1/pod/upload']);
    fill('4821', 'Pat Lee');
    fireEvent.click(screen.getByText('Complete delivery'));
    await waitFor(() => expect(posted).toHaveLength(1));
    expect(posted[0]?.body).toMatchObject({ podPhotoKeys: ['pod-key-1', 'pod-key-2'] });
  });

  it('stops offering photos at the limit of six', async () => {
    job = arriving();
    await open();
    for (let i = 1; i <= 6; i++) {
      fireEvent.click(screen.getByText('Add a proof photo (optional)'));
      await screen.findByText(i === 1 ? '1 proof photo added' : `${i} proof photos added`);
    }
    expect(screen.queryByText('Add a proof photo (optional)')).toBeNull();
  });

  it('backing out of the photo picker adds nothing', async () => {
    job = arriving();
    picked = null;
    await open();
    fireEvent.click(screen.getByText('Add a proof photo (optional)'));
    await waitFor(() => screen.getByText('Add a proof photo (optional)'));
    expect(uploads).toEqual([]);
    expect(screen.queryByText(/proof photo added/)).toBeNull();
  });

  it('a photo the server refuses is shown in its words and the form is kept', async () => {
    job = arriving();
    uploadFailure = new Error('That photo is too large.');
    await open();
    fill('4821', 'Pat Lee');
    fireEvent.click(screen.getByText('Add a proof photo (optional)'));
    await screen.findByText('That photo is too large.');
    expect((screen.getByPlaceholderText('Delivery code') as HTMLInputElement).value).toBe('4821');
  });

  it('the server’s refusal of a wrong code is shown in its words and nothing typed is lost', async () => {
    job = arriving();
    writeFailure = new ApiError('server', 'That code is not right. 1 attempt left.', 400);
    await open();
    fill('0000', 'Pat Lee');
    fireEvent.click(screen.getByText('Complete delivery'));
    await screen.findByText('That code is not right. 1 attempt left.');
    expect((screen.getByPlaceholderText('Delivery code') as HTMLInputElement).value).toBe('0000');
    expect((screen.getByPlaceholderText('Who received the delivery?') as HTMLInputElement).value).toBe('Pat Lee');
  });

  it('a completion that gets no answer is unknown: withheld until checked, and uploaded photos are kept', async () => {
    job = arriving();
    await open();
    fireEvent.click(screen.getByText('Add a proof photo (optional)'));
    await screen.findByText('1 proof photo added');
    fill('4821', 'Pat Lee');
    writeFailure = new ApiError('network', 'Network request failed');
    fireEvent.click(screen.getByText('Complete delivery'));
    await screen.findByText(/can’t tell whether “Complete delivery” went through/);
    expect(screen.queryByText('Complete delivery')).toBeNull();
    writeFailure = null;
    fireEvent.click(screen.getByText('Check status'));
    await screen.findByText('1 proof photo added');
    expect(uploads).toHaveLength(1);
    screen.getByText('Complete delivery');
  });

  it('is offered only at the door: not while on the way, not once delivered', async () => {
    job = { ...accepted(), status: 'IN_TRANSIT', statusLabel: 'On the way' };
    await open();
    expect(screen.queryByText('Complete delivery')).toBeNull();
    cleanup();
    job = { ...accepted(), status: 'DELIVERED', statusLabel: 'Delivered' };
    await open();
    expect(screen.queryByText('Complete delivery')).toBeNull();
  });
});

describe('reporting a problem mid-delivery', () => {
  const holding = (status = 'IN_TRANSIT') => ({ ...accepted(), status, statusLabel: 'On the way' });

  it('quick reasons for a failed attempt fill the description, which stays editable', async () => {
    job = holding();
    afterPost = { '/report-exception': { ...holding('EXCEPTION'), statusLabel: 'Problem reported' } };
    await open();
    fireEvent.click(screen.getByText('Report a problem'));
    fireEvent.click(screen.getByText('Recipient refused the parcel'));
    const box = screen.getByPlaceholderText('Describe the problem') as HTMLTextAreaElement;
    expect(box.value).toBe('Recipient refused the parcel');
    fireEvent.click(screen.getByText('Send report'));
    await screen.findByText('Problem reported');
    expect(posted).toEqual([{ path: '/driver/jobs/d1/report-exception', body: { reason: 'Recipient refused the parcel' } }]);
  });

  it('needs a description, sends it to report-exception, and leaves the delivery with no further step', async () => {
    job = holding();
    afterPost = { '/report-exception': { ...holding('EXCEPTION'), statusLabel: 'Problem reported' } };
    await open();
    fireEvent.click(screen.getByText('Report a problem'));
    fireEvent.click(screen.getByText('Send report'));
    screen.getByText('Say what went wrong.');
    expect(posted).toEqual([]);
    fireEvent.change(screen.getByPlaceholderText('Describe the problem'), { target: { value: '  Customer not home  ' } });
    fireEvent.click(screen.getByText('Send report'));
    await screen.findByText('Problem reported');
    expect(posted).toEqual([{ path: '/driver/jobs/d1/report-exception', body: { reason: 'Customer not home' } }]);
    expect(screen.queryByText('Report a problem')).toBeNull();
    expect(screen.queryByText('Mark arriving')).toBeNull();
  });

  it('is offered in each status where the driver holds the goods, and only there', async () => {
    for (const st of ['PICKUP_CONFIRMED', 'IN_TRANSIT', 'ARRIVING']) {
      cleanup();
      job = holding(st);
      await open();
      screen.getByText('Report a problem');
    }
    for (const st of ['ASSIGNED', 'DRIVER_ACCEPTED', 'DELIVERED', 'EXCEPTION']) {
      cleanup();
      job = { ...accepted(), status: st, statusLabel: 'x' };
      await open();
      expect(screen.queryByText('Report a problem')).toBeNull();
    }
  });

  it('the server’s refusal is shown in its words and what was typed is kept', async () => {
    job = holding();
    writeFailure = new ApiError('server', 'This job can no longer be reported.', 409);
    await open();
    fireEvent.click(screen.getByText('Report a problem'));
    fireEvent.change(screen.getByPlaceholderText('Describe the problem'), { target: { value: 'Gate locked' } });
    fireEvent.click(screen.getByText('Send report'));
    await screen.findByText('This job can no longer be reported.');
    expect((screen.getByPlaceholderText('Describe the problem') as HTMLTextAreaElement).value).toBe('Gate locked');
  });

  it('a report that gets no answer is unknown: withheld until checked, then offered again if nothing changed', async () => {
    job = holding();
    writeFailure = new ApiError('network', 'Network request failed');
    await open();
    fireEvent.click(screen.getByText('Report a problem'));
    fireEvent.change(screen.getByPlaceholderText('Describe the problem'), { target: { value: 'Gate locked' } });
    fireEvent.click(screen.getByText('Send report'));
    await screen.findByText(/can’t tell whether “Report a problem” went through/);
    expect(screen.queryByText('Send report')).toBeNull();
    writeFailure = null;
    fireEvent.click(screen.getByText('Check status'));
    await screen.findByText('Send report');
    expect((screen.getByPlaceholderText('Describe the problem') as HTMLTextAreaElement).value).toBe('Gate locked');
  });

  it('cancelling closes the form and sends nothing', async () => {
    job = holding();
    await open();
    fireEvent.click(screen.getByText('Report a problem'));
    fireEvent.click(screen.getByText('Cancel'));
    screen.getByText('Report a problem');
    expect(posted).toEqual([]);
  });
});
