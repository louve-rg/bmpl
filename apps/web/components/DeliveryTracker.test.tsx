// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/**
 * MDF-1806 — the customer's delivery-code reveal before a driver exists.
 *
 * `OrderDelivery.deliveryPin` is nullable and is written only when an
 * assignment is made, so `GET /deliveries/:id/pin` returns null for the whole
 * pre-dispatch window. The tracker offered "Show delivery code" for any
 * non-delivered status anyway; clicking it stored null, re-rendered the same
 * button, and showed the customer nothing at all — a button that is simply
 * broken. `DeliveryPin.deliveryPin` also claimed a non-null `string`, so
 * TypeScript never flagged it.
 *
 * These tests drive the real component against a mocked HTTP layer (only
 * `lib/api` is stubbed, so the real `deliveriesApi` wrappers and the real URLs
 * are exercised) and assert what the customer can actually see and do.
 */

const apiGet = vi.fn();
vi.mock('../lib/api', () => ({ api: { get: (...a: unknown[]) => apiGet(...a), post: vi.fn() } }));

import { DeliveryTracker } from './DeliveryTracker';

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

const PENDING_MESSAGE = 'Your delivery code appears here once a driver is assigned.';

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
    stage: 'AWAITING_DISPATCH',
    stageLabel: 'Waiting for a driver to be assigned',
    driver: null,
    vehicle: null,
    estimate: null,
    timeline: [],
    recipientName: null,
    deliveryAddress: null,
    items: [],
    podPhotoUrls: [],
    ...over,
  };
}

/** Routes by URL so the test exercises the real client wrappers, not a stub
 *  of them: a wrong path would simply not be answered. */
function serve(responses: { detail?: unknown; pin?: unknown; pinError?: unknown }) {
  apiGet.mockImplementation((path: string) => {
    if (path === '/deliveries/del-1') return Promise.resolve(responses.detail ?? detail());
    if (path === '/deliveries/del-1/pin') {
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
    root!.render(<DeliveryTracker deliveryId="del-1" />);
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

const pinRequests = () => apiGet.mock.calls.filter((c) => c[0] === '/deliveries/del-1/pin').length;

describe('a finished delivery offers no code at all', () => {
  // MDF-1809. Cancelling does NOT clear assignedDriverProfileId
  // (dispatch.service.ts:475), so a delivery cancelled after assignment still
  // names its driver and still carries the PIN it was given. The old gate
  // asked "is this not DELIVERED?", which CANCELLED answers the same way an
  // in-progress delivery does, so the reveal survived into a dead delivery.
  it('shows no reveal control on a CANCELLED delivery that still names its driver', async () => {
    serve({ detail: detail({ status: 'CANCELLED', statusLabel: 'Cancelled', stage: null, stageLabel: null, driver }) });
    await render();

    expect(button('Show delivery code')).toBeNull();
    expect(pinRequests()).toBe(0);
  });

  it('does not fall back to the pending explanation on a CANCELLED delivery either', async () => {
    // The code is not "coming later" here — it is never coming. Telling the
    // customer to wait for a driver on a cancelled order would be a second
    // wrong answer, not a fix.
    serve({ detail: detail({ status: 'CANCELLED', statusLabel: 'Cancelled', stage: null, stageLabel: null, driver }) });
    await render();

    expect(container!.textContent).not.toContain(PENDING_MESSAGE);
    expect(container!.textContent).toContain('Cancelled');
  });

  it('shows no reveal control once DELIVERED', async () => {
    serve({ detail: detail({ status: 'DELIVERED', statusLabel: 'Delivered', stage: null, stageLabel: null, driver }) });
    await render();

    expect(button('Show delivery code')).toBeNull();
    expect(container!.textContent).not.toContain(PENDING_MESSAGE);
  });
});

describe('before a driver is assigned there is no code, and the customer is told so', () => {
  it('offers no reveal button and explains when the code arrives', async () => {
    serve({ detail: detail({ status: 'PENDING_ASSIGNMENT', driver: null }) });
    await render();

    expect(button('Show delivery code')).toBeNull();
    expect(container!.textContent).toContain(PENDING_MESSAGE);
  });

  it('still offers nothing after a decline, when the stored code belongs to an assignment that ended', async () => {
    // DECLINE clears assignedDriverProfileId but leaves the old PIN columns in
    // place, so the row holds a code the next driver will never be given.
    serve({ detail: detail({ status: 'DRIVER_DECLINED', statusLabel: 'Awaiting reassignment', driver: null }) });
    await render();

    expect(button('Show delivery code')).toBeNull();
    expect(container!.textContent).toContain(PENDING_MESSAGE);
    expect(pinRequests()).toBe(0);
  });
});

/* The three below are POSITIVE CONTROLS: they pass against both the broken
   and the fixed component on purpose. Their job is to prove the new gate did
   not buy the fix by breaking the path that already worked — without them,
   "no button pre-dispatch" would also be satisfied by a reveal control that
   never works at all. */
describe('once a driver holds the delivery the reveal works', () => {
  it('reveals the real code from GET /deliveries/:id/pin', async () => {
    serve({
      detail: detail({ status: 'ASSIGNED', statusLabel: 'Driver assigned', stage: 'OFFERED', stageLabel: 'Driver offered', driver }),
      pin: { deliveryPin: '4821', verificationStatus: 'PENDING', status: 'ASSIGNED' },
    });
    await render();

    const b = button('Show delivery code');
    expect(b).not.toBeNull();
    expect(container!.textContent).not.toContain(PENDING_MESSAGE);

    await click(b!);

    expect(pinRequests()).toBe(1);
    expect(container!.textContent).toContain('4821');
    expect(container!.textContent).toContain('Share this code with your driver on arrival.');
    expect(button('Show delivery code')).toBeNull();
  });

  it('explains instead of going silent when the code has gone (driver declined between load and click)', async () => {
    serve({
      detail: detail({ status: 'ASSIGNED', statusLabel: 'Driver assigned', driver }),
      pin: { deliveryPin: null, verificationStatus: 'PENDING', status: 'DRIVER_DECLINED' },
    });
    await render();

    await click(button('Show delivery code')!);

    expect(container!.textContent).toContain(PENDING_MESSAGE);
    expect(button('Show delivery code')).toBeNull();
  });

  it('reports a failed fetch as an error and leaves the button usable', async () => {
    serve({
      detail: detail({ status: 'ASSIGNED', statusLabel: 'Driver assigned', driver }),
      pinError: { status: 500, message: 'boom' },
    });
    await render();

    await click(button('Show delivery code')!);

    expect(container!.textContent).toContain('Could not load your delivery code.');
    expect(container!.textContent).not.toContain(PENDING_MESSAGE);
    expect(button('Show delivery code')!.disabled).toBe(false);
  });

  it('shows the verified note, not a code, once the driver has used it', async () => {
    serve({
      detail: detail({ status: 'ARRIVING', statusLabel: 'Arriving', stage: null, stageLabel: null, driver }),
      pin: { deliveryPin: '4821', verificationStatus: 'VERIFIED', status: 'ARRIVING' },
    });
    await render();

    await click(button('Show delivery code')!);

    expect(container!.textContent).toContain('Delivery code verified.');
    expect(container!.textContent).not.toContain('4821');
  });
});
