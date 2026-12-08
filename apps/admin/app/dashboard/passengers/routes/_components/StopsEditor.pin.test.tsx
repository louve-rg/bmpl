// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { StopsEditor } from './StopsEditor';
import { stopsToDrafts, stopsToPayload, type StopDraft } from '../_lib/route-form';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/**
 * MDF-admin-pins: proves the ported LocationPicker, now wired into
 * StopsEditor.tsx in place of raw latitude/longitude number inputs, actually
 * persists a stop's pin through the component's own onChange contract.
 * `route-form.test.ts`'s "a pin placed on the map survives the round trip
 * to the API payload" already proves the OTHER half: that a StopDraft's
 * `coordinates` carries unchanged through stopsToDrafts/stopsToPayload
 * (what the API actually receives). Together the two prove the same claim
 * hubs/page.pin.test.tsx proves for a terminal: a pin placed on the map is
 * what is sent, and what is stored is what the picker is seeded with again.
 *
 * Same fake Leaflet shape as hubs/page.pin.test.tsx and web's
 * PropertyForm.test.tsx. Exercised directly against StopsEditor (not the
 * full route-detail page) so the only thing under test is the editor's own
 * wiring, consistent with "test the component you changed."
 */
let clickHandler: ((e: { latlng: { lat: number; lng: number } }) => void) | null = null;
vi.mock('leaflet', () => {
  function fakeMarker() {
    const marker = { addTo: vi.fn(), on: vi.fn(), setLatLng: vi.fn(), getLatLng: vi.fn(() => ({ lat: 0, lng: 0 })), remove: vi.fn() };
    marker.addTo.mockReturnValue(marker);
    marker.on.mockReturnValue(marker);
    return marker;
  }
  function fakeMap() {
    return {
      setView: vi.fn(),
      on: vi.fn((event: string, handler: (e: { latlng: { lat: number; lng: number } }) => void) => {
        if (event === 'click') clickHandler = handler;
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

let root: Root | null = null;
let container: HTMLDivElement | null = null;

async function waitForNoPulse(timeoutMs = 12000) {
  const deadline = Date.now() + timeoutMs;
  while (container!.innerHTML.includes('animate-pulse')) {
    if (Date.now() >= deadline) throw new Error('waitForNoPulse: never cleared');
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10));
    });
  }
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

async function waitForMapClick(timeoutMs = 12000) {
  const deadline = Date.now() + timeoutMs;
  while (!clickHandler) {
    if (Date.now() >= deadline) throw new Error('waitForMapClick: never registered');
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10));
    });
  }
  return clickHandler;
}

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  clickHandler = null;
  vi.unstubAllGlobals();
});

describe('StopsEditor — a pin dropped on a stop\'s map reaches onChange, and the loaded pin seeds the picker back (MDF-admin-pins)', () => {
  it('tapping the map calls onChange with the tapped coordinates, on the right stop', async () => {
    const stops = stopsToDrafts([
      { district: 'CAYO', city: 'Stop One', name: 'First' },
      { district: 'BELIZE', city: 'Stop Two', name: null },
    ]);
    let latest: StopDraft[] = stops;
    const onChange = vi.fn((next: StopDraft[]) => {
      latest = next;
    });

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(<StopsEditor stops={stops} onChange={onChange} errors={{}} />);
    });
    await waitForNoPulse();
    const click = await waitForMapClick();

    await act(async () => {
      click({ latlng: { lat: 17.1, lng: -88.2 } });
    });

    expect(onChange).toHaveBeenCalled();
    // The FIRST stop's picker is the one built -- StopsEditor renders one
    // map per stop in order, and only one is tapped here.
    expect(latest[0]!.coordinates).toEqual({ latitude: 17.1, longitude: -88.2 });
    expect(latest[1]!.coordinates).toBeNull();

    // The other half of the round trip (already proven at the data layer in
    // route-form.test.ts, re-stated here against THIS exact `latest` so the
    // two tests can't silently drift apart): what the picker produced is
    // exactly what the API PUT would carry.
    expect(stopsToPayload(latest)).toEqual([
      { district: 'CAYO', city: 'Stop One', name: 'First', latitude: 17.1, longitude: -88.2 },
      { district: 'BELIZE', city: 'Stop Two' },
    ]);
  });

  it('a stop loaded with a saved pin seeds the picker with it, not blank', async () => {
    const stops = stopsToDrafts([{ district: 'TOLEDO', city: 'Pinned Stop', name: null, latitude: 16.25, longitude: -88.75 }]);

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(<StopsEditor stops={stops} onChange={vi.fn()} errors={{}} />);
    });
    await waitForNoPulse();
    await waitForMapClick();

    const L = (await import('leaflet')).default as unknown as { marker: ReturnType<typeof vi.fn> };
    expect(L.marker).toHaveBeenCalledWith([16.25, -88.75], expect.anything());
    expect(container.textContent).toContain('16.250000, -88.750000');
  });
});
