// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import HubsPage from './page';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/**
 * MDF-admin-pins: proves the ported LocationPicker (./../../../../components
 * /maps/LocationPicker.tsx) actually persists a terminal's pin, not just that
 * it renders one. A map renders with no network call either way; the only
 * claim worth a test is that a pin PLACED on the map is what the server
 * receives, and that an EXISTING pin reloaded from the server is what the
 * picker shows back on reopening Edit — the round trip the owner named as
 * the pass/fail bar for this task.
 *
 * Same fake Leaflet shape as apps/web's LocationPicker.test.tsx /
 * PropertyForm.test.tsx: jsdom has no real canvas for Leaflet to render
 * into, so the map is faked down to `on('click', handler)` and the handler
 * captured so a test can call it directly, exactly as a tap on the map
 * would.
 */
// The page builds TWO independent LocationPicker maps at once (the always-
// present "Add a terminal" create form, and -- once Edit is clicked -- the
// edit panel's own picker). A single shared `clickHandler` variable raced
// between them: whichever map's `on('click', ...)` ran LAST silently won,
// which is the CREATE form's map on initial mount and, non-deterministically,
// either map again once the edit panel's own picker finishes its async
// `import('leaflet')`. Tracking every registered handler in order and
// addressing the one that belongs to a SPECIFIC map build (by the order its
// `L.map(...)` call happened) is what makes this test actually target the
// edit panel's picker rather than whichever one happened to register last.
const clickHandlers: Array<(e: { latlng: { lat: number; lng: number } }) => void> = [];
vi.mock('leaflet', () => {
  function fakeMarker() {
    const marker = { addTo: vi.fn(), on: vi.fn(), setLatLng: vi.fn(), getLatLng: vi.fn(() => ({ lat: 0, lng: 0 })), remove: vi.fn() };
    marker.addTo.mockReturnValue(marker);
    marker.on.mockReturnValue(marker);
    return marker;
  }
  function fakeMap() {
    let onClick: ((e: { latlng: { lat: number; lng: number } }) => void) | null = null;
    return {
      setView: vi.fn(),
      on: vi.fn((event: string, handler: (e: { latlng: { lat: number; lng: number } }) => void) => {
        if (event === 'click' && !onClick) {
          onClick = handler;
          clickHandlers.push(handler);
        }
      }),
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
    circle: vi.fn(() => ({ addTo: vi.fn().mockReturnThis(), remove: vi.fn(), getBounds: vi.fn(() => ({})) })),
    Marker: { prototype: { options: {} as Record<string, unknown> } },
  };
  return { default: L };
});
vi.mock('leaflet/dist/leaflet.css', () => ({}));

const HUB = {
  id: 'hub_1',
  code: 'SPA',
  name: 'San Pedro Airstrip',
  type: 'AIRSTRIP',
  district: 'BELIZE',
  city: 'San Pedro',
  addressLine1: null,
  addressLine2: null,
  latitude: null,
  longitude: null,
  modes: ['AIR'],
  instructions: null,
  contactName: null,
  contactPhone: null,
  courierFeeMinor: 500,
  isActive: true,
  isTest: false,
};

let root: Root | null = null;
let container: HTMLDivElement | null = null;

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

/** `hub` is mutable so a test can simulate "the server now holds the saved
 *  pin" and reload the page against that updated state — the second half of
 *  the round trip (reopen edit, see the saved pin come back). */
function stubFetch(hub: typeof HUB) {
  const patches: Array<{ url: string; body: unknown }> = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/api/admin/logistics/hubs/hub_1/hours')) {
        return jsonResponse(200, { hubId: 'hub_1', days: [], exceptions: [] });
      }
      if (url.includes('/api/admin/logistics/hubs/hub_1') && init?.method === 'PATCH') {
        const body = init.body ? JSON.parse(String(init.body)) : null;
        patches.push({ url, body });
        // Mutate the fixture itself, same as the real API would persist it —
        // the NEXT `load()` (fired by the page right after a successful
        // save) must see this, or the round trip isn't actually being
        // tested, only the single PATCH call in isolation.
        Object.assign(hub, body);
        return jsonResponse(200, hub);
      }
      if (url.includes('/api/admin/logistics/hubs')) return jsonResponse(200, [hub]);
      if (url.includes('/api/me')) return jsonResponse(200, { adminPermissions: ['logistics.manage'] });
      return jsonResponse(404, { message: 'not mocked: ' + url });
    }),
  );
  return patches;
}

async function mount() {
  document.body.innerHTML = '<div id="root"></div>';
  container = document.getElementById('root') as HTMLDivElement;
  root = createRoot(container);
  await act(async () => {
    root!.render(<HubsPage />);
  });
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
}

async function waitForNoPulse(timeoutMs = 12000) {
  const deadline = Date.now() + timeoutMs;
  while (document.body.innerHTML.includes('animate-pulse')) {
    if (Date.now() >= deadline) throw new Error('waitForNoPulse: never cleared');
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10));
    });
  }
  // LocationPicker's own map-build effect is also async (dynamic `import('leaflet')`).
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

function clickButton(text: string) {
  const btn = Array.from(document.body.querySelectorAll<HTMLButtonElement>('button')).find((b) => b.textContent?.trim() === text);
  if (!btn) throw new Error(`button "${text}" not found`);
  btn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
}

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  document.body.innerHTML = '';
  root = null;
  container = null;
  clickHandlers.length = 0;
  vi.unstubAllGlobals();
});

/** Waits until the map build at `index` (0 = the first one built on the
 *  page, 1 = the second, …) has registered its click handler, then returns
 *  it — the only reliable way to address a specific picker's map when more
 *  than one is live on the page at once. */
async function waitForMapBuild(index: number, timeoutMs = 12000): Promise<(e: { latlng: { lat: number; lng: number } }) => void> {
  const deadline = Date.now() + timeoutMs;
  while (clickHandlers.length <= index) {
    if (Date.now() >= deadline) throw new Error(`waitForMapBuild: still only ${clickHandlers.length} map(s) after ${timeoutMs}ms`);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10));
    });
  }
  return clickHandlers[index]!;
}

describe('HubsPage — terminal pin persists across edit/reload (MDF-admin-pins)', () => {
  it('a pin dropped on the map in Edit is what the server receives, and reopening Edit afterwards shows that exact pin back', async () => {
    const hub = { ...HUB };
    const patches = stubFetch(hub);
    await mount();
    // The always-present "Add a terminal" create form builds its own map on
    // mount (map build #0) — the edit panel's map, built below, is a SECOND,
    // independent one (#1). Both exist on the page at once.
    await waitForMapBuild(0);

    await act(async () => {
      clickButton('Edit');
    });
    await waitForNoPulse();
    const editMapClick = await waitForMapBuild(1);

    await act(async () => {
      editMapClick({ latlng: { lat: 17.123456, lng: -88.654321 } });
    });

    // The create form's OWN picker (map build #0) was never touched, so it
    // still shows "No pin yet" -- this string can only have come from the
    // edit panel's picker, which is the one `editMapClick` actually targeted.
    expect(document.body.textContent).toContain('17.123456, -88.654321');

    await act(async () => {
      clickButton('Save changes');
      await new Promise((r) => setTimeout(r, 0));
    });

    // The PATCH is the first half of the round trip — the server received
    // exactly the pin that was tapped, not an undefined/omitted value and
    // not a rounded or truncated one.
    const patch = patches.find((p) => p.url.includes('/hub_1'));
    expect(patch?.body).toMatchObject({ latitude: 17.123456, longitude: -88.654321 });

    // Second half: close and reopen Edit against the now-updated fixture
    // (load() re-fetched it after save) and confirm the picker is SEEDED
    // with the saved pin, not blank and not the old value.
    await act(async () => {
      clickButton('Edit');
    });
    await waitForNoPulse();
    await waitForMapBuild(2);

    const L = (await import('leaflet')).default as unknown as { marker: ReturnType<typeof vi.fn> };
    expect(L.marker).toHaveBeenCalledWith([17.123456, -88.654321], expect.anything());
    expect(document.body.textContent).toContain('17.123456, -88.654321');
  });
});
