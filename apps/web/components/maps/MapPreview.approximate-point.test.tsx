// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MapPreview } from './MapPreview';
import { approximateMapPoint } from '../../lib/property-map';
import type { PropertyLocation } from '../../lib/realestate';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/**
 * MDF-1775 (Toby's gap): the only existing bare-single-point case in this
 * suite (MapPreview.load-error.test.tsx) exercises that shape solely on the
 * `import('leaflet')`-rejects path. Nothing asserted a pin actually appears
 * for the SUCCESS path with the exact shape the public property detail page
 * feeds it -- `approximateMapPoint()` (lib/property-map.ts) returns
 * `{ latitude, longitude, label: 'Approximate area' }` with no `letter` and
 * no `kind` at all, unlike every point in MapPreview.marker-testid.test.tsx
 * (the unrelated SHIP-H shipping-route-map suite, which always sets both).
 * `markerIcon()` falls back to the plain-pin SVG branch when both are
 * absent -- confirmed here by mounting, not just by reading the source.
 */
const markerCalls: Array<{ latlng: [number, number]; icon: { html: string } }> = [];
const popupCalls: string[] = [];
const setViewCalls: Array<[number, number, number]> = [];
vi.mock('leaflet', () => {
  function fakeMarker(latlng: [number, number], opts: { icon: { html: string } }) {
    markerCalls.push({ latlng, icon: opts.icon });
    const marker: { addTo: ReturnType<typeof vi.fn>; on: ReturnType<typeof vi.fn>; bindPopup: ReturnType<typeof vi.fn>; openPopup: ReturnType<typeof vi.fn> } = {
      addTo: vi.fn(),
      on: vi.fn(),
      bindPopup: vi.fn((label: string) => {
        popupCalls.push(label);
        return marker;
      }),
      openPopup: vi.fn(),
    };
    marker.addTo.mockReturnValue(marker);
    marker.on.mockReturnValue(marker);
    return marker;
  }
  function fakeMap() {
    return {
      setView: vi.fn((latlng: [number, number], zoom: number) => setViewCalls.push([latlng[0], latlng[1], zoom])),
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
    divIcon: vi.fn((opts: { html: string }) => opts),
    marker: vi.fn(fakeMarker),
    latLngBounds: vi.fn(() => ({})),
  };
  return { default: L };
});
vi.mock('leaflet/dist/leaflet.css', () => ({}));

let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  document.body.innerHTML = '';
  root = null;
  container = null;
  markerCalls.length = 0;
  popupCalls.length = 0;
  setViewCalls.length = 0;
  vi.clearAllMocks();
});

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

function mount() {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
}

describe('MapPreview renders a pin for a bare approximate-location point (no letter, no kind)', () => {
  it('places exactly one marker, centers on it, and shows no load-error text', async () => {
    const location: PropertyLocation = { visibility: 'APPROXIMATE_MAP', district: 'BELIZE', latitude: 17.4957, longitude: -88.1877 };
    const point = approximateMapPoint(location);
    expect(point).toEqual({ latitude: 17.5, longitude: -88.19, label: 'Approximate area' });

    mount();
    act(() => {
      root!.render(<MapPreview points={[point!]} />);
    });
    await flush();

    expect(markerCalls).toHaveLength(1);
    expect(markerCalls[0]!.latlng).toEqual([17.5, -88.19]);
    expect(popupCalls).toEqual(['Approximate area']);
    expect(setViewCalls).toEqual([[17.5, -88.19, 15]]);
    // Plain-pin fallback: no letter, no kind -> the ADDRESS SVG pin branch.
    expect(markerCalls[0]!.icon.html).toContain('data-kind="ADDRESS"');
    expect(markerCalls[0]!.icon.html).toContain('data-letter=""');
    expect(markerCalls[0]!.icon.html).toContain('<svg');
    expect(container!.textContent).not.toContain('couldn’t load');
  });
});
