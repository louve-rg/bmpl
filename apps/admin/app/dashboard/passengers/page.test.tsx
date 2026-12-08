// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import PassengersPage from './page';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/**
 * BMPL-274/276 shape: every write control across the passengers console's
 * three moderation tabs (Providers, Departures, Bookings — BMPL-269's own
 * scoping of this file) is gated on passengers.moderate, fetched once at the
 * top-level page. Each tab is exercised by clicking into it, same as an
 * operator would.
 */

const PROVIDER = {
  id: 'prov_1',
  userId: 'user_1',
  businessName: 'Cayo Shuttle Co',
  contactName: 'Ana Cruz',
  accountEmail: 'ana@cayoshuttle.example',
  contactEmail: null,
  contactPhone: '610-1234',
  district: 'CAYO',
  city: 'San Ignacio',
  operatingLicenceNumber: 'OL-99',
  operatingLicenceExpiry: null,
  operatingLicenceExpiryStatus: null,
  roleStatus: 'APPROVED' as const,
  isActive: true,
  isTest: false,
  vehicleCount: 3,
  approvedVehicles: 2,
  driverCount: 2,
};

const TRIP = {
  id: 'trip_1',
  reference: 'TRP-1001',
  kind: 'SCHEDULED_ROUTE',
  status: 'SCHEDULED',
  isTest: false,
  routeName: 'San Ignacio — Belize City',
  providerName: 'Cayo Shuttle Co',
  scheduledDepartureAt: new Date().toISOString(),
  scheduledArrivalAt: null,
  cancelledAt: null,
  cancellationReason: null,
};

const BOOKING = {
  id: 'book_1',
  reference: 'BK-2001',
  status: 'REQUESTED' as const,
  seats: 2,
  isTest: false,
  tripId: 'trip_1',
  tripReference: 'TRP-1001',
  tripStatus: 'SCHEDULED',
  scheduledDepartureAt: new Date().toISOString(),
  routeName: 'San Ignacio — Belize City',
  from: 'San Ignacio',
  to: 'Belize City',
  passengerName: 'Jordan Reyes',
  confirmedAt: null,
  completedAt: null,
  cancelledAt: null,
  cancelledBy: null,
  cancellationReason: null,
  createdAt: new Date().toISOString(),
};

let root: Root | null = null;
let container: HTMLDivElement | null = null;

const AFFILIATION = {
  id: 'aff_1',
  providerProfileId: 'prov_1',
  driverProfileId: 'driver_1',
  initiatedBy: 'PROVIDER' as const,
  status: 'ACCEPTED' as const,
  message: null,
  isTest: false,
  acceptedAt: new Date().toISOString(),
  endedAt: null,
  endedBy: null,
  createdAt: new Date().toISOString(),
  driver: { id: 'driver_1', displayName: 'Alex Fleet', homeDistrict: 'CAYO', availability: 'ONLINE', isActive: true },
  provider: { id: 'prov_1', businessName: 'Cayo Shuttle Co', district: 'CAYO', isActive: true },
};

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

/**
 * MDF-554: the bookings fixture is the real envelope
 * (`{rows, total, page, pageSize}`) now, not the bare array the API sent
 * before Pam's MDF-553 pagination change -- a fixture that still blesses the
 * old shape is worse than no fixture (god's ruling, same lesson as the
 * admin booking-detail defect this same inventory already surfaced once).
 */
type Call = { method: string; url: string; body?: unknown };

function stubFetch(adminPermissions: string[], bookingsTotal = 1, writes: Record<string, Response> = {}) {
  const calls: Call[] = [];
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? 'GET').toUpperCase();
    calls.push({ method, url, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    if (url.includes('/api/me')) return jsonResponse(200, { adminPermissions });
    if (url.includes('/api/admin/passengers/drivers')) return jsonResponse(200, []);
    if (url.includes('/api/admin/passengers/providers')) return jsonResponse(200, [PROVIDER]);
    if (url.includes('/api/admin/passengers/affiliations')) return jsonResponse(200, [AFFILIATION]);
    if (url.includes('/api/admin/passengers/trips')) return jsonResponse(200, [TRIP]);
    if (method === 'POST') {
      const key = url.replace(/^.*\/api/, '');
      if (writes[key]) return writes[key]!;
      return jsonResponse(200, {});
    }
    if (url.includes('/api/admin/passengers/bookings')) {
      const params = new URL(url, 'http://localhost').searchParams;
      const page = Number(params.get('page') ?? '1');
      return jsonResponse(200, { rows: page === 1 ? [BOOKING] : [], total: bookingsTotal, page, pageSize: 20 });
    }
    return jsonResponse(404, { message: 'not mocked: ' + url });
  });
  vi.stubGlobal('fetch', fetchMock);
  return { fetchMock, calls };
}

async function mountOnTab(label: string) {
  document.body.innerHTML = '<div id="root"></div>';
  container = document.getElementById('root') as HTMLDivElement;
  root = createRoot(container);
  await act(async () => {
    root!.render(<PassengersPage />);
  });
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });

  const tabs = Array.from(document.body.querySelectorAll('button')).filter((b) => b.textContent?.trim() === label);
  if (tabs.length === 0) throw new Error(`${label} tab not found`);
  await act(async () => {
    (tabs[0] as HTMLButtonElement).click();
  });
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
}

function buttonTexts(): string[] {
  return Array.from(document.body.querySelectorAll('button')).map((b) => b.textContent?.trim() ?? '');
}

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  document.body.innerHTML = '';
  root = null;
  container = null;
  vi.unstubAllGlobals();
});

describe('PassengersPage — write affordances gated on passengers.moderate (BMPL-274)', () => {
  it('a passengers.read-only reader sees no write affordance on any moderation tab', async () => {
    stubFetch(['passengers.read']);

    await mountOnTab('Providers');
    let texts = buttonTexts();
    expect(texts.some((t) => t === 'Make simulation' || t === 'Make real')).toBe(false);
    expect(document.body.querySelectorAll('button[disabled]').length).toBe(0);
    expect(document.body.textContent).toMatch(/Cayo Shuttle Co/);

    await mountOnTab('Departures');
    texts = buttonTexts();
    expect(texts.some((t) => t.includes('Assign driver'))).toBe(false);
    expect(document.body.querySelectorAll('button[disabled]').length).toBe(0);
    expect(document.body.textContent).toMatch(/TRP-1001/);

    await mountOnTab('Bookings');
    texts = buttonTexts();
    expect(texts.some((t) => t === 'Confirm' || t === 'Cancel booking')).toBe(false);
    // Previous/Next are legitimately disabled here (one page of one row) --
    // that's pagination state (MDF-554), not a permission leak. The
    // invariant this asserts is about WRITE affordances only.
    const disabledNonNav = Array.from(document.body.querySelectorAll('button[disabled]')).filter(
      (b) => !['Previous', 'Next'].includes(b.textContent?.trim() ?? ''),
    );
    expect(disabledNonNav.length).toBe(0);
    expect(document.body.textContent).toMatch(/BK-2001/);
  });

  it('a passengers.moderate operator sees every write affordance on every moderation tab', async () => {
    stubFetch(['passengers.moderate']);

    await mountOnTab('Providers');
    expect(buttonTexts()).toContain('Make simulation');

    await mountOnTab('Departures');
    expect(buttonTexts().some((t) => t.includes('Assign driver'))).toBe(true);

    await mountOnTab('Bookings');
    let texts = buttonTexts();
    expect(texts).toContain('Confirm');
    expect(texts).toContain('Cancel booking');
  });

  it('route/departure authoring controls follow the same gate', async () => {
    stubFetch(['passengers.read']);
    await mountOnTab('Departures');
    expect(buttonTexts().some((t) => t.includes('Cancel departure'))).toBe(false);
    await mountOnTab('Routes');
    expect(document.body.textContent).not.toMatch(/New route/);

    stubFetch(['passengers.moderate']);
    await mountOnTab('Departures');
    expect(buttonTexts().some((t) => t.includes('Cancel departure'))).toBe(true);
    await mountOnTab('Routes');
    expect(Array.from(document.body.querySelectorAll('a')).some((a) => a.getAttribute('href') === '/dashboard/passengers/routes/new')).toBe(true);
  });
});

describe('PassengersPage — Bookings tab links to the booking detail route (MDF-549)', () => {
  it('every row links to /dashboard/passengers/bookings/:id, unconditionally of moderation rights', async () => {
    stubFetch(['passengers.read']);
    await mountOnTab('Bookings');

    const link = Array.from(document.body.querySelectorAll('a')).find(
      (a) => a.getAttribute('href') === '/dashboard/passengers/bookings/book_1',
    );
    expect(link).not.toBeUndefined();
    expect(link!.textContent?.trim()).toBe('View →');
  });
});

describe('PassengersPage — Bookings tab reads the paginated envelope (MDF-554)', () => {
  it('shows the total and fetches the next page on "Next"', async () => {
    const { fetchMock } = stubFetch(['passengers.read'], 25);
    await mountOnTab('Bookings');

    expect(document.body.textContent).toMatch(/Showing 1–20 of 25/);
    const next = Array.from(document.body.querySelectorAll('button')).find((b) => b.textContent?.trim() === 'Next');
    const prev = Array.from(document.body.querySelectorAll('button')).find((b) => b.textContent?.trim() === 'Previous');
    expect(next).not.toBeUndefined();
    expect(next!.hasAttribute('disabled')).toBe(false);
    expect(prev!.hasAttribute('disabled')).toBe(true);

    await act(async () => {
      next!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });

    expect(fetchMock.mock.calls.some((c) => String(c[0]).includes('page=2'))).toBe(true);
  });

  it('reads tolerantly when the API still returns a bare array (deploy-window: API and admin do not deploy atomically)', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/api/me')) return jsonResponse(200, { adminPermissions: ['passengers.read'] });
        if (url.includes('/api/admin/passengers/drivers')) return jsonResponse(200, []);
        if (url.includes('/api/admin/passengers/providers')) return jsonResponse(200, []);
        if (url.includes('/api/admin/passengers/trips')) return jsonResponse(200, []);
        if (url.includes('/api/admin/passengers/bookings')) return jsonResponse(200, [BOOKING]);
        return jsonResponse(404, { message: 'not mocked: ' + url });
      }),
    );
    await mountOnTab('Bookings');

    expect(document.body.textContent).toMatch(/BK-2001/);
    expect(document.body.textContent).toMatch(/Showing 1–1 of 1/);
  });
});

describe('PassengersPage — Affiliations tab (MDF-554)', () => {
  it('shows who is affiliated with whom, with no accept/decline/end control even for a moderator', async () => {
    stubFetch(['passengers.moderate']);
    await mountOnTab('Affiliations');

    expect(document.body.textContent).toMatch(/Alex Fleet/);
    expect(document.body.textContent).toMatch(/Cayo Shuttle Co/);
    expect(document.body.textContent).toMatch(/accepted/i);
    const texts = buttonTexts();
    expect(texts.some((t) => ['Accept', 'Approve', 'Decline', 'Withdraw invitation', 'Remove', 'End'].includes(t))).toBe(false);
  });
});

function dialog() {
  return document.body.querySelector('[role="alertdialog"]') as HTMLElement | null;
}
function dialogBtn(label: string) {
  return Array.from(dialog()!.querySelectorAll('button')).find((b) => b.textContent === label)!;
}

/**
 * MDF sprint — "Cancel booking" used `window.prompt()` with no separate
 * confirm step: dismissing the native prompt and leaving it blank looked
 * identical. Converted to the shared ConfirmDialog, same as the rest of
 * passenger transportation. "Confirm" is untouched -- not a cancellation.
 */
describe('PassengersPage — Bookings tab cancel pop-up', () => {
  it('clicking "Cancel booking" opens the pop-up without posting', async () => {
    const { calls } = stubFetch(['passengers.moderate']);
    await mountOnTab('Bookings');

    const trigger = Array.from(document.body.querySelectorAll('button')).find((b) => b.textContent?.trim() === 'Cancel booking')!;
    await act(async () => trigger.click());

    expect(dialog()).not.toBeNull();
    expect(calls.some((c) => c.method === 'POST')).toBe(false);
  });

  it('dismissing with "Keep booking" never posts', async () => {
    const { calls } = stubFetch(['passengers.moderate']);
    await mountOnTab('Bookings');
    const trigger = Array.from(document.body.querySelectorAll('button')).find((b) => b.textContent?.trim() === 'Cancel booking')!;
    await act(async () => trigger.click());

    await act(async () => dialogBtn('No, keep it').click());

    expect(calls.some((c) => c.method === 'POST')).toBe(false);
    expect(dialog()).toBeNull();
  });

  it('confirming posts the cancel with the typed reason and closes the pop-up', async () => {
    const { calls } = stubFetch(['passengers.moderate']);
    await mountOnTab('Bookings');
    const trigger = Array.from(document.body.querySelectorAll('button')).find((b) => b.textContent?.trim() === 'Cancel booking')!;
    await act(async () => trigger.click());

    const textarea = dialog()!.querySelector('textarea')!;
    await act(async () => {
      const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
      set.call(textarea, 'Vehicle broke down');
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      dialogBtn('Yes, cancel this booking').click();
      await Promise.resolve();
      await Promise.resolve();
    });

    const post = calls.find((c) => c.method === 'POST');
    expect(post?.url).toMatch(/\/admin\/passengers\/bookings\/book_1\/cancel$/);
    expect(post?.body).toEqual({ reason: 'Vehicle broke down' });
    expect(dialog()).toBeNull();
  });

  it('a server refusal is shown inside the pop-up, which stays open', async () => {
    stubFetch(['passengers.moderate'], 1, {
      '/admin/passengers/bookings/book_1/cancel': jsonResponse(409, { message: 'This booking is already completed.' }),
    });
    await mountOnTab('Bookings');
    const trigger = Array.from(document.body.querySelectorAll('button')).find((b) => b.textContent?.trim() === 'Cancel booking')!;
    await act(async () => trigger.click());

    await act(async () => {
      dialogBtn('Yes, cancel this booking').click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(dialog()).not.toBeNull();
    expect(dialog()!.textContent).toContain('This booking is already completed.');
  });
});
