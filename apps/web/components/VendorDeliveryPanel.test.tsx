// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/**
 * MDF-1806 — the vendor's pickup-code reveal before a driver exists.
 *
 * The exact twin of the customer defect in DeliveryTracker.test.tsx:
 * `OrderDelivery.pickupPin` is nullable and written only on assignment, so
 * `GET /vendor/deliveries/:id/pickup-pin` returns null for the whole
 * pre-dispatch window, while this panel offered "Show pickup code" from the
 * moment the order existed. Clicking stored null and re-rendered the same
 * button, so the vendor saw no code and no reason why.
 *
 * Only `lib/api` is stubbed, so the real `deliveriesApi` wrappers and real
 * URLs are exercised.
 */

const apiGet = vi.fn();
vi.mock('../lib/api', () => ({ api: { get: (...a: unknown[]) => apiGet(...a), post: vi.fn() } }));

import { VendorDeliveryPanel } from './VendorDeliveryPanel';

let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  document.body.innerHTML = '';
  root = null;
  container = null;
  apiGet.mockReset();
});

const PENDING_MESSAGE = 'The pickup code appears here once a driver is assigned.';

const driver = {
  displayName: 'Marvin',
  ratingAverage: 4.8,
  completedDeliveries: 12,
  initials: 'M',
  avatarUrl: null,
};

function detail(over: Record<string, unknown> = {}) {
  return {
    id: 'del-1',
    status: 'PENDING_ASSIGNMENT',
    statusLabel: 'Awaiting driver',
    driver: null,
    vehicle: null,
    timeline: [],
    pickupVerificationStatus: 'PENDING',
    deliveryVerificationStatus: 'PENDING',
    podPhotoUrls: [],
    deliveryAddress: null,
    items: [],
    ...over,
  };
}

function serve(responses: { detail?: unknown; pin?: unknown; pinError?: unknown }) {
  apiGet.mockImplementation((path: string) => {
    if (path === '/vendor/deliveries/del-1') return Promise.resolve(responses.detail ?? detail());
    if (path === '/vendor/deliveries/del-1/pickup-pin') {
      if (responses.pinError) return Promise.reject(responses.pinError);
      return Promise.resolve(responses.pin);
    }
    return Promise.reject(new Error(`unexpected GET ${path}`));
  });
}

async function render() {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(<VendorDeliveryPanel deliveryId="del-1" />);
  });
}

function button(text: string): HTMLButtonElement | null {
  return Array.from(container!.querySelectorAll('button')).find((b) => b.textContent === text) ?? null;
}

async function click(b: HTMLButtonElement) {
  await act(async () => {
    b.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
}

const pinRequests = () =>
  apiGet.mock.calls.filter((c) => c[0] === '/vendor/deliveries/del-1/pickup-pin').length;

describe('a finished delivery offers no pickup code at all', () => {
  // MDF-1809 — the vendor-side twin. Same cause: cancel leaves the driver and
  // the PIN on the row, and "not DELIVERED" admits CANCELLED.
  it('shows no reveal control on a CANCELLED delivery that still names its driver', async () => {
    serve({ detail: detail({ status: 'CANCELLED', statusLabel: 'Cancelled', driver }) });
    await render();

    expect(button('Show pickup code')).toBeNull();
    expect(pinRequests()).toBe(0);
  });

  it('does not fall back to the pending explanation on a CANCELLED delivery either', async () => {
    serve({ detail: detail({ status: 'CANCELLED', statusLabel: 'Cancelled', driver }) });
    await render();

    expect(container!.textContent).not.toContain(PENDING_MESSAGE);
    expect(container!.textContent).toContain('Cancelled');
  });
});

describe('before a driver is assigned there is no pickup code, and the vendor is told so', () => {
  it('offers no reveal button and explains when the code arrives', async () => {
    serve({ detail: detail({ status: 'PENDING_ASSIGNMENT', driver: null }) });
    await render();

    expect(button('Show pickup code')).toBeNull();
    expect(container!.textContent).toContain(PENDING_MESSAGE);
  });

  it('still offers nothing after a decline, when the stored code belongs to an assignment that ended', async () => {
    serve({ detail: detail({ status: 'DRIVER_DECLINED', statusLabel: 'Awaiting reassignment', driver: null }) });
    await render();

    expect(button('Show pickup code')).toBeNull();
    expect(container!.textContent).toContain(PENDING_MESSAGE);
    expect(pinRequests()).toBe(0);
  });
});

/* Positive controls — see DeliveryTracker.test.tsx. These pass against the
   broken component too, by design: they pin the path that already worked. */
describe('once a driver holds the delivery the reveal works', () => {
  it('reveals the real code from GET /vendor/deliveries/:id/pickup-pin', async () => {
    serve({
      detail: detail({ status: 'ASSIGNED', statusLabel: 'Driver assigned', driver }),
      pin: { pickupPin: '7391', verificationStatus: 'PENDING', status: 'ASSIGNED' },
    });
    await render();

    const b = button('Show pickup code');
    expect(b).not.toBeNull();
    expect(container!.textContent).not.toContain(PENDING_MESSAGE);

    await click(b!);

    expect(pinRequests()).toBe(1);
    expect(container!.textContent).toContain('7391');
    expect(container!.textContent).toContain('Give this code to the driver at pickup.');
    expect(button('Show pickup code')).toBeNull();
  });

  it('explains instead of going silent when the code has gone (driver declined between load and click)', async () => {
    serve({
      detail: detail({ status: 'ASSIGNED', statusLabel: 'Driver assigned', driver }),
      pin: { pickupPin: null, verificationStatus: 'PENDING', status: 'DRIVER_DECLINED' },
    });
    await render();

    await click(button('Show pickup code')!);

    expect(container!.textContent).toContain(PENDING_MESSAGE);
    expect(button('Show pickup code')).toBeNull();
  });

  it('reports a failed fetch as an error and leaves the button usable', async () => {
    serve({
      detail: detail({ status: 'ASSIGNED', statusLabel: 'Driver assigned', driver }),
      pinError: { status: 500, message: 'boom' },
    });
    await render();

    await click(button('Show pickup code')!);

    expect(container!.textContent).toContain('Could not load the pickup code.');
    expect(container!.textContent).not.toContain(PENDING_MESSAGE);
    expect(button('Show pickup code')!.disabled).toBe(false);
  });
});

describe('an already-verified pickup is untouched by the gate', () => {
  it('shows the verified note and no reveal control, even with a driver assigned', async () => {
    serve({
      detail: detail({ status: 'PICKUP_CONFIRMED', statusLabel: 'Picked up', driver, pickupVerificationStatus: 'VERIFIED' }),
    });
    await render();

    expect(container!.textContent).toContain('Pickup code verified.');
    expect(button('Show pickup code')).toBeNull();
    expect(container!.textContent).not.toContain(PENDING_MESSAGE);
    expect(pinRequests()).toBe(0);
  });
});
