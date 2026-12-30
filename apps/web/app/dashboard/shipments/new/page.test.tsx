// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import NewShipmentPage from './page';
import type { ShippingHub } from '../../../../lib/shipping';

// react-dom's act() checks this flag; see checkout/page.test.tsx /
// LocationPicker.test.tsx for the same convention (no
// @testing-library/react dependency in this repo).
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const router = { push: vi.fn(), refresh: vi.fn() };
vi.mock('next/navigation', () => ({
  useRouter: () => router,
}));

// Only `quote` and `create` matter to these tests. Mocking lib/api (rather
// than lib/shipping/lib/wallet) reaches both in one place, because
// shippingApi/walletApi are thin wrappers over `api.get`/`api.post` -- and it
// also gives the address form's own real calls (geocode, saved addresses) a
// quiet, harmless default, the same approach checkout/page.test.tsx uses for
// /cart, /wallet and /checkout/delivery-quote.
const quoteMock = vi.fn();
const createMock = vi.fn();
quoteMock.mockResolvedValue({
  available: true,
  service: 'DOOR_TO_DOOR',
  serviceLabel: 'Door to door',
  serviceDescription: 'We collect and deliver.',
  totalMinor: 5000,
  transportMinutes: 60,
  explanation: 'Collected and delivered by road.',
  requestedDate: '2026-11-03',
  pricingIncomplete: false,
  pricingNote: null,
  legs: [{ sequence: 1, kind: 'DIRECT', mode: 'LAND', modeLabel: 'Road', description: 'Door to door by road', priceMinor: 5000, durationMinutes: 60 }],
});

const WALLET = { currency: 'BZD', availableMinor: 100000, onHoldMinor: 0, totalMinor: 100000, status: 'ACTIVE', exists: true };

function defaultApiGetImpl(path: string): Promise<ShippingHub[] | string[] | typeof WALLET | null> {
  if (path === '/shipping/hubs/mine') return Promise.resolve([]);
  if (path === '/shipping/modes/mine') return Promise.resolve(['LAND']);
  if (path === '/wallet') return Promise.resolve(WALLET);
  return Promise.resolve(null);
}
const apiGet = vi.fn(defaultApiGetImpl);
const apiPost = vi.fn((path: string, body?: unknown, headers?: Record<string, string>) => {
  if (path === '/shipping/quote') return quoteMock(body);
  if (path === '/shipping') return createMock(body, headers);
  return Promise.resolve(null);
});
// `errorMessage` kept real via `importOriginal` -- the embedded
// EndpointPicker/AddressField's own save catches import it from this same
// mocked module.
vi.mock('../../../../lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/api')>()),
  api: {
    get: (...args: [string]) => apiGet(...args),
    post: (...args: [string, unknown?, Record<string, string>?]) => apiPost(...args),
    patch: vi.fn(),
    del: vi.fn(),
    upload: vi.fn(),
  },
}));

// Real `leaflet` needs a real browser canvas/viewport jsdom does not
// provide -- same minimal fake as checkout/page.test.tsx. This page mounts
// two LocationPickers (origin + destination AddressField, both DOOR for the
// default DOOR_TO_DOOR service), never more than one of a pair expanded at
// once, same shape checkout's own single map already proved safe.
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
  // `mockReset` + reassign, not just `mockClear`: the wallet-shortfall test
  // below overrides this implementation for its one test, and must not
  // leak a short wallet into every test that mounts after it.
  apiGet.mockReset();
  apiGet.mockImplementation(defaultApiGetImpl);
  apiPost.mockClear();
  createMock.mockReset();
  router.push.mockClear();
  // The Case 3 fix mirrors the attempt key into real sessionStorage, which
  // (unlike the module's other mocked state) survives across tests in the
  // same jsdom instance unless cleared.
  sessionStorage.clear();
});

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

// Same shape as checkout/page.test.tsx's own waitForNoPulse: the real
// next/dynamic() loader and LocationPicker's own `import('leaflet')` both
// settle on a timer tick, not a plain microtask.
async function waitForNoPulse(el: HTMLElement, maxAttempts = 30) {
  for (let i = 0; i < maxAttempts; i++) {
    if (!el.innerHTML.includes('animate-pulse')) return;
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10));
    });
  }
}

function mount() {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(<NewShipmentPage />);
  });
}

// Same convention as components/shipping/AvailabilityWindows.test.tsx: the
// prototype's native setter bypasses React's own value-tracker, so the
// follow-up event is seen as a real change rather than swallowed as a no-op.
const nativeInputValueSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!;
const nativeSelectValueSetter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value')!.set!;

function setInputValue(input: HTMLInputElement, value: string) {
  act(() => {
    nativeInputValueSetter.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

function setSelectValue(select: HTMLSelectElement, value: string) {
  act(() => {
    nativeSelectValueSetter.call(select, value);
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

/**
 * Fills one endpoint's town + district -- enough for `quotable()` on the
 * default DOOR_TO_DOOR service, which needs both ends to have a town. The
 * fieldset is found by its `aria-label`, which FormCard sets to the heading
 * EndpointPicker passes it ("Collect from" / "Deliver to") -- the same
 * technique checkout/page.test.tsx uses to find AddressField's fieldset.
 */
function fillTownAndDistrict(root: HTMLElement, legend: string, city: string, district: string) {
  const fieldset = root.querySelector(`fieldset[aria-label="${legend}"]`);
  if (!fieldset) throw new Error(`no fieldset "${legend}"`);
  const cityInput = fieldset.querySelector<HTMLInputElement>('input[autocomplete="address-level2"]');
  if (!cityInput) throw new Error(`no city input under "${legend}"`);
  setInputValue(cityInput, city);
  const districtSelect = Array.from(fieldset.querySelectorAll('select')).find((s) => Array.from(s.options).some((o) => o.value === district));
  if (!districtSelect) throw new Error(`no district select under "${legend}"`);
  setSelectValue(districtSelect, district);
}

function fillAddressLine1(root: HTMLElement, legend: string, line1: string) {
  const fieldset = root.querySelector(`fieldset[aria-label="${legend}"]`);
  if (!fieldset) throw new Error(`no fieldset "${legend}"`);
  const input = fieldset.querySelector<HTMLInputElement>('input[autocomplete="address-line1"]');
  if (!input) throw new Error(`no address line 1 input under "${legend}"`);
  setInputValue(input, line1);
}

async function settleQuote() {
  // page.tsx debounces its quote request 400ms after the last form change.
  await act(async () => {
    await new Promise((r) => setTimeout(r, 450));
  });
  await flush();
}

function findBookButton(root: HTMLElement): HTMLButtonElement {
  const btn = Array.from(root.querySelectorAll('button')).find((b) => /book shipment/i.test(b.textContent ?? ''));
  if (!btn) throw new Error('book button not found');
  return btn;
}

/** Mounts and fills both endpoints, with no assertion on the resulting quote
 *  or button state -- the shared setup for every test below, including the
 *  ones that expect the button to stay disabled. */
async function fillBothEnds(): Promise<void> {
  mount();
  await flush();
  await waitForNoPulse(container!);
  fillTownAndDistrict(container!, 'Collect from', 'Belize City', 'BELIZE');
  fillTownAndDistrict(container!, 'Deliver to', 'San Ignacio', 'CAYO');
  await settleQuote();
}

/** `fillBothEnds`, then asserts the quote priced and the book button is
 *  enabled -- the shared setup the submit-guard/same-address tests below
 *  need before they can exercise the submit itself. */
async function fillAndQuote(): Promise<HTMLButtonElement> {
  await fillBothEnds();
  const book = findBookButton(container!);
  expect(book.disabled).toBe(false);
  return book;
}

/** The sticky bar's own outer element (StickyActionBar.tsx) -- `z-30` is
 *  unique to it in this page, so this is how a test proves a reason is
 *  co-located with the book button rather than merely present somewhere
 *  else on the page. */
function findStickyBar(root: HTMLElement): HTMLElement {
  const bar = root.querySelector<HTMLElement>('.z-30');
  if (!bar) throw new Error('sticky action bar not found');
  return bar;
}

describe('NewShipmentPage submit guard (BMPL, dropped-connection double-charge fix)', () => {
  it('a second click synchronously following the first does not issue a second create call -- the customer is not charged twice', async () => {
    createMock.mockResolvedValue({ reference: 'BML-TEST0001' });
    const book = await fillAndQuote();

    // Both dispatched inside the same act() callback, before React commits
    // the `booking` state update from the first click -- the exact race
    // `submitInFlight` (page.tsx) exists to close. The `disabled` attribute
    // has not updated yet either way at this point, so this genuinely
    // exercises the ref, not the DOM's own disabled-click suppression.
    await act(async () => {
      book.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      book.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush();

    expect(createMock).toHaveBeenCalledTimes(1);
  }, 10000);

  it('a create call that rejects with no HTTP status (a dropped connection) shows the connection-lost message, never the generic one', async () => {
    createMock.mockRejectedValue(new TypeError('Failed to fetch'));
    const book = await fillAndQuote();

    await act(async () => {
      book.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush();

    expect(container!.textContent).toContain('We lost the connection before we could confirm this booking');
    expect(container!.textContent).not.toContain('We could not book that shipment.');
  }, 10000);
});

/**
 * WEB-BOOKING-NO-IDEMPOTENCY-KEY (god, measured by Stanley 2026-11-23): the
 * API already proves same key + same body replays the original shipment
 * instead of booking a second one, and the same key with a different body
 * 409s -- but the web client sent no key at all, so a double-tap or a
 * resubmit after a dropped connection booked (and charged) twice. These
 * tests are the client half: the test that would FAIL on the old code is
 * the first one below (same attempt, same key); the second proves the
 * opposite failure mode (reusing one key forever) isn't introduced instead.
 */
describe('NewShipmentPage idempotency key (WEB-BOOKING-NO-IDEMPOTENCY-KEY)', () => {
  function idempotencyKeyOf(call: unknown[]): string | undefined {
    return (call[1] as Record<string, string> | undefined)?.['idempotency-key'];
  }

  it('reuses the SAME idempotency key when the same attempt is resubmitted after a failure', async () => {
    createMock.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    createMock.mockResolvedValueOnce({ reference: 'BML-TEST0006' });
    const book = await fillAndQuote();

    await act(async () => {
      book.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush();
    expect(container!.textContent).toContain('We lost the connection before we could confirm this booking');

    // Same button, same still-displayed quote, no form field touched --
    // exactly the "please do not submit again" resubmit the copy warns
    // against, and exactly what must stay safe.
    await act(async () => {
      book.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush();

    expect(createMock).toHaveBeenCalledTimes(2);
    const firstKey = idempotencyKeyOf(createMock.mock.calls[0]!);
    const secondKey = idempotencyKeyOf(createMock.mock.calls[1]!);
    expect(firstKey).toBeTruthy();
    expect(secondKey).toBe(firstKey);
  }, 10000);

  it('generates a NEW idempotency key once the booking itself changes, so a genuine second booking is never silently rejected', async () => {
    createMock.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    createMock.mockResolvedValueOnce({ reference: 'BML-TEST0007' });
    const book = await fillAndQuote();

    await act(async () => {
      book.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush();

    // A materially different booking -- not a resubmit of the one that just
    // failed -- must start a fresh attempt, never carry the old key forward.
    fillTownAndDistrict(container!, 'Deliver to', 'Orange Walk Town', 'ORANGE_WALK');
    await settleQuote();
    const rebook = findBookButton(container!);
    expect(rebook.disabled).toBe(false);
    await act(async () => {
      rebook.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush();

    expect(createMock).toHaveBeenCalledTimes(2);
    const firstKey = idempotencyKeyOf(createMock.mock.calls[0]!);
    const secondKey = idempotencyKeyOf(createMock.mock.calls[1]!);
    expect(firstKey).toBeTruthy();
    expect(secondKey).toBeTruthy();
    expect(secondKey).not.toBe(firstKey);
  }, 10000);
});

/**
 * WEB-BOOKING-NO-IDEMPOTENCY-KEY Case 3 (god, measured by Jim 2026-11-23): a
 * page reload ~30ms after clicking book wiped the `attemptKey` useRef before
 * the original request resolved server-side, so the next attempt minted a
 * fresh key and booked (and charged) a second time -- two real wallet debits
 * confirmed in the database. The fix mirrors the key into `sessionStorage`
 * together with a fingerprint of the `request` it was minted for. A reload
 * is simulated here the only way a unit test can: unmounting and remounting
 * the component without ever resolving the first `create` call, which is
 * exactly what a real navigation away does to in-flight React state while
 * leaving `sessionStorage` untouched.
 */
describe('NewShipmentPage idempotency key survives a reload (WEB-BOOKING-NO-IDEMPOTENCY-KEY, Case 3)', () => {
  function idempotencyKeyOf(call: unknown[]): string | undefined {
    return (call[1] as Record<string, string> | undefined)?.['idempotency-key'];
  }
  const STORAGE_KEY = 'bmpl:shipment-booking-attempt';

  function simulateReload() {
    act(() => root!.unmount());
    container!.remove();
    root = null;
    container = null;
  }

  it('restores the SAME idempotency key after a simulated reload, for the unchanged booking the stored key belongs to -- the case a bare useRef cannot survive', async () => {
    let settleFirstCreate: (v: { reference: string }) => void = () => {};
    createMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          settleFirstCreate = resolve;
        }),
    );
    const book = await fillAndQuote();

    await act(async () => {
      book.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush();
    expect(createMock).toHaveBeenCalledTimes(1);
    const firstKey = idempotencyKeyOf(createMock.mock.calls[0]!);
    expect(firstKey).toBeTruthy();

    // The reload interrupts the page before the server's response ever
    // arrives -- the real Case 3 shape. The never-resolved promise above is
    // deliberately left pending.
    simulateReload();

    createMock.mockResolvedValueOnce({ reference: 'BML-TEST0012' });
    // Same addresses, same service/mode/parcel/date defaults -- the identical
    // request, which is what makes the stored fingerprint still match.
    const rebook = await fillAndQuote();
    await act(async () => {
      rebook.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush();

    expect(createMock).toHaveBeenCalledTimes(2);
    const secondKey = idempotencyKeyOf(createMock.mock.calls[1]!);
    expect(secondKey).toBe(firstKey);
    settleFirstCreate({ reference: 'unused' });
  }, 10000);

  it('ignores a stored key whose fingerprint does not match the current request -- a reload across a CHANGED booking must still get a fresh key', async () => {
    sessionStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({ key: 'stale-key-from-a-different-booking', fingerprint: 'not-the-current-request' }),
    );
    createMock.mockResolvedValueOnce({ reference: 'BML-TEST0013' });
    const book = await fillAndQuote();

    await act(async () => {
      book.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush();

    expect(createMock).toHaveBeenCalledTimes(1);
    const key = idempotencyKeyOf(createMock.mock.calls[0]!);
    expect(key).toBeTruthy();
    expect(key).not.toBe('stale-key-from-a-different-booking');
  }, 10000);

  it('still books successfully, with a real key, when sessionStorage throws on every call (private browsing / blocked site data)', async () => {
    const originalDescriptor = Object.getOwnPropertyDescriptor(window, 'sessionStorage');
    const throwingStorage: Storage = {
      getItem: () => {
        throw new DOMException('blocked');
      },
      setItem: () => {
        throw new DOMException('blocked');
      },
      removeItem: () => {
        throw new DOMException('blocked');
      },
      clear: () => {},
      key: () => null,
      length: 0,
    };
    Object.defineProperty(window, 'sessionStorage', { value: throwingStorage, configurable: true });

    try {
      createMock.mockResolvedValueOnce({ reference: 'BML-TEST0014' });
      const book = await fillAndQuote();

      await act(async () => {
        book.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      });
      await flush();

      expect(createMock).toHaveBeenCalledTimes(1);
      expect(idempotencyKeyOf(createMock.mock.calls[0]!)).toBeTruthy();
      expect(router.push).toHaveBeenCalledWith('/dashboard/shipments/BML-TEST0014?booked=1');
    } finally {
      if (originalDescriptor) Object.defineProperty(window, 'sessionStorage', originalDescriptor);
    }
  }, 10000);
});

/** Fills both endpoints with the SAME door address -- the case `sameEndpoint`
 *  (page.tsx) exists to catch. Shared by all three tests below. */
async function fillAndQuoteWithSameAddress(): Promise<HTMLButtonElement> {
  mount();
  await flush();
  await waitForNoPulse(container!);
  fillTownAndDistrict(container!, 'Collect from', 'Belize City', 'BELIZE');
  fillTownAndDistrict(container!, 'Deliver to', 'Belize City', 'BELIZE');
  fillAddressLine1(container!, 'Collect from', '12 Freetown Road');
  fillAddressLine1(container!, 'Deliver to', '12 Freetown Road');
  await settleQuote();
  const book = findBookButton(container!);
  expect(book.disabled).toBe(false);
  return book;
}

describe('NewShipmentPage same-address confirmation (SHIPPING-E2E) -- a confirmation, never a block', () => {
  it('asks for confirmation when collection and delivery are the same door, and books it on confirm', async () => {
    createMock.mockResolvedValue({ reference: 'BML-TEST0002' });
    const book = await fillAndQuoteWithSameAddress();

    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true);
    await act(async () => {
      book.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush();

    expect(confirmSpy).toHaveBeenCalledWith(expect.stringContaining('same'));
    expect(createMock).toHaveBeenCalledTimes(1);
    confirmSpy.mockRestore();
  }, 10000);

  it('books nothing and makes no request when the customer declines the confirmation', async () => {
    const book = await fillAndQuoteWithSameAddress();

    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false);
    await act(async () => {
      book.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush();

    expect(createMock).not.toHaveBeenCalled();
    expect(router.push).not.toHaveBeenCalled();
    confirmSpy.mockRestore();
  }, 10000);

  it('never asks when collection and delivery are different addresses', async () => {
    createMock.mockResolvedValue({ reference: 'BML-TEST0003' });
    const book = await fillAndQuote();

    const confirmSpy = vi.spyOn(window, 'confirm');
    await act(async () => {
      book.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush();

    expect(confirmSpy).not.toHaveBeenCalled();
    expect(createMock).toHaveBeenCalledTimes(1);
    confirmSpy.mockRestore();
  }, 10000);
});

/**
 * MDF-559 (owner-reported, measured by Jim at 390x844): the button is in a
 * StickyActionBar pinned to the bottom of the viewport; every reason it can
 * be disabled sits up in the quote/review panel instead, which scrolls off
 * screen while the button stays reachable. These tests prove the fix: the
 * SAME existing sentence -- never a new one -- now also renders inside the
 * sticky bar itself, alongside the button, for every cause that can disable
 * it, including the one with no other explanation on the page at all (an
 * unavailable quote, where the affordability Alert cannot render because it
 * reads `quote.totalMinor` and `priced` is null).
 */
describe('NewShipmentPage sticky-bar blocking reason (MDF-559)', () => {
  it('restates the planner\'s own unavailable-quote message beside the disabled button -- the case with no OTHER explanation on the page at all', async () => {
    const message = 'There is no terminal serving BELIZE for collection.';
    quoteMock.mockResolvedValueOnce({
      available: false,
      reason: 'NO_ORIGIN_HUB',
      message,
      useLocalDelivery: false,
      requestedDate: '2026-11-03',
      dateUnavailable: false,
      nextAvailableDate: null,
    });
    await fillBothEnds();

    const book = findBookButton(container!);
    expect(book.disabled).toBe(true);
    expect(findStickyBar(container!).textContent).toContain(message);
  });

  it('restates the exact wallet-shortfall sentence beside the disabled button -- the same figures as the review panel, not a second wording', async () => {
    apiGet.mockImplementation((path: string) =>
      path === '/wallet' ? Promise.resolve({ ...WALLET, availableMinor: 100 }) : defaultApiGetImpl(path),
    );
    await fillBothEnds();

    const book = findBookButton(container!);
    expect(book.disabled).toBe(true);
    const bar = findStickyBar(container!);
    expect(bar.textContent).toContain('Insufficient wallet balance.');
    expect(bar.textContent).toContain('your available balance is BZ$1.00, so you are BZ$49.00 short');
    // The review panel states the identical figures -- proof the two share
    // one sentence builder rather than risking two different numbers.
    expect(container!.textContent?.match(/BZ\$49\.00 short/g)?.length).toBe(2);
  });

  it('restates the pricing-incomplete note beside the disabled button', async () => {
    quoteMock.mockResolvedValueOnce({
      available: true,
      service: 'DOOR_TO_DOOR',
      serviceLabel: 'Door to door',
      serviceDescription: 'We collect and deliver.',
      totalMinor: 5000,
      transportMinutes: 60,
      explanation: 'Collected and delivered by road.',
      requestedDate: '2026-11-03',
      pricingIncomplete: true,
      pricingNote: 'An operator has to set a rate for this leg.',
      legs: [{ sequence: 1, kind: 'DIRECT', mode: 'LAND', modeLabel: 'Road', description: 'Door to door by road', priceMinor: 5000, durationMinutes: 60 }],
    });
    await fillBothEnds();

    const book = findBookButton(container!);
    expect(book.disabled).toBe(true);
    expect(findStickyBar(container!).textContent).toContain('An operator has to set a rate for this leg.');
  });

  it('shows no blocking reason once the button is actually enabled', async () => {
    const book = await fillAndQuote();
    expect(findStickyBar(container!).textContent).not.toMatch(/insufficient|no terminal|operator has to set/i);
    void book;
  });

  /**
   * MDF-560 (owner, reproduced with a dropped pin and no typed town): a pin
   * is never allowed to imply the town or district (root CLAUDE.md §6,
   * `lib/address.ts`'s `isLocatable`/`addressGap`) -- so EndpointPicker's own
   * AddressField already asks for both in PIN mode, same as every other
   * mode. Leaving them blank is a real, correct block, not a defect. This
   * proves that block is now reachable from the sticky bar via the same
   * `!ready` reason the review panel never had its own copy of, rather than
   * the previous silence Jim measured for the balance/no-hub cases.
   */
  it('restates "tell us the town" beside the disabled button when neither endpoint has a town yet -- the pin-dropped-no-town case', async () => {
    mount();
    await flush();
    await waitForNoPulse(container!);

    const book = findBookButton(container!);
    expect(book.disabled).toBe(true);
    expect(findStickyBar(container!).textContent).toContain('Tell us the town at each end and we will price the whole journey.');
  });
});

/**
 * MDF-746: a hub destination carried no recipient email at all, so the
 * "collection ready" mail (sent to `destinationEmail`) was a silent no-op
 * for every parcel ending at a terminal. `toRequest()` (page.tsx) now
 * passes the optional email through on the non-door end, same shape as the
 * door end already does. One hub in `hubs` so the destination's hub
 * `<select>` has a real option to choose beyond the empty placeholder.
 */
describe('NewShipmentPage hub-destination recipient email (MDF-746)', () => {
  const HUB = {
    id: 'hub-1',
    code: 'BZE',
    name: 'Belize City Hub',
    type: 'TERMINAL',
    district: 'BELIZE',
    city: 'Belize City',
    address: null,
    latitude: null,
    longitude: null,
    modes: ['LAND'],
    instructions: null,
    hours: null,
  };

  function fieldByLabel(fieldset: Element, textMatch: RegExp): HTMLInputElement {
    const label = Array.from(fieldset.querySelectorAll('label')).find((l) =>
      textMatch.test(l.querySelector('span')?.textContent ?? ''),
    );
    if (!label) throw new Error(`no label matching ${textMatch}`);
    const input = label.querySelector('input');
    if (!input) throw new Error('no input under matching label');
    return input;
  }

  /** DOOR_TO_HUB: origin stays a door (sender's address), destination
   *  becomes a hub -- the exact shape the card describes ("Door to
   *  terminal"). Fills both, picks the hub, and settles the quote. */
  async function fillDoorToHub(): Promise<void> {
    apiGet.mockImplementation((path: string) => (path === '/shipping/hubs/mine' ? Promise.resolve([HUB]) : defaultApiGetImpl(path)));
    mount();
    await flush();
    await waitForNoPulse(container!);

    const serviceSelect = container!.querySelector<HTMLSelectElement>('#service-type')!;
    setSelectValue(serviceSelect, 'DOOR_TO_HUB');

    fillTownAndDistrict(container!, 'Collect from', 'Belize City', 'BELIZE');

    const destFieldset = container!.querySelector('fieldset[aria-label="Deliver to"]')!;
    const hubSelect = destFieldset.querySelector<HTMLSelectElement>('select')!;
    setSelectValue(hubSelect, HUB.id);
    setInputValue(fieldByLabel(destFieldset, /Recipient name/), 'Jane Doe');
    setInputValue(fieldByLabel(destFieldset, /Recipient phone/), '501-222-4444');

    await settleQuote();
  }

  it('sends the recipient email filled on a hub destination through to the API', async () => {
    createMock.mockResolvedValue({ reference: 'BML-TEST0004' });
    await fillDoorToHub();

    const destFieldset = container!.querySelector('fieldset[aria-label="Deliver to"]')!;
    setInputValue(fieldByLabel(destFieldset, /Recipient email/), 'recipient@example.com');

    const book = findBookButton(container!);
    expect(book.disabled).toBe(false);
    await act(async () => {
      book.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush();

    expect(createMock).toHaveBeenCalledTimes(1);
    const body = createMock.mock.calls[0]![0] as { destination: { email?: string } };
    expect(body.destination.email).toBe('recipient@example.com');
  }, 10000);

  it('omits the email entirely (never an empty string) when the sender leaves it blank -- booking a hub destination must still work with no email', async () => {
    createMock.mockResolvedValue({ reference: 'BML-TEST0005' });
    await fillDoorToHub();

    const book = findBookButton(container!);
    expect(book.disabled).toBe(false);
    await act(async () => {
      book.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush();

    expect(createMock).toHaveBeenCalledTimes(1);
    const body = createMock.mock.calls[0]![0] as { destination: { email?: string } };
    expect(body.destination.email).toBeUndefined();
  }, 10000);
});

/**
 * ROUTE-SAME-DISTRICT-DOOR-TO-HUB-REFUSED-AS-LOCAL-DELIVERY: Stanley booked
 * Door to terminal with both ends in Belize City and got the planner's
 * LOCAL_DELIVERY refusal twice over, plus "order through the marketplace and
 * choose delivery at checkout" -- advice for buying goods, pointing nowhere
 * for someone sending a parcel. The fix offers the applicable service type
 * (Door to door) as a one-click switch right there, rather than naming it
 * and leaving the customer to find the Service type dropdown unaided -- and
 * is worded so it never promises the booking will go through, since Door to
 * door can itself be blocked separately (an unconfigured courier fee).
 */
describe('NewShipmentPage same-town local-delivery hint (ROUTE-SAME-DISTRICT-DOOR-TO-HUB-REFUSED-AS-LOCAL-DELIVERY)', () => {
  const HUB = {
    id: 'hub-1',
    code: 'BZE',
    name: 'Belize City Hub',
    type: 'TERMINAL',
    district: 'BELIZE',
    city: 'Belize City',
    address: null,
    latitude: null,
    longitude: null,
    modes: ['LAND'],
    instructions: null,
    hours: null,
  };

  /** Door to terminal, both ends Belize City -- Stanley's exact repro --
   *  mocked straight to the LOCAL_DELIVERY refusal the planner gives for it. */
  async function fillDoorToHubSameTown(): Promise<void> {
    apiGet.mockImplementation((path: string) => (path === '/shipping/hubs/mine' ? Promise.resolve([HUB]) : defaultApiGetImpl(path)));
    mount();
    await flush();
    await waitForNoPulse(container!);

    const serviceSelect = container!.querySelector<HTMLSelectElement>('#service-type')!;
    setSelectValue(serviceSelect, 'DOOR_TO_HUB');
    fillTownAndDistrict(container!, 'Collect from', 'Belize City', 'BELIZE');
    const destFieldset = container!.querySelector('fieldset[aria-label="Deliver to"]')!;
    setSelectValue(destFieldset.querySelector<HTMLSelectElement>('select')!, HUB.id);

    quoteMock.mockResolvedValueOnce({
      available: false,
      reason: 'LOCAL_DELIVERY',
      message: 'Both ends are served by the same terminal, so this is a local delivery — no transport leg is needed.',
      useLocalDelivery: true,
      requestedDate: '2026-11-03',
      dateUnavailable: false,
      nextAvailableDate: null,
    });
    await settleQuote();
  }

  it('offers a one-click switch to Door to door instead of dead-end marketplace advice', async () => {
    await fillDoorToHubSameTown();

    expect(container!.textContent).not.toContain('order through the marketplace');
    expect(container!.textContent).toContain('Door to door is the service type for a run like this');
    const switchBtn = Array.from(container!.querySelectorAll('button')).find((b) => b.textContent === 'Switch to Door to door');
    expect(switchBtn).toBeTruthy();
  });

  it('words the hint as "see what it would cost", never as a promise the booking will go through', async () => {
    await fillDoorToHubSameTown();

    expect(container!.textContent).not.toMatch(/this will work|you can book|will complete/i);
    expect(container!.textContent).toContain('switch to see what it would cost');
  });

  it('clicking the switch actually changes the Service type and the destination field, not just names the option', async () => {
    await fillDoorToHubSameTown();
    const switchBtn = Array.from(container!.querySelectorAll('button')).find((b) => b.textContent === 'Switch to Door to door')!;

    await act(async () => {
      switchBtn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush();

    expect((container!.querySelector('#service-type') as HTMLSelectElement).value).toBe('DOOR_TO_DOOR');
    // Door to door needs a door address on both ends -- the now-stale hub
    // picker ("Choose a terminal") is gone, replaced by the address field
    // Door to door actually needs.
    const destFieldset = container!.querySelector('fieldset[aria-label="Deliver to"]')!;
    expect(destFieldset.textContent).not.toContain('Choose a terminal');
    expect(destFieldset.querySelector('input[autocomplete="address-level2"]')).not.toBeNull();
  });
});
