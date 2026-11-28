// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import CheckoutPage from './page';
import type { CartView } from '../../lib/cart';
import type { WalletSummary } from '../../lib/wallet';

// react-dom's act() checks this flag; see LocationPicker.test.tsx /
// ExceptionResolution.test.tsx for the same convention (no
// @testing-library/react dependency in this repo).
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// The page renders the public Header, whose mobile list reads matchMedia in an
// effect. jsdom has no matchMedia; this stub is test-environment only and
// exists in no production path.
if (typeof window !== 'undefined' && typeof window.matchMedia !== 'function') {
  window.matchMedia = ((query: string) => ({
    matches: false,
    media: query,
    addEventListener() {},
    removeEventListener() {},
  })) as unknown as typeof window.matchMedia;
}

// A STABLE object — the real next/navigation useRouter() returns the same
// router reference across renders. A mock returning a fresh object every
// call breaks checkout's own `useCallback(load, [router])` /
// `useEffect(..., [load])` chain (load's identity changes every render, so
// the effect re-fires every render, forever) — an infinite render loop.
//
// BMPL-380, negative control (god's ruling): this instability, not
// next/dynamic, turned out to be the ACTUAL cause of the original mount
// hang. With this object stabilized, CheckoutPage mounts its real,
// unmocked `next/dynamic()`-wrapped AddressField/LocationPicker just
// fine — confirmed by disabling the global next/dynamic mock entirely and
// re-running this file (passed, 3/3 deterministic), then reproducing the
// hang again with only this one object made unstable (next/dynamic still
// real, untouched). So BMPL-380's original premise — that next/dynamic
// itself cannot mount under Vitest — was wrong; the global mock has been
// removed. Left here as a landmine warning: an unstable router mock
// produces a hang that presents identically to a real bundler-dependency
// failure, and the only way to tell them apart is a control like this one,
// not a guess from the symptom.
const router = { push: vi.fn(), refresh: vi.fn() };
vi.mock('next/navigation', () => ({
  useRouter: () => router,
  // The public Header reads the current page for aria-current.
  usePathname: () => '/checkout',
}));

const CART: CartView = {
  id: 'cart_1',
  currency: 'BZD',
  itemCount: 1,
  distinctItemCount: 1,
  subtotalMinor: 2500,
  hasPriceChanges: false,
  hasUnavailableItems: false,
  updatedAt: new Date().toISOString(),
  vendors: [
    {
      vendorProfileId: 'vendor_1',
      slug: 'vendor-1',
      businessName: 'Corner Store',
      storeStatus: 'ACTIVE',
      subtotalMinor: 2500,
      itemCount: 1,
      items: [
        {
          id: 'item_1',
          productId: 'prod_1',
          variantId: null,
          title: 'Mango Jam',
          slug: 'mango-jam',
          variantLabel: null,
          sku: null,
          imageUrl: null,
          currency: 'BZD',
          quantity: 1,
          unitPriceMinor: 2500,
          unitPriceMinorSnapshot: 2500,
          priceChanged: false,
          lineSubtotalMinor: 2500,
          available: 10,
          inStock: true,
          issues: [],
          purchasable: true,
        },
      ],
    },
  ],
};

const WALLET: WalletSummary = {
  currency: 'BZD',
  availableMinor: 10000,
  onHoldMinor: 0,
  totalMinor: 10000,
  status: 'ACTIVE',
  exists: true,
};

const QUOTE = {
  district: 'BELIZE',
  vendors: [
    {
      vendorProfileId: 'vendor_1',
      businessName: 'Corner Store',
      deliveryMethod: 'DELIVERY',
      deliverable: true,
      reason: null,
      feeMinor: 500,
      freeApplied: false,
      estimate: null,
      minimumOrderMinor: null,
    },
  ],
  subtotalMinor: 2500,
  deliveryFeeMinor: 500,
  totalMinor: 3000,
};

const apiGet = vi.fn((path: string) => {
  if (path === '/cart') return Promise.resolve(CART);
  if (path === '/wallet') return Promise.resolve(WALLET);
  return Promise.resolve(null);
});
const ORDER = { id: 'order_1' };
// Overridable per-test via `checkoutImpl.current` -- a plain resolved value
// covers the happy path (most tests), a function lets WS1-CHECKOUT-INTEGRITY
// tests simulate a failure (connection-lost or server-told) on one call and
// succeed on the next, which `mockResolvedValueOnce`/`mockRejectedValueOnce`
// chaining cannot express cleanly alongside the shared delivery-quote branch.
const checkoutImpl = { current: null as ((body: unknown, headers?: Record<string, string>) => unknown) | null };
const apiPost = vi.fn((path: string, body?: unknown, headers?: Record<string, string>) => {
  if (path === '/checkout/delivery-quote') return Promise.resolve(QUOTE);
  if (path === '/checkout') return checkoutImpl.current ? checkoutImpl.current(body, headers) : Promise.resolve(ORDER);
  return Promise.resolve(null);
});
// `errorMessage`/`isApiError` kept real via `importOriginal` -- checkout's
// own submit catch, and the embedded AddressField's save catches, both
// import these from this same mocked module.
vi.mock('../../lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/api')>()),
  api: {
    get: (...args: [string]) => apiGet(...args),
    post: (...args: [string, unknown?, Record<string, string>?]) => apiPost(...args),
    patch: vi.fn(),
    del: vi.fn(),
  },
}));

// Real `leaflet` needs a real browser canvas/viewport jsdom does not
// provide — same minimal fake as LocationPicker.test.tsx. AddressField's
// LocationPicker only mounts once a vendor is switched to DELIVERY below.
vi.mock('leaflet', () => ({
  default: {
    map: vi.fn(() => ({ setView: vi.fn(), on: vi.fn(), getZoom: vi.fn(() => 13), invalidateSize: vi.fn(), remove: vi.fn(), fitBounds: vi.fn(), dragging: { enable: vi.fn(), disable: vi.fn() } })),
    tileLayer: vi.fn(() => ({ addTo: vi.fn().mockReturnThis() })),
    divIcon: vi.fn(() => ({})),
    marker: vi.fn(() => ({
      setLatLng: vi.fn(),
      getLatLng: vi.fn(() => ({ lat: 17.5, lng: -88.2 })),
      remove: vi.fn(),
      addTo: vi.fn().mockReturnThis(),
      on: vi.fn().mockReturnThis(),
    })),
    latLngBounds: vi.fn(() => ({})),
    circle: vi.fn(() => ({ addTo: vi.fn().mockReturnThis(), remove: vi.fn(), getBounds: vi.fn(() => ({})) })),
    Marker: { prototype: { options: {} as Record<string, unknown> } },
  },
}));
vi.mock('leaflet/dist/leaflet.css', () => ({}));

let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(() => {
  if (root) act(() => root!.unmount());
  if (container) container.remove();
  root = null;
  container = null;
  apiGet.mockClear();
  apiPost.mockClear();
  checkoutImpl.current = null;
  sessionStorage.clear();
});

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

/**
 * BMPL-380: the REAL `next/dynamic()` resolves `AddressField`'s lazy
 * `LocationPicker` via a genuine dynamic `import()`, same as it would in
 * production. That settles on a real timer tick, not a plain microtask —
 * unlike the rest of this file's state updates, a fixed small number of
 * `await Promise.resolve()`s is not reliably enough to also clear it. Poll
 * instead of guessing a tick count, the same way LocationPicker.test.tsx's
 * own `flush()` only had to clear one such layer; this one clears two
 * (dynamic()'s own loader, then LocationPicker's own `import('leaflet')`).
 *
 * MDF-511: bounded by a WALL-CLOCK deadline, not a fixed attempt count. A
 * fixed count (the original `maxAttempts = 30`) assumes each poll tick
 * advances the real dynamic-import resolution by a roughly fixed amount of
 * work — true in isolation, false under CPU contention, where this floor's
 * agents run full local suites concurrently on one shared machine (never
 * observed in CI, which runs this job alone; local full-suite timing is not
 * evidence about CI, in either direction). Under contention the import can
 * need more real ticks to settle than a fixed count allows, even with the
 * test's own 15000ms outer ceiling barely touched.
 *
 * Also throws on expiry, naming what it was waiting for — the original
 * silently RETURNED after exhausting its attempts, with the pulse still
 * showing, which turned "the map had not loaded yet" into a confusing
 * failure on the later `[role="application"]` assertion that read as "the
 * map widget is broken". A genuine hang must still fail; it should fail
 * saying the pulse never cleared, not implicate the widget.
 */
async function waitForNoPulse(el: HTMLElement, timeoutMs = 12000) {
  const deadline = Date.now() + timeoutMs;
  while (el.innerHTML.includes('animate-pulse')) {
    if (Date.now() >= deadline) {
      throw new Error(`waitForNoPulse: "animate-pulse" never cleared within ${timeoutMs}ms — the map/LocationPicker dynamic import did not finish loading in time.`);
    }
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10));
    });
  }
}

function findByText(el: HTMLElement, tag: string, text: string) {
  return Array.from(el.querySelectorAll(tag)).find((n) => n.textContent === text) ?? null;
}

function mount() {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(<CheckoutPage />);
  });
}

/**
 * This is the test #287 (BMPL-350) had to ship without: CheckoutPage composes
 * AddressField, which wraps its LocationPicker in a real, unmocked
 * `next/dynamic()`. Before BMPL-380, mounting this page under Vitest hung
 * forever — not a thrown error, so nothing to catch or mock around.
 * BMPL-350 traced that hang to `next/dynamic` itself; BMPL-380's own
 * negative control (see the `router` comment above) found the actual
 * cause was an unstable `next/navigation` `useRouter()` test mock, not
 * `next/dynamic` — which mounts here exactly as written, no special
 * handling needed beyond the polling flush below. These tests exist to
 * prove that mount stays fixed, not to re-litigate checkout's own business
 * logic (covered elsewhere).
 */
describe('CheckoutPage mounts its real next/dynamic-wrapped AddressField (BMPL-380)', () => {
  it('loads the cart, and switching a vendor to Delivery reveals the real map — not an eternal loading placeholder', async () => {
    mount();
    await flush();

    expect(findByText(container!, 'span', 'Corner Store')).toBeTruthy();

    // One vendor in cart -> exactly one Pickup/Delivery radio pair.
    const radios = Array.from(container!.querySelectorAll('input[type="radio"]')) as HTMLInputElement[];
    expect(radios).toHaveLength(2);
    const [, delivery] = radios;

    await act(async () => {
      delivery!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      delivery!.checked = true;
      delivery!.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await flush();

    // FormCard (components/ui.tsx) renders AddressField's heading as a visible
    // <p> plus an `aria-label` on the <fieldset> itself, never a native
    // <legend> -- a <legend>'s own UA rendering straddles the fieldset's top
    // border by design, which is what made "Collect from" visibly overlap its
    // card border on /dashboard/shipments/new (owner-reported defect,
    // 2026-10-20). The accessible name still exists; it just comes from
    // `aria-label` now, so the group is asserted directly rather than by tag.
    expect(findByText(container!, 'p', 'Delivery address & contact')).toBeTruthy();
    expect(container!.querySelector('fieldset[aria-label="Delivery address & contact"]')).toBeTruthy();

    await waitForNoPulse(container!);

    expect(container!.querySelectorAll('[role="application"]')).toHaveLength(1);
  });
}, 15000);

/**
 * MDF-518: a double-click or double-tap fires two click events in the same
 * synchronous tick, before React has re-rendered the `disabled={placing}`
 * button from the first click's `setPlacing(true)` -- so the DOM-level
 * `disabled` attribute has NOT taken effect yet when the second click's
 * handler runs, and cannot be what stops it. The guard that matters is
 * `placingRef` inside `placeOrder` itself (page.tsx) -- this test proves it
 * by dispatching both clicks inside one `act()`, never awaiting in between,
 * which is the only way to actually reproduce "before the first response
 * lands" rather than merely asserting against it.
 */
describe('CheckoutPage: a same-tick double submit posts exactly one order (MDF-518)', () => {
  it('fires two click events in the same tick and still calls /checkout exactly once', async () => {
    mount();
    await flush();

    const placeWithoutPaying = Array.from(container!.querySelectorAll('button')).find(
      (b) => b.textContent === 'Place order without paying now',
    ) as HTMLButtonElement;
    expect(placeWithoutPaying).toBeTruthy();

    await act(async () => {
      // Deliberately NOT awaited between dispatches -- both handlers start
      // running before either reaches its first `await`, which is the exact
      // shape of a same-tick double dispatch.
      placeWithoutPaying.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      placeWithoutPaying.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(apiPost.mock.calls.filter((c) => c[0] === '/checkout')).toHaveLength(1);
    expect(router.push).toHaveBeenCalledWith('/orders/order_1?placed=1');
  });
});

function checkoutKeys(): Array<string | undefined> {
  return apiPost.mock.calls.filter((c) => c[0] === '/checkout').map((c) => (c[2] as Record<string, string> | undefined)?.['idempotency-key']);
}

async function clickPlaceWithoutPaying() {
  const button = Array.from(container!.querySelectorAll('button')).find(
    (b) => b.textContent === 'Place order without paying now',
  ) as HTMLButtonElement;
  await act(async () => {
    button.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
  await flush();
}

/**
 * WS1-CHECKOUT-INTEGRITY: the browser must make one order and one charge no
 * matter what the customer does. The server-side mechanism (an
 * `idempotency-key` header replaying the original order instead of booking a
 * second one) is already live on main (`OrdersService.checkout`,
 * 2026-11-23) -- these tests cover the client's own half: generating that
 * key, reusing it across a retry (same tab AND after a reload), minting a
 * fresh one only for a genuinely different attempt, and telling the
 * customer honestly what happened.
 */
describe('CheckoutPage: idempotency key (WS1-CHECKOUT-INTEGRITY)', () => {
  it('sends a generated idempotency-key header on every checkout attempt', async () => {
    mount();
    await flush();
    await clickPlaceWithoutPaying();

    const [key] = checkoutKeys();
    expect(typeof key).toBe('string');
    expect(key!.length).toBeGreaterThan(10);
  });

  it('a dropped connection shows the honest "we don\'t know" message, distinct from a server-told refusal, and lets the customer try again', async () => {
    checkoutImpl.current = () => Promise.reject(new TypeError('Failed to fetch'));
    mount();
    await flush();
    await clickPlaceWithoutPaying();

    expect(container!.textContent).toContain('We lost the connection before we could confirm this order.');
    expect(container!.textContent).not.toContain('Checkout failed');

    const button = Array.from(container!.querySelectorAll('button')).find(
      (b) => b.textContent === 'Place order without paying now',
    ) as HTMLButtonElement;
    expect(button.disabled).toBe(false);
  });

  it('reuses the SAME idempotency key on a resubmit after a dropped connection -- a retry is provably a retry, never a second order', async () => {
    checkoutImpl.current = () => Promise.reject(new TypeError('Failed to fetch'));
    mount();
    await flush();
    await clickPlaceWithoutPaying();
    const [firstKey] = checkoutKeys();
    expect(firstKey).toBeTruthy();

    checkoutImpl.current = null; // the resubmit succeeds
    await clickPlaceWithoutPaying();
    const [, secondKey] = checkoutKeys();

    expect(secondKey).toBe(firstKey);
    expect(router.push).toHaveBeenCalledWith('/orders/order_1?placed=1');
  });

  it('mints a NEW key once the submitted body actually changes -- a materially different order must never replay as the one before it', async () => {
    checkoutImpl.current = () => Promise.reject(new TypeError('Failed to fetch'));
    mount();
    await flush();
    await clickPlaceWithoutPaying();
    const [firstKey] = checkoutKeys();

    // Change the body between attempts: a note for the vendor.
    const notesInput = container!.querySelector('input[aria-label="Notes for Corner Store"]') as HTMLInputElement;
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!;
    await act(async () => {
      setter.call(notesInput, 'Leave at the gate please');
      notesInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    checkoutImpl.current = null;
    await clickPlaceWithoutPaying();
    const [, secondKey] = checkoutKeys();

    expect(secondKey).toBeTruthy();
    expect(secondKey).not.toBe(firstKey);
  });

  /**
   * The test requirement 5 asks for: this is the one that FAILS without the
   * fix. Before WS1-CHECKOUT-INTEGRITY, no idempotency key existed at all --
   * a reload mid-submit (nothing in sessionStorage, nothing durable in a
   * `useRef`) always produced a brand-new `crypto.randomUUID()` on the next
   * attempt, so a customer who reloaded while the first request was still in
   * flight and then resubmitted could book (and be charged for) the SAME
   * order twice. Simulated here by writing the attempt BEFORE the request
   * resolves (real `placeOrder` does this synchronously, before its first
   * `await`), then unmounting and mounting a FRESH page instance -- a fresh
   * component tree with none of the first instance's `useRef` state, exactly
   * what a real reload leaves behind, while sessionStorage (unlike a ref)
   * survives it.
   */
  it('a page reload mid-submit restores the SAME key from sessionStorage on the next attempt, never a fresh one', async () => {
    checkoutImpl.current = () => new Promise(() => {}); // never resolves -- still "in flight" at the moment of reload
    mount();
    await flush();
    await clickPlaceWithoutPaying();
    const [keyBeforeReload] = checkoutKeys();
    expect(keyBeforeReload).toBeTruthy();

    // Simulate the reload: tear down this instance entirely (its useRef is
    // gone with it) and mount a brand-new one. sessionStorage is the one
    // thing that survives.
    act(() => root!.unmount());
    container!.remove();
    apiPost.mockClear();
    checkoutImpl.current = null; // the resubmit after reload succeeds
    mount();
    await flush();
    await clickPlaceWithoutPaying();

    const [keyAfterReload] = checkoutKeys();
    expect(keyAfterReload).toBe(keyBeforeReload);
    expect(router.push).toHaveBeenCalledWith('/orders/order_1?placed=1');
  });

  it('navigates to the ?replayed=1 variant, never ?placed=1, when the server reports this order as a replay', async () => {
    checkoutImpl.current = () => Promise.resolve({ id: 'order_1', replayed: true });
    mount();
    await flush();
    await clickPlaceWithoutPaying();

    // `router.push` is a stable, module-level mock shared across this whole
    // file's tests (see its own comment above) -- its call history is NOT
    // reset between tests, so this checks the LAST call, not "was ever
    // called with", which would wrongly see an earlier test's own ?placed=1.
    expect(router.push).toHaveBeenLastCalledWith('/orders/order_1?replayed=1');
  });
});
