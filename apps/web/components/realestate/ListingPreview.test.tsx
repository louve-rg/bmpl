// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// Capture exactly what the map is handed. next/dynamic is replaced by a synchronous stand-in.
const mapCalls: Array<{ points: Array<Record<string, unknown>> }> = [];
vi.mock('next/dynamic', () => ({
  default: () =>
    function FakeMap(props: { points: Array<Record<string, unknown>> }) {
      mapCalls.push(props);
      return <div data-testid="fake-map" />;
    },
}));

const { ListingPreview } = await import('./ListingPreview');

let root: Root | null = null;
let host: HTMLDivElement | null = null;
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
  mapCalls.length = 0;
});

function listing(over: Record<string, unknown>) {
  return {
    id: 'p1', title: 'A villa', slug: 'a-villa', reference: 'R', status: 'DRAFT', purpose: 'FOR_SALE', propertyType: 'HOUSE',
    description: 'A lovely family home.', priceMinor: 1000000, currency: 'BZD', rentalPeriod: null, negotiable: false,
    district: 'BELIZE', locality: 'Belize City', generalAddress: null, latitude: 17.123456, longitude: -88.654321,
    locationVisibility: 'APPROXIMATE_MAP', bedrooms: null, bathrooms: null, propertySize: null, areaUnit: null,
    amenities: [], utilities: [], images: [], ...over,
  };
}
function render(over: Record<string, unknown>) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => {
    root!.render(<ListingPreview listing={listing(over) as never} />);
  });
  return host;
}

describe('ListingPreview — location as customers see it (MDF-1801)', () => {
  it.each(['APPROXIMATE_MAP', 'EXACT_ADDRESS'])('%s: the map gets the ~1 km point, and the raw pin is never handed to it', (vis) => {
    const el = render({ locationVisibility: vis });
    expect(el.querySelector('[data-testid="fake-map"]')).not.toBeNull();
    expect(mapCalls.length).toBeGreaterThan(0);
    for (const call of mapCalls) {
      expect(call.points).toHaveLength(1);
      expect(call.points[0]).toMatchObject({ latitude: 17.12, longitude: -88.65 });
      // The owner's real pin must not appear anywhere in what the map received.
      const sent = JSON.stringify(call.points);
      expect(sent).not.toContain('17.123456');
      expect(sent).not.toContain('88.654321');
    }
  });

  it.each(['DISTRICT_ONLY', 'LOCALITY_ONLY'])('%s with a pin: no map, and it says why', (vis) => {
    const el = render({ locationVisibility: vis });
    expect(el.querySelector('[data-testid="fake-map"]')).toBeNull();
    expect(mapCalls).toHaveLength(0);
    expect(el.querySelector('[data-testid="preview-no-map"]')?.textContent).toMatch(/No map is shown\. Customers see only the location line/);
  });

  it('a map tier with no pin: no map, says no pin has been placed', () => {
    const el = render({ latitude: null, longitude: null });
    expect(el.querySelector('[data-testid="fake-map"]')).toBeNull();
    expect(el.querySelector('[data-testid="preview-no-map"]')?.textContent).toMatch(/no pin has been placed/);
  });
});
