import { beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';

let routes: Record<string, unknown> = {};
const posted: Array<{ path: string; body: unknown }> = [];
const uploads: string[] = [];
let confirmRefusal: Error | null = null;
let picked: unknown = null;

vi.mock('expo-document-picker', () => ({ getDocumentAsync: async () => ({ canceled: true, assets: null }) }));
vi.mock('expo-image-picker', () => ({
  MediaTypeOptions: { Images: 'Images' },
  launchImageLibraryAsync: async () => (picked ? { canceled: false, assets: [picked] } : { canceled: true, assets: null }),
}));
vi.mock('../lib/api', () => ({
  mobileApi: {
    get: async (path: string) => {
      const r = routes[path];
      if (r === undefined) throw new Error(`unmocked GET ${path}`);
      if (r instanceof Error) throw r;
      return r;
    },
    post: async (path: string, body: unknown) => {
      if (confirmRefusal) throw confirmRefusal;
      posted.push({ path, body });
      return {};
    },
    upload: async (path: string) => {
      uploads.push(path);
      return { key: 'k1' };
    },
  },
}));

import EarningsScreen from '../app/earnings';
import { PickupPhotos } from './pickup-photos';
import { mobileTarget } from '../lib/notifications';
import type { LegJob } from '../lib/driver-legs';

beforeEach(() => {
  cleanup();
  routes = {};
  posted.length = 0;
  uploads.length = 0;
  confirmRefusal = null;
  picked = { uri: 'file:///p.jpg', fileName: 'p.jpg', mimeType: 'image/jpeg', fileSize: 10 };
  vi.stubGlobal('fetch', async () => ({ blob: async () => new Blob(['x']) }));
});

const row = (o: Record<string, unknown> = {}) => ({ id: 'e1', shipmentReference: 'BML-1', vendorOrderId: null, currency: 'BZD', grossMinor: 700, adjustmentsMinor: 0, netMinor: 700, status: 'POSTED', calculatedAt: '2026-12-01T10:00:00.000Z', postedAt: '2026-12-02T10:00:00.000Z', ...o });
// The wire shape: flat fields are null once two currencies are present; byCurrency is what a total is a total of.
const earnings = (rows: unknown[], byCurrency: unknown[] = [{ currency: 'BZD', pendingMinor: 300, postedMinor: 700 }], flat: unknown = { pendingMinor: 300, postedMinor: 700 }) => ({ totals: { ...(flat as object), byCurrency, completedDeliveries: 1 }, earnings: rows });

describe('earnings', () => {
  it('shows the server’s totals and each row in its own currency', async () => {
    routes['/driver/earnings'] = earnings([row(), row({ id: 'e2', status: 'PENDING', netMinor: 300 })]);
    render(<EarningsScreen />);
    await screen.findByText('Posted to wallet: BZ$7');
    screen.getByText('Pending: BZ$3');
    screen.getByText('BZ$3');
  });

  it('shows one figure per currency for a driver paid in two, never a sum, a zero or a blank', async () => {
    routes['/driver/earnings'] = earnings(
      [row(), row({ id: 'e2', currency: 'USD', netMinor: 300 })],
      [
        { currency: 'BZD', pendingMinor: 500, postedMinor: 8800 },
        { currency: 'USD', pendingMinor: 700, postedMinor: 1200 },
      ],
      { pendingMinor: null, postedMinor: null },
    );
    render(<EarningsScreen />);
    await screen.findByText('Posted to wallet: BZ$88 · US$12');
    screen.getByText('Pending: BZ$5 · US$7');
    expect(screen.queryByText(/more than one currency/)).toBeNull();
    expect(screen.queryByText(/NaN|Price not available|BZ\$100|US\$100/)).toBeNull();
    screen.getByText('US$3');
  });

  it('a refusal is shown in the server’s words', async () => {
    routes['/driver/earnings'] = new Error('No driver profile.');
    render(<EarningsScreen />);
    await screen.findByText('No driver profile.');
  });
});

const job = (o: Partial<LegJob> = {}) => ({ id: 'leg1', jobKind: 'FIRST_MILE', status: 'ASSIGNED', legStatus: 'ASSIGNED', addressUnlocked: true, contactUnlocked: true, pickupPhotoUrls: [], handoffCodeHeldBy: 'SENDER', requiresPickupPin: true, ...o }) as LegJob;

describe('pickup photos', () => {
  const accepted = job({ status: 'DRIVER_ACCEPTED' });

  it('uploads, attaches to the leg and asks the screen to re-read', async () => {
    const onSaved = vi.fn();
    render(<PickupPhotos job={accepted} onSaved={onSaved} />);
    fireEvent.click(screen.getByText('Add pickup photo'));
    await screen.findByText('Photo attached.');
    expect(uploads).toEqual(['/driver/shipping-jobs/leg1/pickup-photo/upload?filename=p.jpg']);
    expect(posted).toEqual([{ path: '/driver/shipping-jobs/leg1/pickup-photo/confirm', body: { photoKeys: ['k1'] } }]);
    expect(onSaved).toHaveBeenCalledTimes(1);
  });

  it('the cap, or any refusal, is shown and nothing claims to be attached', async () => {
    confirmRefusal = new Error('A leg can carry at most 6 pickup photos in total.');
    render(<PickupPhotos job={accepted} onSaved={() => {}} />);
    fireEvent.click(screen.getByText('Add pickup photo'));
    await screen.findByText('A leg can carry at most 6 pickup photos in total.');
    expect(screen.queryByText('Photo attached.')).toBeNull();
  });

  it('is absent before the job is accepted, and view-only once it can no longer act', () => {
    const { container } = render(<PickupPhotos job={job({ contactUnlocked: false, status: 'DRIVER_ACCEPTED' })} onSaved={() => {}} />);
    expect(container.textContent).toBe('');
    cleanup();
    render(<PickupPhotos job={job({ status: 'DELIVERED', legStatus: 'COMPLETED', pickupPhotoUrls: ['https://example.test/a.jpg'] })} onSaved={() => {}} />);
    screen.getByLabelText('Pickup photo 1');
    expect(screen.queryByText('Add pickup photo')).toBeNull();
  });
});

describe('a driver’s notifications open a phone screen', () => {
  const driver = ['CUSTOMER', 'DELIVERY_DRIVER'];
  const at = (category: string, data: Record<string, unknown>) => mobileTarget({ category: category as never, event: 'X', data }, driver);

  it('opens the shipping job, vehicles, earnings, application and profile', () => {
    expect(at('DELIVERY', { driverJobId: 'leg1' })).toBe('/jobs/leg1');
    expect(at('ACCOUNT', { vehicleId: 'v1' })).toBe('/driver-setup/vehicles');
    expect(at('DELIVERY', { earningId: 'e1' })).toBe('/earnings');
    expect(at('ROLE_APPLICATION', { roleCode: 'DELIVERY_DRIVER', applicationId: 'a1' })).toBe('/driver-setup/apply');
    expect(mobileTarget({ category: 'ROLE_APPLICATION' as never, event: 'X', data: { roleCode: 'DELIVERY_DRIVER' } }, ['CUSTOMER'])).toBe('/driver-setup/apply');
  });

  it('a marketplace delivery still opens nothing: the phone has no screen for it', () => {
    expect(at('DELIVERY', { deliveryId: 'd1' })).toBeNull();
  });
});
