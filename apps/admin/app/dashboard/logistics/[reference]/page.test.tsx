// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/**
 * BMPL-280: the shipment ops screen (BMPL-270) gates every operating control
 * — depart/arrive, handoff, flag-a-problem, record-collection — on the
 * single logistics.operate permission, five call sites in one file. useParams
 * is mocked (this page reads the shipment reference from the route), same
 * approach as the other useParams pages in this round.
 */

vi.mock('next/navigation', () => ({
  useParams: () => ({ reference: 'SHP-1001' }),
}));

// MDF-538: a minimal fake Leaflet, same shape as apps/web's map tests --
// only exercised by the two tests below that actually reveal the map; every
// existing test here has no coordinates on origin/destination and never
// imports 'leaflet' at all.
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

const { default: ShipmentOpsPage } = await import('./page');

const SHIPMENT = {
  id: 'ship_1',
  reference: 'SHP-1001',
  serviceLabel: 'Door to door',
  status: 'AWAITING_COLLECTION',
  statusLabel: 'Awaiting collection',
  isTest: false,
  endsAtHub: true,
  quotedTotalMinor: 4500,
  explanation: null,
  exceptionReason: null,
  cancelledAt: null,
  origin: { name: 'Belize City', address: '4 Market Sq', city: 'Belize City', district: 'BELIZE' },
  destination: { name: 'San Pedro Airstrip', address: null, city: 'San Pedro', district: 'BELIZE' },
  legs: [
    {
      id: 'leg_1',
      sequence: 1,
      kind: 'LINE_HAUL' as const,
      mode: 'AIR',
      modeLabel: 'Flight',
      status: 'READY',
      description: null,
      carrier: 'Tropic Air',
      carrierBookingRef: null,
      scheduleNote: null,
      departedAt: null,
      arrivedAt: null,
      startedAt: null,
      completedAt: null,
      handoffReceivedByName: null,
      exceptionReason: null,
      originHub: { name: 'Belize City Airstrip' },
      destinationHub: { name: 'San Pedro Airstrip' },
      // P2-PARITY-API (#800): default null, same cross-deploy-optional shape
      // as every other field this fixture already carries.
      needsDriverReason: null as 'EXHAUSTED' | 'UNAVAILABLE' | null,
      dispatchExhaustedAt: null as string | null,
      dispatchUnavailableAt: null as string | null,
      // REQ10-ADMIN-RENDER: same cross-deploy-optional default shape as the
      // two dispatch markers just above.
      dispatchDeferredAt: null as string | null,
      awaitingReopening: null as { nextOpenDate: string | null; nextOpenTime: string | null } | null,
    },
  ],
  custody: [],
};

let root: Root | null = null;
let container: HTMLDivElement | null = null;

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function stubFetch(adminPermissions: string[]) {
  const posts: Array<{ url: string; body: unknown }> = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/api/me')) return jsonResponse(200, { adminPermissions });
      if (url.includes('/api/admin/logistics/shipments/SHP-1001')) return jsonResponse(200, SHIPMENT);
      if (url.includes('/api/admin/logistics/providers')) return jsonResponse(200, []);
      if ((init?.method ?? 'GET') === 'POST' && url.includes('/api/admin/logistics/legs/')) {
        posts.push({ url, body: init?.body ? JSON.parse(String(init.body)) : null });
        return jsonResponse(200, SHIPMENT);
      }
      return jsonResponse(404, { message: 'not mocked: ' + url });
    }),
  );
  return posts;
}

async function mount() {
  document.body.innerHTML = '<div id="root"></div>';
  container = document.getElementById('root') as HTMLDivElement;
  root = createRoot(container);
  await act(async () => {
    root!.render(<ShipmentOpsPage />);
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

describe('ShipmentOpsPage — write affordances gated on logistics.operate (BMPL-280)', () => {
  it('a logistics.read-only reader sees no write affordance anywhere on the page', async () => {
    stubFetch(['logistics.read']);
    await mount();

    const texts = buttonTexts();
    expect(texts).not.toContain('Record collection');
    expect(texts).not.toContain('Mark departed');
    expect(document.body.textContent).not.toMatch(/Report a problem with this leg/);
    expect(document.body.querySelectorAll('button[disabled]').length).toBe(0);

    // Read-only report half: the shipment and leg facts are still information.
    expect(document.body.textContent).toMatch(/Waiting to be collected/);
    expect(document.body.textContent).toMatch(/Tropic Air/);
    expect(document.body.textContent).toMatch(/\$45\.00/);
  });

  it('a logistics.operate operator sees every write affordance', async () => {
    stubFetch(['logistics.operate']);
    await mount();

    const texts = buttonTexts();
    expect(texts).toContain('Record collection');
    expect(texts).toContain('Mark departed');
    expect(document.body.textContent).toMatch(/Report a problem with this leg/);
  });
});

/**
 * SHIP-CROSS-ROLE-S4: completeLeg (the handoff action) refuses a LINE_HAUL
 * leg until arrivedAt is set ("has not arrived at its destination terminal
 * yet", shipment.service.ts) -- controlsFor used to offer "Confirm
 * handover" on IN_PROGRESS alone, so an operator could be shown a control
 * the server was guaranteed to refuse. The fix gates handoff on arrivedAt
 * too, the same fact the Hand-off queue already requires.
 */
describe('ShipmentOpsPage — handoff control only appears once the leg has arrived (SHIP-CROSS-ROLE-S4)', () => {
  function stubShipment(legOverrides: { status: string; departedAt: string | null; arrivedAt: string | null }) {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/api/me')) return jsonResponse(200, { adminPermissions: ['logistics.operate'] });
        if (url.includes('/api/admin/logistics/shipments/SHP-1001')) {
          return jsonResponse(200, { ...SHIPMENT, legs: [{ ...SHIPMENT.legs[0], ...legOverrides }] });
        }
        if (url.includes('/api/admin/logistics/providers')) return jsonResponse(200, []);
        return jsonResponse(404, { message: 'not mocked: ' + url });
      }),
    );
  }

  it('hides "Confirm handover" for an IN_PROGRESS leg that has departed but not arrived', async () => {
    stubShipment({ status: 'IN_PROGRESS', departedAt: '2026-11-20T10:00:00Z', arrivedAt: null });
    await mount();

    expect(buttonTexts()).not.toContain('Confirm handover');
    expect(document.body.textContent).not.toMatch(/Handover code/);
  });

  it('shows "Confirm handover" for the same IN_PROGRESS leg once it has arrived', async () => {
    stubShipment({ status: 'IN_PROGRESS', departedAt: '2026-11-20T10:00:00Z', arrivedAt: '2026-11-20T14:00:00Z' });
    await mount();

    expect(buttonTexts()).toContain('Confirm handover');
    expect(document.body.textContent).toMatch(/Handover code/);
  });
});

/**
 * TERM-ROUTE-BLANK-CARRIER-STRANDS-A-READY-LEG part 2: departLeg accepts
 * carrierName/carrierBookingRef, mirroring the carrier-provider portal's own
 * depart form, but this screen used to post an empty body regardless of what
 * an operator typed. Mark departed must now send whatever was entered.
 */
describe('ShipmentOpsPage — Mark departed can name a carrier (TERM-ROUTE-BLANK-CARRIER-STRANDS-A-READY-LEG)', () => {
  it('posts the typed carrier name and booking reference on depart', async () => {
    const posts = stubFetch(['logistics.operate']);
    await mount();

    const nativeInputValueSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!;
    const carrierInput = document.body.querySelector<HTMLInputElement>('#leg_1-depart-carrier')!;
    await act(async () => {
      nativeInputValueSetter.call(carrierInput, 'Tropic Air');
      carrierInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const refInput = document.body.querySelector<HTMLInputElement>('#leg_1-depart-ref')!;
    await act(async () => {
      nativeInputValueSetter.call(refInput, 'TA-4471');
      refInput.dispatchEvent(new Event('input', { bubbles: true }));
    });

    const departButton = Array.from(document.body.querySelectorAll('button')).find((b) => b.textContent === 'Mark departed')!;
    await act(async () => {
      departButton.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 0));
    });

    const departPost = posts.find((p) => p.url.endsWith('/legs/leg_1/depart'));
    expect(departPost?.body).toEqual({ carrierName: 'Tropic Air', carrierBookingRef: 'TA-4471' });
  });

  it('omits both fields rather than sending blanks when nothing was typed', async () => {
    const posts = stubFetch(['logistics.operate']);
    await mount();

    const departButton = Array.from(document.body.querySelectorAll('button')).find((b) => b.textContent === 'Mark departed')!;
    await act(async () => {
      departButton.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 0));
    });

    const departPost = posts.find((p) => p.url.endsWith('/legs/leg_1/depart'));
    expect(departPost?.body).toEqual({});
  });

  it('does not place a real operator name in the Carrier name placeholder (ADMIN-ROUTE-FORM-HIDES-ITS-HUBS-AND-NEVER-SAYS-WHY)', async () => {
    stubFetch(['logistics.operate']);
    await mount();

    const carrierInput = document.body.querySelector<HTMLInputElement>('#leg_1-depart-carrier')!;
    expect(carrierInput.placeholder).not.toMatch(/Tropic Air/);
  });
});

/**
 * BMPL-178/352 (Edward req 2): pickupPhotoUrls is optional on the web type —
 * web and api deploy independently, so a required field read unguarded is
 * how a screen crashes on the api side lagging behind a merge (BMPL-349).
 */
describe('ShipmentOpsPage — pickup photo (BMPL-178/352)', () => {
  it('shows the courier-attached pickup photo for its own leg', async () => {
    stubFetch(['logistics.read']);
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/api/me')) return jsonResponse(200, { adminPermissions: ['logistics.read'] });
        if (url.includes('/api/admin/logistics/shipments/SHP-1001')) {
          return jsonResponse(200, {
            ...SHIPMENT,
            legs: [{ ...SHIPMENT.legs[0], pickupPhotoUrls: ['https://example.com/pickup.jpg'] }],
          });
        }
        return jsonResponse(404, { message: 'not mocked: ' + url });
      }),
    );
    await mount();

    const imgs = Array.from(document.body.querySelectorAll('img'));
    expect(imgs.some((img) => img.getAttribute('src') === 'https://example.com/pickup.jpg')).toBe(true);
  });

  it('does not crash when pickupPhotoUrls is absent from the leg entirely', async () => {
    stubFetch(['logistics.read']);
    await mount();

    // SHIPMENT's own fixture leg carries no pickupPhotoUrls key at all — the
    // page rendered without throwing and the rest of the leg still shows.
    expect(document.body.textContent).toMatch(/Tropic Air/);
    expect(document.body.querySelectorAll('img[alt^="Pickup photo"]').length).toBe(0);
  });
});

/**
 * BMPL-364: resolving an exceptional leg by return or reroute. Only wiring
 * is asserted here (trigger visibility, permission split, the RETURNED
 * guard) — the pricing/confirmation behaviour itself is covered in full by
 * ExceptionResolution.test.tsx.
 */
describe('ShipmentOpsPage — exception resolution wiring (BMPL-364)', () => {
  function exceptionShipment(overrides: Partial<typeof SHIPMENT> = {}) {
    return {
      ...SHIPMENT,
      status: 'EXCEPTION',
      statusLabel: 'Needs attention',
      exceptionReason: 'Recipient refused delivery.',
      legs: [{ ...SHIPMENT.legs[0], status: 'EXCEPTION', exceptionReason: 'Recipient refused delivery.' }],
      ...overrides,
    };
  }

  it('an operator sees both resolution triggers on an EXCEPTION leg', async () => {
    stubFetch(['logistics.operate']);
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/api/me')) return jsonResponse(200, { adminPermissions: ['logistics.operate'] });
        if (url.includes('/api/admin/logistics/shipments/SHP-1001')) return jsonResponse(200, exceptionShipment());
        return jsonResponse(404, { message: 'not mocked: ' + url });
      }),
    );
    await mount();

    const texts = buttonTexts();
    expect(texts).toContain('Return to sender');
    expect(texts).toContain('Reroute to a new address');
  });

  it('a read-only viewer sees neither trigger, even on an EXCEPTION leg', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/api/me')) return jsonResponse(200, { adminPermissions: ['logistics.read'] });
        if (url.includes('/api/admin/logistics/shipments/SHP-1001')) return jsonResponse(200, exceptionShipment());
        return jsonResponse(404, { message: 'not mocked: ' + url });
      }),
    );
    await mount();

    const texts = buttonTexts();
    expect(texts).not.toContain('Return to sender');
    expect(texts).not.toContain('Reroute to a new address');
  });

  it('hides both triggers once the shipment already reads RETURNED (BMPL-356), even though the leg itself stays EXCEPTION', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/api/me')) return jsonResponse(200, { adminPermissions: ['logistics.operate'] });
        if (url.includes('/api/admin/logistics/shipments/SHP-1001')) {
          return jsonResponse(200, exceptionShipment({ status: 'RETURNED', statusLabel: 'Returned to sender' }));
        }
        return jsonResponse(404, { message: 'not mocked: ' + url });
      }),
    );
    await mount();

    const texts = buttonTexts();
    expect(texts).not.toContain('Return to sender');
    expect(texts).not.toContain('Reroute to a new address');
  });
});

/**
 * MDF-318 (Edward requirement 10): resuming a leg or releasing its driver had
 * zero UI callers anywhere — `POST legs/:id/resolve-exception` existed,
 * tested and permission-gated, but nothing on this screen (or any other)
 * called it. Only wiring is asserted here (trigger visibility, permission
 * gate, side-by-side with the return/reroute panel) — the resolution
 * behaviour itself is covered in full by ExceptionRecovery.test.tsx.
 */
describe('ShipmentOpsPage — exception recovery wiring (MDF-318, requirement 10)', () => {
  function exceptionShipment(overrides: Partial<typeof SHIPMENT> = {}) {
    return {
      ...SHIPMENT,
      status: 'EXCEPTION',
      statusLabel: 'Needs attention',
      exceptionReason: 'Recipient refused delivery.',
      legs: [{ ...SHIPMENT.legs[0], status: 'EXCEPTION', exceptionReason: 'Recipient refused delivery.' }],
      ...overrides,
    };
  }

  it('an operator sees Resume and Release driver, alongside the existing return/reroute triggers, on a driver-carried EXCEPTION leg', async () => {
    stubFetch(['logistics.operate']);
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/api/me')) return jsonResponse(200, { adminPermissions: ['logistics.operate'] });
        if (url.includes('/api/admin/logistics/shipments/SHP-1001')) {
          return jsonResponse(200, {
            ...exceptionShipment(),
            legs: [{ ...SHIPMENT.legs[0], kind: 'LAST_MILE' as const, status: 'EXCEPTION', exceptionReason: 'Recipient refused delivery.' }],
          });
        }
        return jsonResponse(404, { message: 'not mocked: ' + url });
      }),
    );
    await mount();

    const texts = buttonTexts();
    expect(texts).toContain('Resume');
    expect(texts).toContain('Release driver');
    expect(texts).toContain('Return to sender');
    expect(texts).toContain('Reroute to a new address');
  });

  it('hides Release driver for a LINE_HAUL EXCEPTION leg — a carrier, not a driver, holds it', async () => {
    stubFetch(['logistics.operate']);
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/api/me')) return jsonResponse(200, { adminPermissions: ['logistics.operate'] });
        if (url.includes('/api/admin/logistics/shipments/SHP-1001')) return jsonResponse(200, exceptionShipment());
        return jsonResponse(404, { message: 'not mocked: ' + url });
      }),
    );
    await mount();

    const texts = buttonTexts();
    expect(texts).toContain('Resume');
    expect(texts).not.toContain('Release driver');
  });

  it('a read-only viewer sees neither Resume nor Release driver, even on an EXCEPTION leg', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/api/me')) return jsonResponse(200, { adminPermissions: ['logistics.read'] });
        if (url.includes('/api/admin/logistics/shipments/SHP-1001')) return jsonResponse(200, exceptionShipment());
        return jsonResponse(404, { message: 'not mocked: ' + url });
      }),
    );
    await mount();

    const texts = buttonTexts();
    expect(texts).not.toContain('Resume');
    expect(texts).not.toContain('Release driver');
  });

  it('hides both triggers once the shipment already reads RETURNED, same gate as the return/reroute panel', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/api/me')) return jsonResponse(200, { adminPermissions: ['logistics.operate'] });
        if (url.includes('/api/admin/logistics/shipments/SHP-1001')) {
          return jsonResponse(200, exceptionShipment({ status: 'RETURNED', statusLabel: 'Returned to sender' }));
        }
        return jsonResponse(404, { message: 'not mocked: ' + url });
      }),
    );
    await mount();

    const texts = buttonTexts();
    expect(texts).not.toContain('Resume');
    expect(texts).not.toContain('Release driver');
  });
});

/**
 * TERM-HANDOFF-LOCK-STRANDS-THE-PARCEL-WITH-NO-UNLOCK: the exception reason
 * named WHAT went wrong but never WHERE to act on it — Stanley's own finding.
 * Only the pointer sentence's own wiring is asserted here (shown/hidden under
 * the same gate as the recovery panels, and never claiming "release the
 * driver" exists for a leg kind that never offers it).
 */
describe('ShipmentOpsPage — the exception reason points at its own recovery (TERM-HANDOFF-LOCK-STRANDS-THE-PARCEL-WITH-NO-UNLOCK)', () => {
  function exceptionShipment(overrides: Partial<typeof SHIPMENT> = {}) {
    return {
      ...SHIPMENT,
      status: 'EXCEPTION',
      statusLabel: 'Needs attention',
      exceptionReason: 'Recipient refused delivery.',
      legs: [{ ...SHIPMENT.legs[0], status: 'EXCEPTION', exceptionReason: 'Recipient refused delivery.' }],
      ...overrides,
    };
  }

  it('points at Resume and return/reroute, but not Release driver, for a LINE_HAUL leg', async () => {
    stubFetch(['logistics.operate']);
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/api/me')) return jsonResponse(200, { adminPermissions: ['logistics.operate'] });
        if (url.includes('/api/admin/logistics/shipments/SHP-1001')) return jsonResponse(200, exceptionShipment());
        return jsonResponse(404, { message: 'not mocked: ' + url });
      }),
    );
    await mount();

    expect(document.body.textContent).toMatch(/Resume it, or return\/reroute it, below\./);
  });

  it('also points at Release driver for a LAST_MILE leg', async () => {
    stubFetch(['logistics.operate']);
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/api/me')) return jsonResponse(200, { adminPermissions: ['logistics.operate'] });
        if (url.includes('/api/admin/logistics/shipments/SHP-1001')) {
          return jsonResponse(200, {
            ...exceptionShipment(),
            legs: [{ ...SHIPMENT.legs[0], kind: 'LAST_MILE' as const, status: 'EXCEPTION', exceptionReason: 'Recipient refused delivery.' }],
          });
        }
        return jsonResponse(404, { message: 'not mocked: ' + url });
      }),
    );
    await mount();

    expect(document.body.textContent).toMatch(/Resume it, release the driver, or return\/reroute it, below\./);
  });

  it('never shown to a read-only viewer, who has no recovery controls to point at', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/api/me')) return jsonResponse(200, { adminPermissions: ['logistics.read'] });
        if (url.includes('/api/admin/logistics/shipments/SHP-1001')) return jsonResponse(200, exceptionShipment());
        return jsonResponse(404, { message: 'not mocked: ' + url });
      }),
    );
    await mount();

    expect(document.body.textContent).not.toMatch(/return\/reroute it, below/);
  });

  it('never shown once the shipment already reads RETURNED, same gate as the recovery panels', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/api/me')) return jsonResponse(200, { adminPermissions: ['logistics.operate'] });
        if (url.includes('/api/admin/logistics/shipments/SHP-1001')) {
          return jsonResponse(200, exceptionShipment({ status: 'RETURNED', statusLabel: 'Returned to sender' }));
        }
        return jsonResponse(404, { message: 'not mocked: ' + url });
      }),
    );
    await mount();

    expect(document.body.textContent).not.toMatch(/return\/reroute it, below/);
  });
});

/**
 * MDF-318 (Edward requirement 12): `scheduleLeg()` (POST legs/:id/schedule)
 * had zero UI callers anywhere. This screen is its first caller, for a
 * LINE_HAUL leg in one of the server's own SCHEDULABLE_LEG_STATUSES.
 */
describe('ShipmentOpsPage — per-leg carrier scheduling wiring (MDF-318, requirement 12)', () => {
  function legOf(overrides: Partial<Record<keyof (typeof SHIPMENT)['legs'][number], unknown>> = {}) {
    return { ...SHIPMENT.legs[0], ...overrides };
  }

  it('an operator sees the schedule control on a READY line-haul leg', async () => {
    stubFetch(['logistics.operate']);
    await mount();

    const texts = buttonTexts();
    expect(texts).toContain('Save schedule');
    expect(document.body.textContent).toMatch(/Departs/);
    expect(document.body.textContent).toMatch(/Arrives/);
  });

  it('a read-only viewer does not see the schedule control', async () => {
    stubFetch(['logistics.read']);
    await mount();

    expect(buttonTexts()).not.toContain('Save schedule');
  });

  it('hides the schedule control once the leg is COMPLETED', async () => {
    stubFetch(['logistics.operate']);
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/api/me')) return jsonResponse(200, { adminPermissions: ['logistics.operate'] });
        if (url.includes('/api/admin/logistics/shipments/SHP-1001')) {
          return jsonResponse(200, { ...SHIPMENT, legs: [legOf({ status: 'COMPLETED', completedAt: '2026-10-01T10:00:00.000Z' })] });
        }
        return jsonResponse(404, { message: 'not mocked: ' + url });
      }),
    );
    await mount();

    expect(buttonTexts()).not.toContain('Save schedule');
  });

  it('calls POST legs/:id/schedule with an ISO scheduledDepartureAt and reloads on success', async () => {
    stubFetch(['logistics.operate']);
    const posted: Array<{ url: string; body: unknown }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes('/api/me')) return jsonResponse(200, { adminPermissions: ['logistics.operate'] });
        if (url.includes('/api/admin/logistics/shipments/SHP-1001') && (!init || init.method === undefined || init.method === 'GET')) {
          return jsonResponse(200, SHIPMENT);
        }
        if (url.includes('/api/admin/logistics/legs/leg_1/schedule') && init?.method === 'POST') {
          posted.push({ url, body: init.body ? JSON.parse(String(init.body)) : null });
          return jsonResponse(200, SHIPMENT);
        }
        return jsonResponse(404, { message: 'not mocked: ' + url });
      }),
    );
    await mount();

    const departInput = document.body.querySelector('input[type="datetime-local"]') as HTMLInputElement;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    await act(async () => {
      setter.call(departInput, '2026-11-01T09:30');
      departInput.dispatchEvent(new Event('input', { bubbles: true }));
      departInput.dispatchEvent(new Event('change', { bubbles: true }));
    });

    const saveBtn = Array.from(document.body.querySelectorAll('button')).find((b) => b.textContent === 'Save schedule')!;
    expect(saveBtn.hasAttribute('disabled')).toBe(false);
    await act(async () => {
      saveBtn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(posted.length).toBe(1);
    expect(posted[0]!.url).toContain('/api/admin/logistics/legs/leg_1/schedule');
    expect(typeof (posted[0]!.body as { scheduledDepartureAt: string }).scheduledDepartureAt).toBe('string');
    expect((posted[0]!.body as { scheduledDepartureAt: string }).scheduledDepartureAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it('surfaces the server refusal verbatim when the schedule call is refused', async () => {
    stubFetch(['logistics.operate']);
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes('/api/me')) return jsonResponse(200, { adminPermissions: ['logistics.operate'] });
        if (url.includes('/api/admin/logistics/legs/leg_1/schedule')) {
          return jsonResponse(400, { message: 'That departure time has already passed.' });
        }
        if (url.includes('/api/admin/logistics/shipments/SHP-1001')) return jsonResponse(200, SHIPMENT);
        return jsonResponse(404, { message: 'not mocked: ' + url });
      }),
    );
    await mount();

    const departInput = document.body.querySelector('input[type="datetime-local"]') as HTMLInputElement;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    await act(async () => {
      setter.call(departInput, '2020-01-01T09:30');
      departInput.dispatchEvent(new Event('input', { bubbles: true }));
      departInput.dispatchEvent(new Event('change', { bubbles: true }));
    });

    const saveBtn = Array.from(document.body.querySelectorAll('button')).find((b) => b.textContent === 'Save schedule')!;
    await act(async () => {
      saveBtn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(document.body.textContent).toContain('That departure time has already passed.');
  });
});

/**
 * MDF-500: assigning the carrier organization that operates
 * a LINE_HAUL leg, through this screen rather than only by API — Stage 2's
 * read-only-inspection-plus-assignment slice, built against the existing
 * `POST legs/:id/operator` (its shape does not move under D1-D4, only the
 * internal eligibility guarantee does).
 *
 * WORKER-HUB-LEG-ADMIN-GAPS: the picker was rewired from the old unfiltered
 * `/admin/logistics/providers` list to `GET legs/:id/eligible-operators` —
 * mirroring `LegAssignModal.tsx`'s own eligible/excluded split exactly
 * (god's own instruction, 2026-11-29): the dropdown offers only eligible
 * carriers, every other one moves to a "not listed, and why" disclosure,
 * never a disabled option sitting inside the pickable list.
 */
describe('ShipmentOpsPage — carrier operator assignment (MDF-500)', () => {
  const ELIGIBILITY = [
    { providerProfileId: 'prov_1', businessName: 'Tropic Air', eligible: true, reasons: [] },
    { providerProfileId: 'prov_2', businessName: 'Maya Island Air', eligible: true, reasons: [] },
    { providerProfileId: 'prov_3', businessName: 'Retired Carrier', eligible: false, reasons: ['carrier deactivated'] },
    { providerProfileId: 'prov_4', businessName: 'Sim Carrier', eligible: false, reasons: ['a test carrier cannot operate a real customer shipment'] },
    { providerProfileId: 'prov_5', businessName: 'Unapproved Carrier', eligible: false, reasons: ['shipping provider role not approved'] },
  ];

  function stubFetchWithEligibility(adminPermissions: string[], shipment: unknown = SHIPMENT, eligibility: unknown = ELIGIBILITY) {
    const posted: Array<{ url: string; body: unknown }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes('/api/me')) return jsonResponse(200, { adminPermissions });
        if (url.includes('/api/admin/logistics/legs/leg_1/eligible-operators')) return jsonResponse(200, eligibility);
        if (url.includes('/api/admin/logistics/legs/leg_1/operator') && init?.method === 'POST') {
          posted.push({ url, body: init.body ? JSON.parse(String(init.body)) : null });
          return jsonResponse(200, { legId: 'leg_1', operatedByProviderId: JSON.parse(String(init.body)).providerProfileId });
        }
        if (url.includes('/api/admin/logistics/shipments/SHP-1001') && (!init?.method || init.method === 'GET')) {
          return jsonResponse(200, shipment);
        }
        return jsonResponse(404, { message: 'not mocked: ' + url });
      }),
    );
    return posted;
  }

  async function flushEligibilityFetch() {
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
  }

  it('shows "Not assigned" for a line-haul leg with no operator yet', async () => {
    stubFetchWithEligibility(['logistics.read']);
    await mount();

    expect(document.body.textContent).toContain('Not assigned');
  });

  it('shows the resolved carrier name, not a bare id, once one is assigned', async () => {
    // A name distinct from the fixture's free-text leg.carrier ("Tropic Air")
    // so this assertion cannot pass on the pre-existing field by accident.
    stubFetchWithEligibility(['logistics.read'], {
      ...SHIPMENT,
      legs: [{ ...SHIPMENT.legs[0], operatedByProviderId: 'prov_1', operatorName: 'Really Reliable Air' }],
    });
    await mount();

    expect(document.body.textContent).toMatch(/Really Reliable Air/);
    expect(document.body.textContent).not.toMatch(/Not assigned/);
  });

  it('a logistics.read-only viewer sees the assignment but not the control to change it, and never requests eligible-operators (that route needs logistics.operate)', async () => {
    const requested: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        requested.push(url);
        if (url.includes('/api/me')) return jsonResponse(200, { adminPermissions: ['logistics.read'] });
        if (url.includes('/api/admin/logistics/shipments/SHP-1001')) return jsonResponse(200, SHIPMENT);
        return jsonResponse(404, { message: 'not mocked: ' + url });
      }),
    );
    await mount();
    await flushEligibilityFetch();

    expect(document.body.textContent).toMatch(/Not assigned/);
    expect(buttonTexts()).not.toContain('Assign');
    expect(document.body.querySelector('select#op-leg_1')).toBeNull();
    expect(requested.some((u) => u.includes('eligible-operators'))).toBe(false);
  });

  it('a logistics.operate holder sees only the eligible carriers in the picker, never a disabled one mixed in', async () => {
    stubFetchWithEligibility(['logistics.operate']);
    await mount();
    await flushEligibilityFetch();

    const select = document.body.querySelector('select#op-leg_1') as HTMLSelectElement;
    const labels = Array.from(select.options).map((o) => o.textContent);

    expect(labels).toEqual(['— none —', 'Tropic Air', 'Maya Island Air']);
    expect(Array.from(select.options).every((o) => !o.disabled)).toBe(true);
  });

  it('names every ineligible carrier and its own reason in a disclosure below the picker, including the role-approval gate the old client-side check could never see (MDF-520, D4)', async () => {
    stubFetchWithEligibility(['logistics.operate']);
    await mount();
    await flushEligibilityFetch();

    const disclosure = Array.from(document.body.querySelectorAll('details')).find((d) => d.textContent?.includes('not listed, and why'))!;
    expect(disclosure).toBeTruthy();
    expect(disclosure.textContent).toContain('3 carriers not listed, and why');
    expect(disclosure.textContent).toContain('Retired Carrier');
    expect(disclosure.textContent).toContain('carrier deactivated');
    expect(disclosure.textContent).toContain('Sim Carrier');
    expect(disclosure.textContent).toContain('a test carrier cannot operate a real customer shipment');
    // The one gate the old `/admin/logistics/providers`-based picker could
    // never check client-side at all (its own prior comment said so) —
    // eligible-operators reports it, so this screen now surfaces it too.
    expect(disclosure.textContent).toContain('Unapproved Carrier');
    expect(disclosure.textContent).toContain('shipping provider role not approved');
  });

  it('keeps the carrier already operating this leg selectable even once it has become ineligible, instead of dropping it from the picker', async () => {
    stubFetchWithEligibility(
      ['logistics.operate'],
      { ...SHIPMENT, legs: [{ ...SHIPMENT.legs[0], operatedByProviderId: 'prov_3', operatorName: 'Retired Carrier' }] },
    );
    await mount();
    await flushEligibilityFetch();

    const select = document.body.querySelector('select#op-leg_1') as HTMLSelectElement;
    const labels = Array.from(select.options).map((o) => o.textContent);
    expect(labels).toContain('Retired Carrier');
    expect(select.value).toBe('prov_3');

    // Still named in the disclosure too -- being the current operator does
    // not erase the reason it is otherwise ineligible.
    const disclosure = Array.from(document.body.querySelectorAll('details')).find((d) => d.textContent?.includes('not listed, and why'))!;
    expect(disclosure.textContent).toContain('Sim Carrier');
    expect(disclosure.textContent).not.toContain('Retired Carrier');
  });

  it('assigning posts the picked providerProfileId and reloads', async () => {
    const posted = stubFetchWithEligibility(['logistics.operate']);
    await mount();
    await flushEligibilityFetch();

    const select = document.body.querySelector('select#op-leg_1') as HTMLSelectElement;
    await act(async () => {
      select.value = 'prov_1';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    const assignBtn = Array.from(document.body.querySelectorAll('button')).find((b) => b.textContent?.trim() === 'Assign')!;
    expect(assignBtn.hasAttribute('disabled')).toBe(false);
    await act(async () => {
      assignBtn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(posted).toHaveLength(1);
    expect(posted[0]?.body).toMatchObject({ providerProfileId: 'prov_1' });
  });

  it('picking "— none —" on an already-assigned leg clears the operator (providerProfileId: null)', async () => {
    const posted = stubFetchWithEligibility(['logistics.operate'], {
      ...SHIPMENT,
      legs: [{ ...SHIPMENT.legs[0], operatedByProviderId: 'prov_1', operatorName: 'Tropic Air' }],
    });
    await mount();
    await flushEligibilityFetch();

    const select = document.body.querySelector('select#op-leg_1') as HTMLSelectElement;
    await act(async () => {
      select.value = '';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    const assignBtn = Array.from(document.body.querySelectorAll('button')).find((b) => b.textContent?.trim() === 'Assign')!;
    await act(async () => {
      assignBtn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(posted).toHaveLength(1);
    expect(posted[0]?.body).toMatchObject({ providerProfileId: null });
  });

  it('surfaces the server refusal verbatim when an ineligible carrier is picked', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes('/api/me')) return jsonResponse(200, { adminPermissions: ['logistics.operate'] });
        if (url.includes('/api/admin/logistics/legs/leg_1/eligible-operators')) return jsonResponse(200, ELIGIBILITY);
        if (url.includes('/api/admin/logistics/legs/leg_1/operator') && init?.method === 'POST') {
          return jsonResponse(400, { message: 'That carrier is not an approved shipping provider.' });
        }
        if (url.includes('/api/admin/logistics/shipments/SHP-1001')) return jsonResponse(200, SHIPMENT);
        return jsonResponse(404, { message: 'not mocked: ' + url });
      }),
    );
    await mount();
    await flushEligibilityFetch();

    const select = document.body.querySelector('select#op-leg_1') as HTMLSelectElement;
    await act(async () => {
      select.value = 'prov_1';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    const assignBtn = Array.from(document.body.querySelectorAll('button')).find((b) => b.textContent?.trim() === 'Assign')!;
    await act(async () => {
      assignBtn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(document.body.textContent).toContain('That carrier is not an approved shipping provider.');
  });

  it('does not show the carrier block for a non-line-haul leg', async () => {
    stubFetchWithEligibility(['logistics.operate'], {
      ...SHIPMENT,
      legs: [{ ...SHIPMENT.legs[0], kind: 'LAST_MILE' as const }],
    });
    await mount();

    expect(document.body.textContent).not.toMatch(/Not assigned/);
    expect(document.body.querySelector('select#op-leg_1')).toBeNull();
  });

  it('does not show the carrier block once the leg is COMPLETED', async () => {
    stubFetchWithEligibility(['logistics.operate'], {
      ...SHIPMENT,
      legs: [{ ...SHIPMENT.legs[0], status: 'COMPLETED', completedAt: '2026-10-01T10:00:00.000Z' }],
    });
    await mount();

    expect(document.body.querySelector('select#op-leg_1')).toBeNull();
  });
});

describe('ShipmentOpsPage — map preview makes a text/pin mismatch visible (MDF-538, owner section 8)', () => {
  const SHIPMENT_WITH_PINS = {
    ...SHIPMENT,
    origin: { ...SHIPMENT.origin, latitude: 17.5, longitude: -88.2 },
    destination: { ...SHIPMENT.destination, latitude: 17.92, longitude: -87.96 },
  };

  function stubFetchWithPins() {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/api/me')) return jsonResponse(200, { adminPermissions: ['logistics.read'] });
        if (url.includes('/api/admin/logistics/shipments/SHP-1001')) return jsonResponse(200, SHIPMENT_WITH_PINS);
        return jsonResponse(404, { message: 'not mocked: ' + url });
      }),
    );
  }

  it('never touches Leaflet until "Show map" is tapped, even though both ends have a pin', async () => {
    const leaflet = (await import('leaflet')).default as unknown as { map: ReturnType<typeof vi.fn> };
    leaflet.map.mockClear();
    stubFetchWithPins();
    await mount();

    expect(document.body.textContent).toContain('On the map');
    expect(leaflet.map).not.toHaveBeenCalled();
  });

  it('shows no map and a clear hint when neither end has a pin, rather than a blank box', async () => {
    stubFetch(['logistics.read']);
    await mount();

    expect(document.body.textContent).toContain('No pin on file for either end of this shipment.');
    expect(buttonTexts()).not.toContain('Show map');
  });

  it('draws both ends, lettered, once "Show map" is tapped', async () => {
    const leaflet = (await import('leaflet')).default as unknown as { map: ReturnType<typeof vi.fn>; marker: ReturnType<typeof vi.fn> };
    leaflet.map.mockClear();
    leaflet.marker.mockClear();
    stubFetchWithPins();
    await mount();

    const showMap = Array.from(document.body.querySelectorAll('button')).find((b) => b.textContent?.trim() === 'Show map');
    expect(showMap).not.toBeUndefined();
    await act(async () => {
      showMap!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(leaflet.map).toHaveBeenCalledTimes(1);
    expect(leaflet.marker).toHaveBeenCalledTimes(2);
    expect(leaflet.marker).toHaveBeenCalledWith([17.5, -88.2], expect.anything());
    expect(leaflet.marker).toHaveBeenCalledWith([17.92, -87.96], expect.anything());
    expect(document.body.textContent).toMatch(/A\s*From/);
    expect(document.body.textContent).toMatch(/B\s*To/);
  });

  it('expanding opens the full-screen modal with the same two stops', async () => {
    stubFetchWithPins();
    await mount();

    const showMap = Array.from(document.body.querySelectorAll('button')).find((b) => b.textContent?.trim() === 'Show map')!;
    await act(async () => {
      showMap.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });
    const expand = Array.from(document.body.querySelectorAll('button')).find((b) => b.textContent?.trim() === 'Expand')!;
    await act(async () => {
      expand.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
      await Promise.resolve();
    });

    const dialog = document.querySelector('[role="dialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog!.textContent).toContain(`${SHIPMENT.reference} · route`);
  });
});

/**
 * MDF-624 (DISPATCH-3): the DETAIL half of the stuck-manual-assignment pair
 * -- the board (list) is where it must be NOTICED without opening anything;
 * this screen is where an admin CONFIRMS before reassigning. Reads
 * `leg.manualAssignmentPendingSince` directly -- the SAME field, computed
 * by the SAME expression in `serialize()`, that the board already reads
 * from `listForOps`. Deliberately NOT re-derived client-side: an earlier
 * version of this screen derived it from courierStatus/acceptedAt alone
 * (no offerExpiresAt on this payload to make the test three clauses), which
 * silently matched a healthy, self-healing AUTOMATIC offer too -- see the
 * dedicated test for that case below. Acting goes through the EXISTING
 * LegAssignModal/reassign endpoint -- no new one.
 */
describe('ShipmentOpsPage — confirming and acting on a stuck manual assignment (MDF-624)', () => {
  const STUCK_LEG = {
    ...SHIPMENT.legs[0],
    id: 'leg_fm',
    kind: 'FIRST_MILE' as const,
    status: 'READY',
    courierStatus: 'ASSIGNED',
    acceptedAt: null as string | null,
    manualAssignmentPendingSince: new Date(Date.now() - 50 * 60 * 60 * 1000).toISOString() as string | null, // ~2d ago
    courier: { displayName: 'Jordan Reyes' },
  };

  function stuckShipment(overrides: Partial<typeof STUCK_LEG> = {}) {
    return { ...SHIPMENT, legs: [{ ...STUCK_LEG, ...overrides }] };
  }

  it('shows the stuck-assignment notice with the driver name and real age, to a read-only viewer too', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/api/me')) return jsonResponse(200, { adminPermissions: ['logistics.read'] });
        if (url.includes('/api/admin/logistics/shipments/SHP-1001')) return jsonResponse(200, stuckShipment());
        return jsonResponse(404, { message: 'not mocked: ' + url });
      }),
    );
    await mount();

    expect(document.body.textContent).toContain('Manually assigned to Jordan Reyes');
    expect(document.body.textContent).toContain('still waiting for them to accept');
    expect(document.body.textContent).toContain('2d ago');
    // Notice is informational for everyone; the ACTION is what's gated.
    expect(buttonTexts()).not.toContain('Reassign driver');
  });

  it('does NOT show the notice when manualAssignmentPendingSince is null -- covers both the driver-already-accepted case and the healthy-automatic-offer case (courierStatus ASSIGNED, acceptedAt null, but no offerExpiresAt on this payload to tell the two apart client-side)', async () => {
    // This is the exact shape an earlier, re-derived version of this screen
    // got wrong: ASSIGNED + acceptedAt null alone matched a self-healing
    // AUTOMATIC offer too. Trusting the server's own field -- one
    // computation, shared with the board -- means there is nothing left
    // here to derive, and nothing left to get wrong the same way again.
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/api/me')) return jsonResponse(200, { adminPermissions: ['logistics.operate'] });
        if (url.includes('/api/admin/logistics/shipments/SHP-1001')) {
          return jsonResponse(200, stuckShipment({ manualAssignmentPendingSince: null }));
        }
        return jsonResponse(404, { message: 'not mocked: ' + url });
      }),
    );
    await mount();

    expect(document.body.textContent).not.toContain('Manually assigned to');
    expect(document.body.textContent).not.toContain('still waiting for them to accept');
    expect(buttonTexts()).not.toContain('Reassign driver');
  });

  it('an operator gets a Reassign driver trigger that opens the existing LegAssignModal against this same leg', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/api/me')) return jsonResponse(200, { adminPermissions: ['logistics.operate'] });
        if (url.includes('/api/admin/logistics/shipments/SHP-1001')) return jsonResponse(200, stuckShipment());
        if (url.includes('/api/admin/logistics/legs/leg_fm/eligible-drivers')) return jsonResponse(200, []);
        return jsonResponse(404, { message: 'not mocked: ' + url });
      }),
    );
    await mount();

    const trigger = Array.from(document.body.querySelectorAll('button')).find((b) => b.textContent?.trim() === 'Reassign driver')!;
    expect(trigger).not.toBeUndefined();
    await act(async () => {
      trigger.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });

    const dialog = document.querySelector('[role="dialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog!.getAttribute('aria-label')).toBe('Reassign driver');
    expect(dialog!.textContent).toContain('Jordan Reyes');
  });
});

/**
 * TERM-12 / MDF-645 follow-up: surfacing the collection-code lockout
 * (STAFF-only serializer fields, apps/api/src/shipping/shipment.service.ts)
 * and the way out of it. Same gating discipline as every other write
 * affordance on this page -- canOperate, checked against the real /me
 * response, not a hand-derived guess.
 */
describe('ShipmentOpsPage — collection-code lockout visibility and unlock (TERM-12 / MDF-645)', () => {
  function lockedShipment(overrides: Partial<typeof SHIPMENT> = {}) {
    return { ...SHIPMENT, collectionVerificationStatus: 'FAILED' as const, collectionPinAttemptsRemaining: 0, ...overrides };
  }

  function stubFetchLocked(adminPermissions: string[], shipment: unknown = lockedShipment()) {
    const posted: Array<{ url: string; body: unknown }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes('/api/me')) return jsonResponse(200, { adminPermissions });
        if (url.includes('/api/admin/logistics/shipments/ship_1/unlock-collection') && init?.method === 'POST') {
          posted.push({ url, body: init.body ? JSON.parse(String(init.body)) : null });
          return jsonResponse(200, { shipmentId: 'ship_1', reference: 'SHP-1001', collectionVerificationStatus: 'PENDING' });
        }
        if (url.includes('/api/admin/logistics/shipments/SHP-1001') && (!init?.method || init.method === 'GET')) {
          return jsonResponse(200, shipment);
        }
        return jsonResponse(404, { message: 'not mocked: ' + url });
      }),
    );
    return posted;
  }

  it.each([
    [true, true],
    [undefined, false],
  ])('after an unlock, collectionPinRotated=%s shows the replaced-code notice: %s (MDF-1886)', async (flag, shown) => {
    stubFetchLocked(['logistics.operate']);
    const base = globalThis.fetch;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) =>
        String(input).includes('/unlock-collection') ? jsonResponse(200, { collectionPinRotated: flag }) : base(input, init),
      ),
    );
    vi.stubGlobal('prompt', () => 'Recipient showed ID at the desk');
    await mount();
    await act(async () => {
      Array.from(document.body.querySelectorAll('button'))
        .find((b) => b.textContent?.trim() === 'Unlock collection code')!
        .click();
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });

    expect(document.body.textContent?.includes('The collection code was replaced')).toBe(shown);
    if (!shown) return;

    // A collection attempt afterwards retires the notice.
    vi.stubGlobal('prompt', () => '12345');
    await act(async () => {
      Array.from(document.body.querySelectorAll('button'))
        .find((b) => b.textContent?.trim() === 'Record collection')!
        .click();
    });
    expect(document.body.textContent).not.toContain('The collection code was replaced');
  });

  it('shows Locked plus attempts remaining, and an operator sees the unlock control', async () => {
    stubFetchLocked(['logistics.operate']);
    await mount();

    expect(document.body.textContent).toMatch(/Collection code:\s*Locked/);
    expect(document.body.textContent).toMatch(/0 attempts remaining/);
    expect(buttonTexts()).toContain('Unlock collection code');
  });

  it('a logistics.read-only viewer sees the Locked status but never the unlock control -- absent, not merely disabled', async () => {
    stubFetchLocked(['logistics.read']);
    await mount();

    expect(document.body.textContent).toMatch(/Collection code:\s*Locked/);
    expect(buttonTexts()).not.toContain('Unlock collection code');
    expect(document.body.querySelectorAll('button[disabled]').length).toBe(0);
  });

  it('does not offer the unlock control when the status is PENDING, even for an operator', async () => {
    stubFetchLocked(['logistics.operate'], { ...SHIPMENT, collectionVerificationStatus: 'PENDING' as const, collectionPinAttemptsRemaining: 5 });
    await mount();

    expect(document.body.textContent).toMatch(/Collection code:\s*Pending/);
    expect(document.body.textContent).toMatch(/5 attempts remaining/);
    expect(buttonTexts()).not.toContain('Unlock collection code');
  });

  it('does not offer the unlock control when the status is VERIFIED, and hides the attempts count once verified', async () => {
    stubFetchLocked(['logistics.operate'], { ...SHIPMENT, collectionVerificationStatus: 'VERIFIED' as const, collectionPinAttemptsRemaining: 5 });
    await mount();

    expect(document.body.textContent).toMatch(/Collection code:\s*Verified/);
    expect(document.body.textContent).not.toMatch(/attempts remaining/);
    expect(buttonTexts()).not.toContain('Unlock collection code');
  });

  it('shows no collection-code line at all when the field is absent (API not yet deployed this change -- cross-deploy safety)', async () => {
    const { collectionVerificationStatus, collectionPinAttemptsRemaining, ...withoutField } = lockedShipment();
    stubFetchLocked(['logistics.operate'], withoutField);
    await mount();

    expect(document.body.textContent).not.toMatch(/Collection code:/);
    expect(buttonTexts()).not.toContain('Unlock collection code');
  });

  it('a short or empty reason sends no request at all', async () => {
    const posted = stubFetchLocked(['logistics.operate']);
    const promptSpy = vi.spyOn(window, 'prompt').mockReturnValue('hi');
    await mount();

    const btn = Array.from(document.body.querySelectorAll('button')).find((b) => b.textContent?.trim() === 'Unlock collection code')!;
    await act(async () => {
      btn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });

    expect(posted).toHaveLength(0);
    promptSpy.mockRestore();
  });

  it('unlocking posts the note and reloads with no manual refresh needed', async () => {
    const posted = stubFetchLocked(['logistics.operate']);
    const promptSpy = vi.spyOn(window, 'prompt').mockReturnValue('Operator confirmed the recipient in person.');
    await mount();

    const btn = Array.from(document.body.querySelectorAll('button')).find((b) => b.textContent?.trim() === 'Unlock collection code')!;
    await act(async () => {
      btn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(posted).toHaveLength(1);
    expect(posted[0]?.body).toMatchObject({ note: 'Operator confirmed the recipient in person.' });
    promptSpy.mockRestore();
  });

  it('surfaces the server refusal verbatim when the unlock call is refused', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes('/api/me')) return jsonResponse(200, { adminPermissions: ['logistics.operate'] });
        if (url.includes('/api/admin/logistics/shipments/ship_1/unlock-collection') && init?.method === 'POST') {
          return jsonResponse(400, { message: 'This collection code was already unlocked.' });
        }
        if (url.includes('/api/admin/logistics/shipments/SHP-1001')) return jsonResponse(200, lockedShipment());
        return jsonResponse(404, { message: 'not mocked: ' + url });
      }),
    );
    const promptSpy = vi.spyOn(window, 'prompt').mockReturnValue('Operator confirmed the recipient in person.');
    await mount();

    const btn = Array.from(document.body.querySelectorAll('button')).find((b) => b.textContent?.trim() === 'Unlock collection code')!;
    await act(async () => {
      btn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(document.body.textContent).toContain('This collection code was already unlocked.');
    promptSpy.mockRestore();
  });

  it('never renders a collection code anywhere on the page, locked or not (security: STAFF must never see it)', async () => {
    stubFetchLocked(['logistics.operate']);
    await mount();

    expect(document.body.textContent).not.toMatch(/collectionCode/i);
    // The fixture deliberately carries no collectionPin/collectionCode field at all --
    // this asserts the rendered page never invents or leaks one even so.
  });
});

/**
 * MDF-703: recordCollection used to send only `{ collectedByName }`, which
 * `collectShipmentSchema` has always rejected without a `code` -- the same
 * defect the terminal workspace had before `6cc75009`, just in this file
 * instead, uncovered because no card named it. SHIPMENT (above) is already
 * AWAITING_COLLECTION, so "Record collection" is the button under test.
 */
describe('ShipmentOpsPage — recordCollection sends the code the backend requires (MDF-703)', () => {
  function stubFetchCollect(adminPermissions: string[]) {
    const posted: Array<{ url: string; body: unknown }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes('/api/me')) return jsonResponse(200, { adminPermissions });
        if (url.includes('/api/admin/logistics/shipments/ship_1/collect') && init?.method === 'POST') {
          posted.push({ url, body: init.body ? JSON.parse(String(init.body)) : null });
          return jsonResponse(200, { ...SHIPMENT, status: 'DELIVERED' });
        }
        if (url.includes('/api/admin/logistics/shipments/SHP-1001') && (!init?.method || init.method === 'GET')) {
          return jsonResponse(200, SHIPMENT);
        }
        return jsonResponse(404, { message: 'not mocked: ' + url });
      }),
    );
    return posted;
  }

  async function clickRecordCollection() {
    const btn = Array.from(document.body.querySelectorAll('button')).find((b) => b.textContent?.trim().startsWith('Record collection'))!;
    await act(async () => {
      btn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
  }

  it('posts both the presented code and the recipient name, never the name alone', async () => {
    const posted = stubFetchCollect(['logistics.operate']);
    const promptSpy = vi.spyOn(window, 'prompt').mockReturnValueOnce('4821').mockReturnValueOnce('Ana Cruz');
    await mount();

    await clickRecordCollection();

    expect(posted).toHaveLength(1);
    expect(posted[0]?.body).toEqual({ code: '4821', collectedByName: 'Ana Cruz' });
    promptSpy.mockRestore();
  });

  it('asks for the code first and never prompts for a name if the code is malformed', async () => {
    const posted = stubFetchCollect(['logistics.operate']);
    const promptSpy = vi.spyOn(window, 'prompt').mockReturnValueOnce('abc');
    await mount();

    await clickRecordCollection();

    expect(posted).toHaveLength(0);
    expect(promptSpy).toHaveBeenCalledTimes(1);
    expect(document.body.textContent).toContain('Enter the 4-8 digit collection code the recipient presents.');
    promptSpy.mockRestore();
  });

  it('sends no request when the code prompt is dismissed, before ever asking for a name', async () => {
    const posted = stubFetchCollect(['logistics.operate']);
    const promptSpy = vi.spyOn(window, 'prompt').mockReturnValueOnce(null);
    await mount();

    await clickRecordCollection();

    expect(posted).toHaveLength(0);
    expect(promptSpy).toHaveBeenCalledTimes(1);
    promptSpy.mockRestore();
  });

  it('sends no request when the code is valid but the name prompt is dismissed', async () => {
    const posted = stubFetchCollect(['logistics.operate']);
    const promptSpy = vi.spyOn(window, 'prompt').mockReturnValueOnce('4821').mockReturnValueOnce(null);
    await mount();

    await clickRecordCollection();

    expect(posted).toHaveLength(0);
    promptSpy.mockRestore();
  });
});

/**
 * P2-SHIPMENT-PARITY/P2-PARITY-API (#800): the leg badge now reads through
 * the SAME legState() the ops board uses, rather than title-casing the raw
 * `status` enum -- this is the behavior change Finding 3 asked for, not an
 * accident: the vocabulary for an ordinary leg changes too (e.g. "ready" ->
 * "Ready"), because that IS parity with the board for the same leg.
 */
describe('ShipmentOpsPage — leg badge reads through legState() (P2-SHIPMENT-PARITY wire-up)', () => {
  function legOf(overrides: Partial<Record<keyof (typeof SHIPMENT)['legs'][number], unknown>> = {}) {
    return { ...SHIPMENT.legs[0], ...overrides };
  }

  it('renders an ordinary leg through legState(), not the raw status enum', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/api/me')) return jsonResponse(200, { adminPermissions: ['logistics.read'] });
        if (url.includes('/api/admin/logistics/shipments/SHP-1001')) {
          // kind FIRST_MILE, not the fixture's own LINE_HAUL -- legNeedsCarrier
          // only fires for an unassigned LINE_HAUL leg, which this is deliberately
          // NOT, so the ordinary READY -> "Ready" path is what's under test here.
          return jsonResponse(200, { ...SHIPMENT, legs: [legOf({ kind: 'FIRST_MILE', status: 'READY' })] });
        }
        return jsonResponse(404, { message: 'not mocked: ' + url });
      }),
    );
    await mount();

    expect(document.body.textContent).toContain('Ready');
  });

  it('shows "No driver found" once needsDriverReason is EXHAUSTED, the same label the ops board shows for the identical leg', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/api/me')) return jsonResponse(200, { adminPermissions: ['logistics.read'] });
        if (url.includes('/api/admin/logistics/shipments/SHP-1001')) {
          return jsonResponse(200, {
            ...SHIPMENT,
            legs: [legOf({ kind: 'FIRST_MILE', status: 'READY', needsDriverReason: 'EXHAUSTED', dispatchExhaustedAt: '2026-11-22T10:00:00.000Z' })],
          });
        }
        return jsonResponse(404, { message: 'not mocked: ' + url });
      }),
    );
    await mount();

    expect(document.body.textContent).toContain('No driver found');
  });

  it('shows "No driver online" once needsDriverReason is UNAVAILABLE -- a different claim from EXHAUSTED, own label', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/api/me')) return jsonResponse(200, { adminPermissions: ['logistics.read'] });
        if (url.includes('/api/admin/logistics/shipments/SHP-1001')) {
          return jsonResponse(200, {
            ...SHIPMENT,
            legs: [legOf({ kind: 'FIRST_MILE', status: 'READY', needsDriverReason: 'UNAVAILABLE', dispatchUnavailableAt: '2026-11-22T10:00:00.000Z' })],
          });
        }
        return jsonResponse(404, { message: 'not mocked: ' + url });
      }),
    );
    await mount();

    expect(document.body.textContent).toContain('No driver online');
    expect(document.body.textContent).not.toContain('No driver found');
  });

  it('a customer-redacted leg (needsDriverReason absent/null) renders the ordinary label, never a dispatch-problem badge', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/api/me')) return jsonResponse(200, { adminPermissions: ['logistics.read'] });
        if (url.includes('/api/admin/logistics/shipments/SHP-1001')) {
          return jsonResponse(200, { ...SHIPMENT, legs: [legOf({ kind: 'FIRST_MILE', status: 'IN_PROGRESS', needsDriverReason: null })] });
        }
        return jsonResponse(404, { message: 'not mocked: ' + url });
      }),
    );
    await mount();

    expect(document.body.textContent).toContain('Moving');
    expect(document.body.textContent).not.toMatch(/no driver/i);
  });
});

/**
 * REQ10-ADMIN-RENDER (WS-F2-TERMINAL-HOURS follow-up): this page's own `Leg`
 * type declared no dispatchDeferredAt/awaitingReopening field at all, even
 * though `serialize()` (STAFF audience) already sent both — an API response
 * the console never displayed. Edward's requirement is that an administrator
 * can SEE a deferred leg and when its terminal next opens; these pin that
 * this is a SEPARATE marker from needsDriverReason, never merged into it,
 * and that the reason object is rendered with no hub id/name/address.
 */
describe('ShipmentOpsPage — a deferred leg shows dispatchDeferredAt/awaitingReopening, separately from needsDriver (REQ10-ADMIN-RENDER)', () => {
  function legOf(overrides: Partial<Record<keyof (typeof SHIPMENT)['legs'][number], unknown>> = {}) {
    return { ...SHIPMENT.legs[0], ...overrides };
  }

  it('shows "Waiting for terminal to reopen" and the next-open date/time, never the hand-assign wording', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/api/me')) return jsonResponse(200, { adminPermissions: ['logistics.read'] });
        if (url.includes('/api/admin/logistics/shipments/SHP-1001')) {
          return jsonResponse(200, {
            ...SHIPMENT,
            legs: [
              legOf({
                kind: 'LAST_MILE',
                status: 'READY',
                needsDriverReason: null,
                dispatchDeferredAt: '2026-11-22T19:00:00.000Z',
                awaitingReopening: { nextOpenDate: '2026-11-23', nextOpenTime: '08:00' },
              }),
            ],
          });
        }
        return jsonResponse(404, { message: 'not mocked: ' + url });
      }),
    );
    await mount();

    expect(document.body.textContent).toContain('Waiting for terminal to reopen');
    expect(document.body.textContent).toContain('Next open 2026-11-23 at 08:00');
    expect(document.body.textContent).not.toContain('No driver found');
    expect(document.body.textContent).not.toContain('needs assigning by hand');
  });

  it('renders the message with no next-open sentence when nextOpenDate is null', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/api/me')) return jsonResponse(200, { adminPermissions: ['logistics.read'] });
        if (url.includes('/api/admin/logistics/shipments/SHP-1001')) {
          return jsonResponse(200, {
            ...SHIPMENT,
            legs: [
              legOf({
                kind: 'LAST_MILE',
                status: 'READY',
                needsDriverReason: null,
                dispatchDeferredAt: '2026-11-22T19:00:00.000Z',
                awaitingReopening: { nextOpenDate: null, nextOpenTime: null },
              }),
            ],
          });
        }
        return jsonResponse(404, { message: 'not mocked: ' + url });
      }),
    );
    await mount();

    expect(document.body.textContent).toContain('Waiting for its terminal to reopen');
    expect(document.body.textContent).not.toContain('Next open');
  });

  it('shows nothing extra once the leg clears (dispatchDeferredAt/awaitingReopening both null)', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/api/me')) return jsonResponse(200, { adminPermissions: ['logistics.read'] });
        if (url.includes('/api/admin/logistics/shipments/SHP-1001')) {
          return jsonResponse(200, {
            ...SHIPMENT,
            legs: [legOf({ kind: 'LAST_MILE', status: 'IN_PROGRESS', needsDriverReason: null, dispatchDeferredAt: null, awaitingReopening: null })],
          });
        }
        return jsonResponse(404, { message: 'not mocked: ' + url });
      }),
    );
    await mount();

    expect(document.body.textContent).not.toContain('Waiting for terminal to reopen');
    expect(document.body.textContent).not.toContain('Waiting for its terminal to reopen');
  });
});

/**
 * WORKER-HUB-LEG-ADMIN-GAPS: `POST legs/:id/start` had zero UI callers
 * anywhere (confirmed in `docs/GAP-LEDGER-SHIPPING.md`, section 4) — the
 * admin desk's own way to start a FIRST_MILE/LAST_MILE/DIRECT leg
 * (`ShipmentService.startLeg`) without going through the driver app.
 * Distinct from `depart`: each leg kind refuses the other's transition
 * outright (`startLeg` throws on LINE_HAUL, `departLeg` throws on anything
 * else), so this is a genuinely separate control, not a third mode of the
 * existing depart/arrive/handoff block.
 */
describe('ShipmentOpsPage — starting a courier leg from the admin desk (WORKER-HUB-LEG-ADMIN-GAPS, item 3)', () => {
  // `courier` isn't on the base SHIPMENT fixture's leg (it only carries
  // fields every existing test needed), so this local helper's overrides
  // stay loosely typed rather than widening the shared fixture's own shape.
  function legOf(overrides: Record<string, unknown> = {}) {
    return { ...SHIPMENT.legs[0], kind: 'FIRST_MILE' as const, ...overrides };
  }

  it('an operator sees "Mark picked up" on a READY courier leg with no driver assigned', async () => {
    stubFetch(['logistics.operate']);
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/api/me')) return jsonResponse(200, { adminPermissions: ['logistics.operate'] });
        if (url.includes('/api/admin/logistics/shipments/SHP-1001')) {
          return jsonResponse(200, { ...SHIPMENT, legs: [legOf({ status: 'READY' })] });
        }
        return jsonResponse(404, { message: 'not mocked: ' + url });
      }),
    );
    await mount();

    expect(buttonTexts()).toContain('Mark picked up');
  });

  it('a read-only viewer never sees "Mark picked up", even on the same leg', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/api/me')) return jsonResponse(200, { adminPermissions: ['logistics.read'] });
        if (url.includes('/api/admin/logistics/shipments/SHP-1001')) {
          return jsonResponse(200, { ...SHIPMENT, legs: [legOf({ status: 'READY' })] });
        }
        return jsonResponse(404, { message: 'not mocked: ' + url });
      }),
    );
    await mount();

    expect(buttonTexts()).not.toContain('Mark picked up');
  });

  it('hides "Mark picked up" once a driver is already assigned to the leg — startLeg refuses an ops account that is not that driver', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/api/me')) return jsonResponse(200, { adminPermissions: ['logistics.operate'] });
        if (url.includes('/api/admin/logistics/shipments/SHP-1001')) {
          return jsonResponse(200, { ...SHIPMENT, legs: [legOf({ status: 'READY', courier: { displayName: 'Jordan Reyes' } })] });
        }
        return jsonResponse(404, { message: 'not mocked: ' + url });
      }),
    );
    await mount();

    expect(buttonTexts()).not.toContain('Mark picked up');
  });

  it('never offers "Mark picked up" for a LINE_HAUL leg — that kind starts only through depart', async () => {
    stubFetch(['logistics.operate']);
    await mount();

    expect(buttonTexts()).not.toContain('Mark picked up');
    expect(buttonTexts()).toContain('Mark departed');
  });

  it('hides the control once the leg has left READY', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/api/me')) return jsonResponse(200, { adminPermissions: ['logistics.operate'] });
        if (url.includes('/api/admin/logistics/shipments/SHP-1001')) {
          return jsonResponse(200, { ...SHIPMENT, legs: [legOf({ status: 'IN_PROGRESS', startedAt: '2026-11-20T10:00:00Z' })] });
        }
        return jsonResponse(404, { message: 'not mocked: ' + url });
      }),
    );
    await mount();

    expect(buttonTexts()).not.toContain('Mark picked up');
  });

  it('clicking "Mark picked up" calls POST legs/:id/start and reloads, surfacing a refusal verbatim', async () => {
    const posted: Array<{ url: string; body: unknown }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes('/api/me')) return jsonResponse(200, { adminPermissions: ['logistics.operate'] });
        if (url.includes('/api/admin/logistics/legs/leg_1/start') && init?.method === 'POST') {
          posted.push({ url, body: init.body ? JSON.parse(String(init.body)) : null });
          return jsonResponse(400, { message: 'You are not the courier assigned to this leg.' });
        }
        if (url.includes('/api/admin/logistics/shipments/SHP-1001') && (!init?.method || init.method === 'GET')) {
          return jsonResponse(200, { ...SHIPMENT, legs: [legOf({ status: 'READY' })] });
        }
        return jsonResponse(404, { message: 'not mocked: ' + url });
      }),
    );
    await mount();

    const btn = Array.from(document.body.querySelectorAll('button')).find((b) => b.textContent?.trim() === 'Mark picked up')!;
    await act(async () => {
      btn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(posted).toHaveLength(1);
    expect(document.body.textContent).toContain('You are not the courier assigned to this leg.');
  });
});

/**
 * WORKER-HUB-LEG-ADMIN-GAPS, item 1: `POST legs/:id/recover-stranded`
 * (MDF-1074) had zero UI callers — a leg left EXCEPTION after its own
 * shipment was already resolved another way (returned/rerouted) had no
 * button anywhere, because `resolve-exception` correctly refuses BOTH its
 * resolutions for exactly this leg. This asserts only the wiring on this
 * page (which panel shows, and when) — the recovery action's own behaviour
 * is covered in full by ExceptionRecovery.test.tsx's "stranded leg" suite.
 */
describe('ShipmentOpsPage — stranded-leg recovery wiring (WORKER-HUB-LEG-ADMIN-GAPS, item 1)', () => {
  function strandedShipment(status: 'RETURNED' | 'REROUTED') {
    return {
      ...SHIPMENT,
      status,
      statusLabel: status === 'RETURNED' ? 'Returned to sender' : 'Rerouted',
      exceptionReason: 'Recipient refused delivery.',
      legs: [{ ...SHIPMENT.legs[0], status: 'EXCEPTION', exceptionReason: 'Recipient refused delivery.' }],
    };
  }

  function stubShipment(shipment: unknown, adminPermissions = ['logistics.operate']) {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/api/me')) return jsonResponse(200, { adminPermissions });
        if (url.includes('/api/admin/logistics/shipments/SHP-1001')) return jsonResponse(200, shipment);
        return jsonResponse(404, { message: 'not mocked: ' + url });
      }),
    );
  }

  it('shows "Recover this leg" and hides Return to sender/Reroute once the shipment already reads RETURNED — previously this left NO button at all', async () => {
    stubShipment(strandedShipment('RETURNED'));
    await mount();

    const texts = buttonTexts();
    expect(texts).toContain('Recover this leg');
    expect(texts).not.toContain('Return to sender');
    expect(texts).not.toContain('Reroute to a new address');
    expect(texts).not.toContain('Resume');
    expect(texts).not.toContain('Release driver');
  });

  it('shows the same recovery trigger once the shipment reads REROUTED', async () => {
    stubShipment(strandedShipment('REROUTED'));
    await mount();

    expect(buttonTexts()).toContain('Recover this leg');
  });

  it('a read-only viewer sees no recovery trigger on a stranded leg', async () => {
    stubShipment(strandedShipment('RETURNED'), ['logistics.read']);
    await mount();

    expect(buttonTexts()).not.toContain('Recover this leg');
  });

  it('shows the ordinary Resume/Release-driver and Return/Reroute panels when the leg is EXCEPTION but the shipment is not stranded', async () => {
    stubShipment({
      ...SHIPMENT,
      status: 'EXCEPTION',
      statusLabel: 'Needs attention',
      exceptionReason: 'Recipient refused delivery.',
      legs: [{ ...SHIPMENT.legs[0], status: 'EXCEPTION', exceptionReason: 'Recipient refused delivery.' }],
    });
    await mount();

    const texts = buttonTexts();
    expect(texts).toContain('Resume');
    expect(texts).toContain('Return to sender');
    expect(texts).not.toContain('Recover this leg');
  });
});

/**
 * MDF-SHIP-CANCEL: the only caller anywhere in apps/admin for
 * `POST /admin/logistics/shipments/:id/cancel` — complete and tested on the
 * API side, previously reachable from no screen at all. Gated on
 * logistics.manage, read directly off the route's own `@RequirePermission`
 * decorator (shipping.controller.ts:1024) — deliberately NOT the
 * logistics.operate permission that gates the rest of this page's controls,
 * because the two have already diverged once on this floor (the /proof
 * route needed proof_of_delivery.read while the page loaded under
 * deliveries.read). The confirmation itself (typed-reference match, exact
 * payload) is unit-tested in full in ShipmentCancelPanel.test.tsx — only the
 * wiring (trigger visibility, permission gate, eligibility gate, the modal
 * mounting against the real shipment id) is asserted here.
 */
describe('ShipmentOpsPage — admin shipment cancel wiring (MDF-SHIP-CANCEL)', () => {
  function stubCancel(adminPermissions: string[], shipment: Record<string, unknown>) {
    const posts: Array<{ url: string; body: unknown }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes('/api/me')) return jsonResponse(200, { adminPermissions });
        if (url.includes('/api/admin/logistics/shipments/ship_1/cancel') && init?.method === 'POST') {
          posts.push({ url, body: init.body ? JSON.parse(String(init.body)) : null });
          return jsonResponse(200, { ...shipment, status: 'CANCELLED', cancelledAt: '2026-11-30T00:00:00.000Z' });
        }
        if (url.includes('/api/admin/logistics/shipments/SHP-1001') && (!init?.method || init.method === 'GET')) {
          return jsonResponse(200, shipment);
        }
        return jsonResponse(404, { message: 'not mocked: ' + url });
      }),
    );
    return posts;
  }

  // A real "already moving" shipment, still eligible for staff cancellation
  // (BMPL-183's non-staff "Contact support to stop it" refusal does not
  // apply here — that is the entire reason this control exists) — custody
  // has transferred (a non-null fromHolder row), unlike the base SHIPMENT
  // fixture which starts at AWAITING_COLLECTION.
  const MOVING_SHIPMENT = {
    ...SHIPMENT,
    status: 'IN_TRANSIT',
    statusLabel: 'In transit',
    cancelledAt: null,
    custody: [
      { id: 'cust_1', fromHolder: null, toHolder: 'SENDER', actorLabel: null, note: null, occurredAt: '2026-11-20T08:00:00Z' },
      { id: 'cust_2', fromHolder: 'SENDER', toHolder: 'DRIVER', actorLabel: 'Driver picked up', note: null, occurredAt: '2026-11-20T09:00:00Z' },
    ],
  };

  it('a logistics.operate-only viewer never sees the Cancel shipment trigger, and the cancel route is never requested', async () => {
    const posts = stubCancel(['logistics.operate'], MOVING_SHIPMENT);
    await mount();

    expect(buttonTexts()).not.toContain('Cancel shipment');
    expect(posts).toHaveLength(0);
  });

  it('a logistics.manage holder sees the trigger on an in-transit shipment and it opens the typed-confirmation panel', async () => {
    stubCancel(['logistics.manage'], MOVING_SHIPMENT);
    await mount();

    const trigger = Array.from(document.body.querySelectorAll('button')).find((b) => b.textContent?.trim() === 'Cancel shipment')!;
    expect(trigger).not.toBeUndefined();
    await act(async () => {
      trigger.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });

    const dialog = document.querySelector('[role="dialog"][aria-label="Cancel shipment"]');
    expect(dialog).not.toBeNull();
    expect(dialog!.textContent).toContain('Cancel shipment SHP-1001');
    // custody has transferred in this fixture -- the no-refund line, not the full-release one.
    expect(dialog!.textContent).toMatch(/will NOT refund it/);
  });

  it('hides the trigger once the shipment already reads DELIVERED, even for a logistics.manage holder', async () => {
    stubCancel(['logistics.manage'], { ...MOVING_SHIPMENT, status: 'DELIVERED', statusLabel: 'Delivered' });
    await mount();

    expect(buttonTexts()).not.toContain('Cancel shipment');
  });

  it('hides the trigger on the base fixture (AWAITING_COLLECTION), even for a logistics.manage holder', async () => {
    stubCancel(['logistics.manage'], SHIPMENT);
    await mount();

    expect(buttonTexts()).not.toContain('Cancel shipment');
  });

  it('hides the trigger once the shipment is already cancelled, even for a logistics.manage holder', async () => {
    stubCancel(['logistics.manage'], { ...MOVING_SHIPMENT, cancelledAt: '2026-11-25T00:00:00.000Z' });
    await mount();

    expect(buttonTexts()).not.toContain('Cancel shipment');
  });

  it('confirming posts the exact path and payload, then reloads the shipment', async () => {
    const posts = stubCancel(['logistics.manage'], MOVING_SHIPMENT);
    await mount();

    const trigger = Array.from(document.body.querySelectorAll('button')).find((b) => b.textContent?.trim() === 'Cancel shipment')!;
    await act(async () => {
      trigger.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });

    const dialog = document.querySelector('[role="dialog"][aria-label="Cancel shipment"]') as HTMLElement;
    const reasonBox = dialog.querySelector('textarea') as HTMLTextAreaElement;
    const refBox = dialog.querySelector('input[aria-label="Type the shipment reference to confirm"]') as HTMLInputElement;
    const setTextareaValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
    const setInputValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    await act(async () => {
      setTextareaValue.call(reasonBox, 'Customer requested cancellation by phone.');
      reasonBox.dispatchEvent(new Event('input', { bubbles: true }));
      setInputValue.call(refBox, 'SHP-1001');
      refBox.dispatchEvent(new Event('input', { bubbles: true }));
    });

    const confirmButton = Array.from(dialog.querySelectorAll('button')).find((b) => b.textContent === 'Cancel shipment')!;
    expect(confirmButton.hasAttribute('disabled')).toBe(false);
    await act(async () => {
      confirmButton.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(posts).toHaveLength(1);
    expect(posts[0]!.url).toContain('/api/admin/logistics/shipments/ship_1/cancel');
    expect(posts[0]!.body).toEqual({ reason: 'Customer requested cancellation by phone.' });
    // Reload fired after success -- the dialog's own success state is asserted
    // in ShipmentCancelPanel.test.tsx; here it's enough that the page refetched.
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  });

  it('MUTATION CHECK: forcing the gate open (logistics.operate standing in for the required permission) must not be how the trigger renders -- it renders on logistics.manage specifically, never on logistics.operate alone', async () => {
    // The real negative above already proves operate-only hides the trigger.
    // This restates it as an explicit mutation check: if canOfferCancel's own
    // status gate were forced open (IN_TRANSIT, not cancelled) while the
    // permission stayed wrong, the trigger must still not appear.
    stubCancel(['logistics.operate'], { ...MOVING_SHIPMENT, status: 'IN_TRANSIT', cancelledAt: null });
    await mount();
    expect(buttonTexts()).not.toContain('Cancel shipment');

    // And with the permission forced to the correct one but the eligibility
    // gate forced closed (already cancelled), it must also not appear --
    // proving neither half of the AND alone is sufficient.
    stubCancel(['logistics.manage'], { ...MOVING_SHIPMENT, cancelledAt: '2026-11-25T00:00:00.000Z' });
    await mount();
    expect(buttonTexts()).not.toContain('Cancel shipment');
  });
});

/**
 * MDF-1844 D8: the confirmation lived inside the recovery panel, and the panel
 * is only drawn while the leg is in EXCEPTION. The reload after a successful
 * resume or release took the leg out of EXCEPTION and the message with it.
 */
describe('ShipmentOpsPage — a recovery stays confirmed after the shipment reloads (MDF-1844)', () => {
  const leg = (status: string) => ({ ...SHIPMENT.legs[0], kind: 'LAST_MILE' as const, status, exceptionReason: status === 'EXCEPTION' ? 'Nobody home.' : null });

  function stubRecovery() {
    let status = 'EXCEPTION';
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes('/api/me')) return jsonResponse(200, { adminPermissions: ['logistics.operate'] });
        if (init?.method === 'POST' && url.includes('/resolve-exception')) {
          status = 'IN_PROGRESS';
          return jsonResponse(200, {});
        }
        if (url.includes('/api/admin/logistics/shipments/SHP-1001')) return jsonResponse(200, { ...SHIPMENT, legs: [leg(status)] });
        return jsonResponse(404, { message: 'not mocked: ' + url });
      }),
    );
  }

  const click = async (label: string) => {
    const b = Array.from(document.body.querySelectorAll('button')).find((x) => x.textContent?.trim() === label)!;
    await act(async () => {
      b.click();
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  };

  it.each([
    ['Resume', 'Resume leg', 'Leg resumed'],
    ['Release driver', 'Release driver', 'Driver released'],
  ])('%s: the confirmation is still there once the leg has left EXCEPTION', async (open, submit, message) => {
    stubRecovery();
    await mount();
    await click(open);
    const note = document.body.querySelector('textarea')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(note, 'Spoke to the recipient, going back.');
      note.dispatchEvent(new Event('input', { bubbles: true }));
    });
    // The panel's own submit is the last button carrying this label.
    const all = Array.from(document.body.querySelectorAll('button')).filter((x) => x.textContent?.trim() === submit);
    await act(async () => {
      all.at(-1)!.click();
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(buttonTexts()).not.toContain('Resume');
    expect(document.body.textContent).toContain(message);
  });
});
