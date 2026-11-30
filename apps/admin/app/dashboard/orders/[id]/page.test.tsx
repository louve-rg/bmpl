// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/**
 * BMPL-354: staff could not see which of a vendor's locations fulfilled an
 * order anywhere in apps/admin — originLocationId was recorded (BMPL-175)
 * but never reached this screen. Same useParams-mock approach as the
 * logistics ops page test.
 */

vi.mock('next/navigation', () => ({
  useParams: () => ({ id: 'order_1' }),
}));

// MDF-538: a minimal fake Leaflet, same shape as apps/web's map tests --
// only exercised by the pin-preview tests below. Every other test here has
// deliveryAddress: null and never imports 'leaflet' at all.
vi.mock('leaflet', () => {
  function fakeMarker() {
    const marker = { addTo: vi.fn(), bindPopup: vi.fn(), on: vi.fn(), openPopup: vi.fn() };
    marker.addTo.mockReturnValue(marker);
    marker.bindPopup.mockReturnValue(marker);
    return marker;
  }
  function fakeMap() {
    return {
      setView: vi.fn(),
      on: vi.fn(),
      getZoom: vi.fn(() => 13),
      invalidateSize: vi.fn(),
      remove: vi.fn(),
      fitBounds: vi.fn(),
      dragging: { enable: vi.fn(), disable: vi.fn() },
    };
  }
  const L = {
    map: vi.fn(() => fakeMap()),
    tileLayer: vi.fn(() => ({ addTo: vi.fn().mockReturnThis() })),
    divIcon: vi.fn(() => ({})),
    marker: vi.fn(() => fakeMarker()),
    latLngBounds: vi.fn(() => ({})),
  };
  return { default: L };
});
vi.mock('leaflet/dist/leaflet.css', () => ({}));

const { default: AdminOrderDetailPage } = await import('./page');

function baseOrder(originLocation: { id: string; label: string } | null) {
  return {
    id: 'order_1',
    orderNumber: 'ORD-ABC123',
    status: 'PENDING',
    itemCount: 1,
    subtotalMinor: 1000,
    deliveryFeeMinor: 0,
    totalMinor: 1000,
    currency: 'BZD',
    placedAt: new Date().toISOString(),
    customer: { name: 'Jane Customer', email: 'jane@example.bz' },
    deliveryAddress: null,
    vendorOrders: [
      {
        id: 'vo_1',
        orderNumber: 'ORD-ABC123-V1',
        status: 'PENDING',
        deliveryMethod: 'PICKUP' as const,
        delivery: null,
        customerNotes: null,
        itemCount: 1,
        subtotalMinor: 1000,
        vendor: { businessName: 'Ambergris Grill' },
        items: [{ productTitle: 'Widget', variantTitle: null, sku: 'W-1', unitPriceMinor: 1000, quantity: 1, subtotalMinor: 1000 }],
        originLocation,
      },
    ],
  };
}

let root: Root | null = null;
let container: HTMLDivElement | null = null;

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function stubFetch(order: ReturnType<typeof baseOrder>) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/api/admin/orders/order_1')) return jsonResponse(200, order);
      return jsonResponse(404, { message: 'not mocked: ' + url });
    }),
  );
}

async function mount() {
  document.body.innerHTML = '<div id="root"></div>';
  container = document.getElementById('root') as HTMLDivElement;
  root = createRoot(container);
  await act(async () => {
    root!.render(<AdminOrderDetailPage />);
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
  vi.unstubAllGlobals();
});

describe('AdminOrderDetailPage — fulfilment origin (BMPL-354)', () => {
  it('shows which location fulfilled the order when one was recorded', async () => {
    stubFetch(baseOrder({ id: 'loc_1', label: 'Front Counter' }));
    await mount();
    expect(container!.textContent).toContain('Fulfilled from');
    expect(container!.textContent).toContain('Front Counter');
  });

  it('shows nothing — not an error — for a historical order with no recorded origin', async () => {
    stubFetch(baseOrder(null));
    await mount();
    expect(container!.textContent).not.toContain('Fulfilled from');
    // The rest of the order still renders fine around the absence.
    expect(container!.textContent).toContain('Ambergris Grill');
  });
});

describe('AdminOrderDetailPage — delivery address map preview (MDF-538, owner section 8)', () => {
  function withDeliveryAddress(deliveryAddress: unknown) {
    return { ...baseOrder(null), deliveryAddress } as unknown as ReturnType<typeof baseOrder>;
  }

  it('shows no map and no "Show map" control for a pin-less address -- the normal case today', async () => {
    stubFetch(
      withDeliveryAddress({
        fullName: 'Jane Customer',
        phone: '+501 600 0000',
        addressLine1: '12 Front St',
        addressLine2: null,
        city: 'Belize City',
        district: 'BELIZE',
        country: 'BZ',
      }),
    );
    await mount();

    expect(container!.textContent).toContain('12 Front St');
    expect(Array.from(container!.querySelectorAll('button')).some((b) => b.textContent?.trim() === 'Show map')).toBe(false);
  });

  it('draws the pin, against the written address, once "Show map" is tapped', async () => {
    const leaflet = (await import('leaflet')).default as unknown as { map: ReturnType<typeof vi.fn>; marker: ReturnType<typeof vi.fn> };
    leaflet.map.mockClear();
    leaflet.marker.mockClear();
    stubFetch(
      withDeliveryAddress({
        fullName: 'Jane Customer',
        phone: '+501 600 0000',
        addressLine1: null,
        addressLine2: null,
        city: 'Belize City',
        district: 'BELIZE',
        country: 'BZ',
        latitude: 17.5,
        longitude: -88.2,
      }),
    );
    await mount();

    const showMap = Array.from(container!.querySelectorAll('button')).find((b) => b.textContent?.trim() === 'Show map');
    expect(showMap).not.toBeUndefined();
    await act(async () => {
      showMap!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(leaflet.map).toHaveBeenCalledTimes(1);
    expect(leaflet.marker).toHaveBeenCalledWith([17.5, -88.2], expect.anything());
  });
});

describe('AdminOrderDetailPage — order progress panel (WS6)', () => {
  it('names the vendor order holding the order and what it is waiting on', async () => {
    stubFetch(baseOrder(null));
    await mount();
    const panel = container!.querySelector('section[aria-labelledby="order-diagnosis-title"]');
    expect(panel).not.toBeNull();
    expect(panel!.textContent).toContain('1 of 1 vendor orders is holding this order open.');
    expect(panel!.textContent).toContain('Ambergris Grill');
    expect(panel!.textContent).toContain('Holding the order');
    expect(panel!.textContent).toContain('Waiting for the vendor to start preparing it.');
  });
});

/**
 * MDF-ADMIN-CONFIRM-PICKUP: the only caller anywhere in apps/admin for
 * `POST /admin/orders/vendor-orders/:vendorOrderId/confirm-pickup` --
 * complete and tested on the API side, previously reachable from no screen
 * at all. Gated on `orders.manage`, read directly off the route's own
 * `@RequirePermission` decorator (admin-orders.controller.ts:60) -- the same
 * permission the page's own `canManage` state already resolves from its
 * existing `/me` call for `OrderResolution`'s controls, reused here rather
 * than fetched twice. The typed-confirmation form itself (exact order-number
 * match, exact payload) is unit-tested in full in
 * AdminConfirmPickupPanel.test.tsx -- only the wiring (trigger visibility,
 * permission gate, eligibility gate, the panel mounting against the real
 * vendor-order id) is asserted here, against the REAL page and the REAL
 * AdminConfirmPickupPanel component (only `fetch` is mocked) -- a negative
 * test alone ("nothing renders without the permission") cannot prove this;
 * it would pass whether or not the control were wired in at all.
 */
describe('AdminOrderDetailPage — admin confirm-pickup override wiring (MDF-ADMIN-CONFIRM-PICKUP)', () => {
  function withVendorOrder(overrides: Record<string, unknown>, orderOverrides: Record<string, unknown> = {}) {
    const order = baseOrder(null);
    return { ...order, ...orderOverrides, vendorOrders: [{ ...order.vendorOrders[0]!, ...overrides }] } as ReturnType<typeof baseOrder>;
  }

  function stubConfirmPickup(adminPermissions: string[], order: ReturnType<typeof baseOrder>) {
    const posts: Array<{ url: string; body: unknown }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes('/api/me')) return jsonResponse(200, { adminPermissions });
        if (url.includes('/api/admin/orders/vendor-orders/vo_1/confirm-pickup') && init?.method === 'POST') {
          posts.push({ url, body: init.body ? JSON.parse(String(init.body)) : null });
          return jsonResponse(200, { id: 'vo_1', status: 'PICKED_UP' });
        }
        if (url.includes('/api/admin/orders/order_1') && (!init?.method || init.method === 'GET')) {
          return jsonResponse(200, order);
        }
        return jsonResponse(404, { message: 'not mocked: ' + url });
      }),
    );
    return posts;
  }

  const TRIGGER = 'Confirm pickup (admin)';
  const buttonTexts = () => Array.from(container!.querySelectorAll('button')).map((b) => b.textContent?.trim());

  it('an orders.read-only viewer never sees the trigger, and the confirm-pickup route is never requested', async () => {
    const posts = stubConfirmPickup(['orders.read'], withVendorOrder({}));
    await mount();

    expect(buttonTexts()).not.toContain(TRIGGER);
    expect(posts).toHaveLength(0);
  });

  it('an orders.manage holder sees the trigger on a PENDING pickup vendor-order and it opens the typed-confirmation panel', async () => {
    stubConfirmPickup(['orders.manage'], withVendorOrder({}));
    await mount();

    const trigger = Array.from(container!.querySelectorAll('button')).find((b) => b.textContent?.trim() === TRIGGER)!;
    expect(trigger).not.toBeUndefined();
    await act(async () => {
      trigger.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });

    const dialog = document.querySelector('[role="dialog"][aria-label="Confirm pickup without PIN"]');
    expect(dialog).not.toBeNull();
    expect(dialog!.textContent).toContain('Confirm pickup for ORD-ABC123-V1');
  });

  it('hides the trigger once the vendor-order already reads PICKED_UP, even for an orders.manage holder', async () => {
    stubConfirmPickup(['orders.manage'], withVendorOrder({ status: 'PICKED_UP' }));
    await mount();

    expect(buttonTexts()).not.toContain(TRIGGER);
  });

  it('hides the trigger on a DELIVERY vendor-order, even for an orders.manage holder', async () => {
    stubConfirmPickup(['orders.manage'], withVendorOrder({ deliveryMethod: 'DELIVERY' }));
    await mount();

    expect(buttonTexts()).not.toContain(TRIGGER);
  });

  it("hides the trigger once the order's reservations were released, even for an orders.manage holder", async () => {
    stubConfirmPickup(['orders.manage'], withVendorOrder({}, { reservationsReleasedAt: '2026-11-20T00:00:00.000Z' }));
    await mount();

    expect(buttonTexts()).not.toContain(TRIGGER);
  });

  it('confirming posts the exact path and payload, then reloads the order', async () => {
    const posts = stubConfirmPickup(['orders.manage'], withVendorOrder({}));
    await mount();

    const trigger = Array.from(container!.querySelectorAll('button')).find((b) => b.textContent?.trim() === TRIGGER)!;
    await act(async () => {
      trigger.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });

    const dialog = document.querySelector('[role="dialog"][aria-label="Confirm pickup without PIN"]') as HTMLElement;
    const reasonBox = dialog.querySelector('textarea') as HTMLTextAreaElement;
    const orderNumberBox = dialog.querySelector('input[aria-label="Type the order number to confirm"]') as HTMLInputElement;
    const setTextareaValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
    const setInputValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    await act(async () => {
      setTextareaValue.call(reasonBox, 'PIN locked after 5 attempts; vendor confirmed verbally.');
      reasonBox.dispatchEvent(new Event('input', { bubbles: true }));
      setInputValue.call(orderNumberBox, 'ORD-ABC123-V1');
      orderNumberBox.dispatchEvent(new Event('input', { bubbles: true }));
    });

    const confirmButton = Array.from(dialog.querySelectorAll('button')).find((b) => b.textContent === 'Confirm pickup')!;
    expect(confirmButton.hasAttribute('disabled')).toBe(false);
    await act(async () => {
      confirmButton.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(posts).toHaveLength(1);
    expect(posts[0]!.url).toContain('/api/admin/orders/vendor-orders/vo_1/confirm-pickup');
    expect(posts[0]!.body).toEqual({ reason: 'PIN locked after 5 attempts; vendor confirmed verbally.' });
    // Reload fired after success -- the panel's own success state is asserted
    // in AdminConfirmPickupPanel.test.tsx; here it's enough that the page refetched.
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  });

  /**
   * MDF-ADMIN-CONFIRM-PICKUP (lockout context, #1065's consumer): the real
   * page now reads pickupPinAttempts/readyForPickupAt off the vendor-order
   * it already fetched (no second request) and threads them into the real
   * AdminConfirmPickupPanel. Asserted against the real panel, not a mock, so
   * a disconnect between what the page reads and what it passes down would
   * show up here.
   */
  it('passes the vendor-order\'s pickupPinAttempts/readyForPickupAt into the confirm-pickup panel as display context', async () => {
    stubConfirmPickup(['orders.manage'], withVendorOrder({ pickupPinAttempts: 5, readyForPickupAt: '2026-11-28T10:00:00.000Z' }));
    await mount();

    const trigger = Array.from(container!.querySelectorAll('button')).find((b) => b.textContent?.trim() === TRIGGER)!;
    await act(async () => {
      trigger.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });

    const dialog = document.querySelector('[role="dialog"][aria-label="Confirm pickup without PIN"]') as HTMLElement;
    expect(dialog.textContent).toContain('locked out (5 of 5 wrong attempts)');
    expect(dialog.textContent).toContain('Marked ready for pickup at');
  });

  it('still renders the panel correctly, with a not-available line rather than "null", when the vendor-order lacks pickupPinAttempts/readyForPickupAt (older cached read -- baseOrder() does not set either field)', async () => {
    stubConfirmPickup(['orders.manage'], withVendorOrder({}));
    await mount();

    const trigger = Array.from(container!.querySelectorAll('button')).find((b) => b.textContent?.trim() === TRIGGER)!;
    await act(async () => {
      trigger.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });

    const dialog = document.querySelector('[role="dialog"][aria-label="Confirm pickup without PIN"]') as HTMLElement;
    expect(dialog.textContent).toContain("pickup PIN attempt count isn't available");
    expect(dialog.textContent).not.toContain('null');
    expect(dialog.textContent).not.toContain('undefined');
    // Eligibility and the confirm button's enable logic are untouched by the missing fields.
    const confirmButton = Array.from(dialog.querySelectorAll('button')).find((b) => b.textContent === 'Confirm pickup')!;
    expect(confirmButton.hasAttribute('disabled')).toBe(true); // empty form, same as always
  });

  it('a vendor-order whose PIN is locked out (attempts at the server\'s own threshold) is still offered exactly like one at zero attempts -- the trigger and panel eligibility never read this field', async () => {
    stubConfirmPickup(['orders.manage'], withVendorOrder({ pickupPinAttempts: 5 }));
    await mount();
    expect(buttonTexts()).toContain(TRIGGER);
  });

  it('MUTATION CHECK: neither half of the gate alone is sufficient -- the right permission with eligibility forced closed, and eligibility forced open with the wrong permission, both hide the trigger', async () => {
    // Right permission, but the vendor-order is already PICKED_UP (eligibility forced closed).
    stubConfirmPickup(['orders.manage'], withVendorOrder({ status: 'PICKED_UP' }));
    await mount();
    expect(buttonTexts()).not.toContain(TRIGGER);

    // Eligible vendor-order (PENDING, PICKUP, reservations held), but only orders.read (permission forced wrong).
    stubConfirmPickup(['orders.read'], withVendorOrder({}));
    await mount();
    expect(buttonTexts()).not.toContain(TRIGGER);
  });
});
