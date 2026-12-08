// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MyBookings } from './MyBookings';
import type { RiderBooking } from '../../lib/passenger-travel';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/**
 * MDF-549 gap B: the rider who placed a pickup/drop-off pin could never see
 * it again on their own booking row -- found live by Dwight, god read the
 * whole pre-fix file and confirmed zero references to pickup/dropoff/
 * landmark anywhere in it. These tests assert the row now shows both ends,
 * and stays silent when neither was ever pinned (the normal case).
 */
const apiGet = vi.fn<(path: string) => Promise<unknown>>();
const apiPost = vi.fn<(path: string, body?: unknown) => Promise<unknown>>();
vi.mock('../../lib/api', () => ({
  api: {
    get: (path: string) => apiGet(path),
    post: (path: string, body?: unknown) => apiPost(path, body),
    patch: vi.fn(),
    del: vi.fn(),
  },
}));

function baseBooking(extra: Partial<RiderBooking> = {}): RiderBooking {
  return {
    id: 'book_1',
    reference: 'BK-2001',
    status: 'CONFIRMED',
    seats: 2,
    tripId: 'trip_1',
    tripReference: 'TRP-1001',
    tripStatus: 'SCHEDULED',
    scheduledDepartureAt: new Date('2026-12-01T12:00:00Z').toISOString(),
    routeName: 'San Ignacio — Belize City',
    from: 'San Ignacio',
    to: 'Belize City',
    cancelledBy: null,
    cancellationReason: null,
    createdAt: new Date().toISOString(),
    pickup: null,
    dropoff: null,
    ...extra,
  };
}

let root: Root | null = null;
let container: HTMLDivElement | null = null;

async function mount() {
  document.body.innerHTML = '<div id="root"></div>';
  container = document.getElementById('root') as HTMLDivElement;
  root = createRoot(container);
  await act(async () => {
    root!.render(<MyBookings />);
  });
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
}

afterEach(() => {
  if (root) act(() => root!.unmount());
  document.body.innerHTML = '';
  root = null;
  container = null;
  apiGet.mockReset();
  apiPost.mockReset();
});

function dialog() {
  return document.body.querySelector('[role="alertdialog"]') as HTMLElement | null;
}
function dialogBtn(label: string) {
  return Array.from(dialog()!.querySelectorAll('button')).find((b) => b.textContent === label)!;
}

describe('MyBookings (MDF-549 gap B): the rider sees their own pins', () => {
  it('shows both ends when the rider pinned both', async () => {
    apiGet.mockResolvedValue([
      baseBooking({
        pickup: {
          district: 'BELIZE',
          city: 'Ladyville',
          address: null,
          landmark: 'Blue gate by the school',
          instructions: 'Call on arrival',
          latitude: 17.56,
          longitude: -88.3,
        },
        dropoff: {
          district: 'STANN CREEK',
          city: 'Dangriga',
          address: '12 Front St',
          landmark: null,
          instructions: null,
          latitude: 16.97,
          longitude: -88.23,
        },
      }),
    ]);
    await mount();

    expect(container!.textContent).toContain('Pickup: Blue gate by the school, Ladyville, BELIZE');
    expect(container!.textContent).toContain('Drop-off: 12 Front St, Dangriga, STANN CREEK');
    expect(container!.textContent).toContain('Call on arrival');
  });

  it('stays silent on pickup/drop-off when neither was ever pinned -- the normal case', async () => {
    apiGet.mockResolvedValue([baseBooking()]);
    await mount();

    expect(container!.textContent).not.toContain('Pickup:');
    expect(container!.textContent).not.toContain('Drop-off:');
  });
});

describe('MyBookings (MDF-554): a Cancelled booking never renders with no explanation at all', () => {
  it('shows the stored reason verbatim when one exists -- unchanged path', async () => {
    apiGet.mockResolvedValue([baseBooking({ status: 'CANCELLED', cancellationReason: 'The departure was cancelled.' })]);
    await mount();

    expect(container!.textContent).toContain('Cancelled: The departure was cancelled.');
    expect(container!.textContent).not.toContain('No reason was recorded');
  });

  it('falls back to a neutral line -- stating no reason was recorded, naming no actor -- when none was stored', async () => {
    apiGet.mockResolvedValue([baseBooking({ status: 'CANCELLED', cancellationReason: null })]);
    await mount();

    expect(container!.textContent).toContain('No reason was recorded for this cancellation.');
    expect(container!.textContent).not.toMatch(/you (withdrew|cancelled)|operator cancelled/i);
  });

  it('never shows the fallback for a non-Cancelled booking with no reason -- the normal case', async () => {
    apiGet.mockResolvedValue([baseBooking({ status: 'CONFIRMED', cancellationReason: null })]);
    await mount();

    expect(container!.textContent).not.toContain('No reason was recorded');
    expect(container!.textContent).not.toContain('Cancelled:');
  });
});

/**
 * MDF sprint — the inline "cancelOpen" reveal (two buttons inside the card)
 * was a confirmation step but not a pop-up, the inconsistent shape Edward's
 * platform-wide requirement rules out. Converted to the shared ConfirmDialog.
 */
describe('MyBookings — cancel pop-up', () => {
  it('clicking "Cancel booking" opens the pop-up without calling the API', async () => {
    apiGet.mockResolvedValue([baseBooking()]);
    await mount();

    const trigger = Array.from(container!.querySelectorAll('button')).find((b) => b.textContent === 'Cancel booking')!;
    await act(async () => trigger.click());

    expect(dialog()).not.toBeNull();
    expect(apiPost).not.toHaveBeenCalled();
  });

  it('dismissing with "Keep it" never calls the API', async () => {
    apiGet.mockResolvedValue([baseBooking()]);
    await mount();
    const trigger = Array.from(container!.querySelectorAll('button')).find((b) => b.textContent === 'Cancel booking')!;
    await act(async () => trigger.click());

    await act(async () => dialogBtn('Keep it').click());

    expect(apiPost).not.toHaveBeenCalled();
    expect(dialog()).toBeNull();
  });

  it('confirming calls the cancel API for this booking and closes the pop-up', async () => {
    apiGet.mockResolvedValueOnce([baseBooking()]);
    apiPost.mockResolvedValue(undefined);
    apiGet.mockResolvedValueOnce([baseBooking({ status: 'CANCELLED' })]);
    await mount();
    const trigger = Array.from(container!.querySelectorAll('button')).find((b) => b.textContent === 'Cancel booking')!;
    await act(async () => trigger.click());

    await act(async () => {
      dialogBtn('Cancel this booking').click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(apiPost).toHaveBeenCalledWith('/passenger/bookings/book_1/cancel', { reason: undefined });
    expect(dialog()).toBeNull();
  });

  it('a REQUESTED booking offers "Withdraw it" instead, with matching pop-up copy', async () => {
    apiGet.mockResolvedValue([baseBooking({ status: 'REQUESTED' })]);
    await mount();
    const trigger = Array.from(container!.querySelectorAll('button')).find((b) => b.textContent === 'Withdraw request')!;
    await act(async () => trigger.click());

    expect(dialog()!.textContent).toContain('Withdraw this request?');
    expect(dialogBtn('Withdraw it')).toBeDefined();
  });
});
