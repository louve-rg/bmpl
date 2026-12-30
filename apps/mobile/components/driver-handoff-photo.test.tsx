import { beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

// jsdom + react-native-web, NOT a device. Proof-of-delivery photo(s) on a shipment leg's handover.
let job: Record<string, unknown> = {};
const posted: Array<{ path: string; body: unknown }> = [];
const uploads: string[] = [];
let uploadFailure: Error | null = null;
let postFailure: Error | null = null;
let n = 0;

vi.mock('expo-document-picker', () => ({}));
vi.mock('expo-image-picker', () => ({
  MediaTypeOptions: { Images: 'Images' },
  launchImageLibraryAsync: async () => ({ canceled: false, assets: [{ uri: 'file:///p.jpg', fileName: 'p.jpg', mimeType: 'image/jpeg', fileSize: 1000 }] }),
}));
vi.mock('expo-router', () => ({ Redirect: () => null, useRouter: () => ({ replace: () => {} }), useLocalSearchParams: () => ({ id: 'leg1' }) }));
vi.mock('../lib/auth-context', () => ({ useAuth: () => ({ me: { id: 'u1', roles: [] } }) }));
vi.mock('../lib/api', () => ({
  mobileApi: {
    get: async () => job,
    post: async (path: string, body: unknown) => {
      posted.push({ path, body });
      if (postFailure) throw postFailure;
      return {};
    },
    upload: async (path: string) => {
      uploads.push(path);
      if (uploadFailure) throw uploadFailure;
      n += 1;
      return { key: `shipments/handoff-proof/u1/k${n}.jpg` };
    },
  },
}));

import Leg from '../app/jobs/[id]';
import { ApiError } from '../lib/http';
import { actionBody, legAction, type LegJob } from '../lib/driver-legs';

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
const complete = async () => {
  fireEvent.change(screen.getByPlaceholderText('Code'), { target: { value: '123456' } });
  fireEvent.change(screen.getByPlaceholderText('Who took it'), { target: { value: 'Pat' } });
  fireEvent.click(screen.getByText('Complete handover'));
  await waitFor(() => expect(posted.length).toBeGreaterThan(0));
};

beforeEach(() => {
  cleanup();
  vi.stubGlobal('fetch', async () => ({ blob: async () => new Blob(['x']) }));
  job = leg();
  posted.length = 0;
  uploads.length = 0;
  uploadFailure = null;
  postFailure = null;
  n = 0;
});

describe('proof-of-delivery photo on the handover', () => {
  it('uploads to the handoff route and sends the key on the handover call itself', async () => {
    await open();
    fireEvent.click(screen.getByText('Add delivery photo'));
    await screen.findByText(/1 photo ready/);
    expect(uploads).toEqual(['/driver/shipping-jobs/leg1/handoff-photo/upload?filename=p.jpg']);
    expect(posted).toEqual([]);
    await complete();
    expect(posted).toEqual([
      { path: '/driver/shipping-jobs/leg1/handoff', body: { pin: '123456', receivedByName: 'Pat', podPhotoKeys: ['shipments/handoff-proof/u1/k1.jpg'] } },
    ]);
  });

  it('without a photo the handover call is exactly what it was: no podPhotoKeys', async () => {
    await open();
    await complete();
    expect(posted).toEqual([{ path: '/driver/shipping-jobs/leg1/handoff', body: { pin: '123456', receivedByName: 'Pat' } }]);
  });

  it('a wrong code keeps the photo that was already uploaded, so the retry does not upload again', async () => {
    await open();
    fireEvent.click(screen.getByText('Add delivery photo'));
    await screen.findByText(/1 photo ready/);
    postFailure = new ApiError('server', 'That code is not right. 4 tries left.', 400);
    await complete();
    await screen.findByText('That code is not right. 4 tries left.');
    expect(screen.getByText(/1 photo ready/)).toBeTruthy();
    postFailure = null;
    fireEvent.click(screen.getByText('Complete handover'));
    await waitFor(() => expect(posted.length).toBe(2));
    expect(uploads.length).toBe(1);
    expect((posted[1]?.body as { podPhotoKeys?: string[] }).podPhotoKeys).toEqual(['shipments/handoff-proof/u1/k1.jpg']);
  });

  it('a refused upload is shown in the server’s words and nothing is claimed ready or sent', async () => {
    uploadFailure = new ApiError('server', 'That image type is not allowed.', 400);
    await open();
    fireEvent.click(screen.getByText('Add delivery photo'));
    await screen.findByText('That image type is not allowed.');
    expect(screen.queryByText(/photo ready/)).toBeNull();
    await complete();
    expect(posted[0]?.body).toEqual({ pin: '123456', receivedByName: 'Pat' });
  });

  it('stops offering the button at six', async () => {
    await open();
    for (let i = 1; i <= 6; i += 1) {
      fireEvent.click(screen.getByText('Add delivery photo'));
      await screen.findByText(new RegExp(`${i} photos? ready`));
    }
    expect(screen.queryByText('Add delivery photo')).toBeNull();
  });

  it('is not offered when collecting, and a collection call carries no photo keys', async () => {
    job = leg({ jobKind: 'FIRST_MILE', status: 'DRIVER_ACCEPTED', requiresPickupPin: true, handoffCodeHeldBy: 'the sender' });
    await open();
    expect(screen.queryByText('Add delivery photo')).toBeNull();
    fireEvent.change(screen.getByPlaceholderText('Code'), { target: { value: '123456' } });
    fireEvent.click(screen.getByText('Confirm pickup'));
    await waitFor(() => expect(posted.length).toBe(1));
    expect(posted[0]?.body).toEqual({ pin: '123456' });
  });
});

describe('actionBody', () => {
  it('puts photo keys on a handover only, never on a collection, even if some are held', () => {
    const handover = legAction(leg() as unknown as LegJob);
    const collection = legAction(leg({ jobKind: 'FIRST_MILE', status: 'DRIVER_ACCEPTED', requiresPickupPin: true }) as unknown as LegJob);
    expect(handover?.path).toBe('handoff');
    expect(collection?.path).toBe('pickup');
    expect(actionBody(handover!, '1', 'Pat', ['k'])).toEqual({ pin: '1', receivedByName: 'Pat', podPhotoKeys: ['k'] });
    expect(actionBody(collection!, '1', '', ['k'])).toEqual({ pin: '1' });
  });
});
