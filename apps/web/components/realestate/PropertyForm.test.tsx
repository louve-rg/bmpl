// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ManagedProperty } from '../../lib/realestate';

// react-dom's act() checks this flag; same convention as
// app/dashboard/store/page.test.tsx and LocationPicker's own tests.
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// PropertyForm renders LocationPicker, which touches real Leaflet -- real
// Leaflet needs a real browser canvas/viewport jsdom does not provide (same
// minimal fake as LocationPicker.test.tsx / the store page's own test).
let clickHandler: ((e: { latlng: { lat: number; lng: number } }) => void) | null = null;
vi.mock('leaflet', () => {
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
    marker: vi.fn(() => ({ addTo: vi.fn().mockReturnThis(), on: vi.fn().mockReturnThis(), setLatLng: vi.fn(), getLatLng: vi.fn(), remove: vi.fn() })),
    latLngBounds: vi.fn(() => ({})),
    circle: vi.fn(() => ({ addTo: vi.fn().mockReturnThis(), remove: vi.fn(), getBounds: vi.fn(() => ({})) })),
    Marker: { prototype: { options: {} as Record<string, unknown> } },
  };
  return { default: L };
});
vi.mock('leaflet/dist/leaflet.css', () => ({}));

const apiGet = vi.fn();
vi.mock('../../lib/api', () => ({
  api: { get: (...args: unknown[]) => apiGet(...args) },
}));

const { PropertyForm } = await import('./PropertyForm');

function managedProperty(overrides: Partial<ManagedProperty> = {}): ManagedProperty {
  return {
    id: 'p1',
    title: 'A villa',
    slug: 'a-villa',
    reference: 'REF-1',
    status: 'DRAFT',
    purpose: 'FOR_SALE',
    propertyType: 'HOUSE',
    description: 'A lovely family home.',
    priceMinor: 1000000,
    currency: 'BZD',
    rentalPeriod: null,
    negotiable: false,
    district: 'BELIZE',
    locality: 'Belize City',
    generalAddress: null,
    latitude: null,
    longitude: null,
    locationVisibility: 'DISTRICT_ONLY',
    bedrooms: null,
    bathrooms: null,
    halfBathrooms: null,
    parkingSpaces: null,
    propertySize: null,
    landSize: null,
    areaUnit: null,
    yearBuilt: null,
    furnishing: null,
    tenure: null,
    petPolicy: null,
    availabilityDate: null,
    leaseTerm: null,
    condition: null,
    videoUrl: null,
    authorityVerified: false,
    moderationReason: null,
    viewCount: 0,
    publishedAt: null,
    soldAt: null,
    rentedAt: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    amenities: [],
    utilities: [],
    images: [],
    documents: [],
    statusHistory: [],
    priceHistory: [],
    assignments: [],
    owner: { id: 'o1', name: 'Owner', phone: null, email: null },
    agent: null,
    agency: null,
    ...overrides,
  };
}

let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(() => {
  if (root) act(() => root!.unmount());
  if (container) container.remove();
  root = null;
  container = null;
  clickHandler = null;
  apiGet.mockReset();
});

/** Same polling wait as AddressField.test.tsx / checkout/page.test.tsx — the
 *  real next/dynamic-wrapped LocationPicker settles on a timer tick, not a
 *  microtask. */
async function waitForNoPulse(el: HTMLElement, timeoutMs = 12000) {
  const deadline = Date.now() + timeoutMs;
  while (el.innerHTML.includes('animate-pulse')) {
    if (Date.now() >= deadline) {
      throw new Error(`waitForNoPulse: "animate-pulse" never cleared within ${timeoutMs}ms`);
    }
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10));
    });
  }
}

/** React patches the instance's own `value` setter to track the "last known"
 *  value for change detection; setting `.value` directly hits that patched
 *  setter and leaves nothing for React to diff, so the subsequent `input`
 *  event fires with no detected change. Using the underlying prototype
 *  setter bypasses the patch, the same trick `fireEvent.change` relies on. */
function setNativeValue(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')!.set!;
  setter.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
}

async function render(el: React.ReactElement) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(el);
  });
  await waitForNoPulse(container);
  // LocationPicker's own map-build effect is also async (dynamic `import('leaflet')`).
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe('PropertyForm — location pin', () => {
  it('no longer renders raw latitude/longitude text inputs', async () => {
    await render(<PropertyForm submitLabel="Save" onSubmit={async () => {}} />);
    expect(container!.textContent).not.toContain('Latitude (optional)');
    expect(container!.textContent).not.toContain('Longitude (optional)');
    // The map picker is there in its place.
    expect(container!.textContent).toContain('Exact pin (private)');
  });

  it('seeds the picker with an existing listing\'s saved coordinates on edit', async () => {
    const L = (await import('leaflet')).default as unknown as { marker: ReturnType<typeof vi.fn> };
    const initial = managedProperty({ latitude: 17.123456, longitude: -88.654321 });
    await render(<PropertyForm initial={initial} submitLabel="Save" onSubmit={async () => {}} />);
    // The seeded pin is placed on the live map (place() -> L.marker(...)).
    expect(L.marker).toHaveBeenCalledWith([17.123456, -88.654321], expect.anything());
    // And the coordinate is shown back to the owner/agent, not hidden.
    expect(container!.textContent).toContain('17.123456, -88.654321');
  });

  it('dropping a pin on the map is what the saved listing receives — not a typed number', async () => {
    let submitted: Record<string, unknown> | null = null;
    await render(
      <PropertyForm
        submitLabel="Save"
        onSubmit={async (body) => {
          submitted = body as unknown as Record<string, unknown>;
        }}
      />,
    );
    expect(clickHandler).not.toBeNull();
    act(() => {
      clickHandler!({ latlng: { lat: 17.5, lng: -88.2 } });
    });

    const titleInput = container!.querySelector('input') as HTMLInputElement;
    await act(async () => {
      setNativeValue(titleInput, 'A real listing title');
    });
    const textarea = container!.querySelector('textarea') as HTMLTextAreaElement;
    await act(async () => {
      setNativeValue(textarea, 'A description that is definitely at least twenty characters long.');
    });
    const form = container!.querySelector('form') as HTMLFormElement;
    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });

    expect(submitted).not.toBeNull();
    expect(submitted!.latitude).toBe(17.5);
    expect(submitted!.longitude).toBe(-88.2);
  });
});

describe('PropertyForm — pin versus visibility (MDF-1775)', () => {
  const notice = () => container!.querySelector('[data-testid="pin-hidden-notice"]');
  const buttonByText = (t: string) =>
    Array.from(container!.querySelectorAll('button')).find((b) => b.textContent?.trim() === t) as HTMLButtonElement | undefined;
  const visibilitySelect = () =>
    Array.from(container!.querySelectorAll('select')).find((s) => Array.from(s.options).some((o) => o.value === 'APPROXIMATE_MAP')) as HTMLSelectElement;

  it.each(['DISTRICT_ONLY', 'LOCALITY_ONLY'] as const)('warns when a saved pin would be hidden by %s', async (vis) => {
    await render(
      <PropertyForm initial={managedProperty({ latitude: 17.1, longitude: -88.6, locationVisibility: vis })} submitLabel="Save" onSubmit={async () => {}} />,
    );
    expect(notice()).not.toBeNull();
    expect(container!.textContent).toContain('Your pin will not be shown on the public map');
  });

  it.each(['APPROXIMATE_MAP', 'EXACT_ADDRESS'] as const)('does not warn when %s already shows the pin', async (vis) => {
    await render(
      <PropertyForm initial={managedProperty({ latitude: 17.1, longitude: -88.6, locationVisibility: vis })} submitLabel="Save" onSubmit={async () => {}} />,
    );
    expect(notice()).toBeNull();
  });

  it('does not warn when there is no pin, even on a hidden setting', async () => {
    await render(<PropertyForm initial={managedProperty({ locationVisibility: 'LOCALITY_ONLY' })} submitLabel="Save" onSubmit={async () => {}} />);
    expect(notice()).toBeNull();
  });

  it('starts warning the moment a pin is dropped, and one click picks a map setting', async () => {
    await render(<PropertyForm initial={managedProperty({ locationVisibility: 'LOCALITY_ONLY' })} submitLabel="Save" onSubmit={async () => {}} />);
    expect(notice()).toBeNull();
    act(() => {
      clickHandler!({ latlng: { lat: 17.5, lng: -88.2 } });
    });
    expect(notice()).not.toBeNull();
    // Nothing changed on its own: the owner still has the hidden setting until they press.
    expect(visibilitySelect().value).toBe('LOCALITY_ONLY');
    await act(async () => {
      buttonByText('Show an approximate map')!.click();
    });
    expect(visibilitySelect().value).toBe('APPROXIMATE_MAP');
    expect(notice()).toBeNull();
  });

  it('never changes an existing listing\'s visibility by itself', async () => {
    await render(
      <PropertyForm initial={managedProperty({ latitude: 17.1, longitude: -88.6, locationVisibility: 'LOCALITY_ONLY' })} submitLabel="Save" onSubmit={async () => {}} />,
    );
    expect(visibilitySelect().value).toBe('LOCALITY_ONLY');
  });
});

describe('PropertyForm — visibility option labels (MDF-1775, MDF-1793)', () => {
  it('EXACT_ADDRESS is labelled for what it publishes; stored values are unchanged', async () => {
    await render(<PropertyForm submitLabel="Save" onSubmit={async () => {}} />);
    const sel = Array.from(container!.querySelectorAll('select')).find((s) =>
      Array.from(s.options).some((o) => o.value === 'APPROXIMATE_MAP'),
    ) as HTMLSelectElement;
    const byValue = Object.fromEntries(Array.from(sel.options).map((o) => [o.value, o.textContent]));
    expect(byValue.EXACT_ADDRESS).toBe('Approximate map + general address');
    expect(byValue.APPROXIMATE_MAP).toBe('Approximate map (about 1 km)');
    expect(Object.keys(byValue)).toEqual(['DISTRICT_ONLY', 'LOCALITY_ONLY', 'APPROXIMATE_MAP', 'EXACT_ADDRESS']);
    // MDF-1793: the text under the dropdown predicts the public page and never promises an exact pin.
    const help = () => container!.querySelector('[data-testid="visibility-help"]')!.textContent!;
    expect(help()).toContain('No map');
    await act(async () => {
      sel.value = 'EXACT_ADDRESS';
      sel.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(help()).toContain('about 1 km');
    expect(help()).toContain('general address');
    expect(help()).toContain('exact pin is never shown');
    // The separate free-text field keeps its own name.
    expect(container!.textContent).toContain('General address (public)');
  });
});

describe('PropertyForm — widening visibility is a deliberate second step (MDF-1801)', () => {
  const pin = { latitude: 17.1, longitude: -88.6 };
  const visSelect = () =>
    Array.from(container!.querySelectorAll('select')).find((s) => Array.from(s.options).some((o) => o.value === 'APPROXIMATE_MAP')) as HTMLSelectElement;
  const dialogText = () => document.body.querySelector('[role="alertdialog"]')?.textContent ?? null;
  const dialogButton = (t: string) =>
    Array.from(document.body.querySelectorAll('[role="alertdialog"] button')).find((b) => b.textContent?.trim() === t) as HTMLButtonElement | undefined;
  async function choose(value: string) {
    await act(async () => {
      visSelect().value = value;
      visSelect().dispatchEvent(new Event('change', { bubbles: true }));
    });
  }
  async function save() {
    await act(async () => {
      container!.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
  }

  it('hidden -> map tier with a pin asks first, naming the ~1 km area, and saves nothing until confirmed', async () => {
    const onSubmit = vi.fn(async () => {});
    await render(<PropertyForm initial={managedProperty({ ...pin, locationVisibility: 'LOCALITY_ONLY' })} submitLabel="Save" onSubmit={onSubmit} />);
    await choose('APPROXIMATE_MAP');
    await save();
    expect(onSubmit).not.toHaveBeenCalled();
    expect(dialogText()).toMatch(/everyone will be able to see a map of the area around your pin \(about 1 km, never the exact pin\)/);
    await act(async () => dialogButton('Yes, show the map')!.click());
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect((onSubmit.mock.calls[0] as unknown[])[0]).toMatchObject({ locationVisibility: 'APPROXIMATE_MAP' });
  });

  it('declining keeps nothing saved', async () => {
    const onSubmit = vi.fn(async () => {});
    await render(<PropertyForm initial={managedProperty({ ...pin, locationVisibility: 'DISTRICT_ONLY' })} submitLabel="Save" onSubmit={onSubmit} />);
    await choose('EXACT_ADDRESS');
    await save();
    expect(dialogText()).toContain('general address you typed');
    await act(async () => dialogButton('Keep it private')!.click());
    expect(onSubmit).not.toHaveBeenCalled();
    expect(dialogText()).toBeNull();
  });

  it.each([
    ['hidden -> hidden', 'DISTRICT_ONLY', 'LOCALITY_ONLY', true],
    ['map -> map', 'APPROXIMATE_MAP', 'EXACT_ADDRESS', true],
    ['map -> hidden (narrowing)', 'EXACT_ADDRESS', 'DISTRICT_ONLY', true],
    ['hidden -> map but NO pin (nothing is exposed)', 'DISTRICT_ONLY', 'APPROXIMATE_MAP', false],
  ] as const)('%s saves without asking', async (_n, from, to, withPin) => {
    const onSubmit = vi.fn(async () => {});
    await render(<PropertyForm initial={managedProperty({ ...(withPin ? pin : {}), locationVisibility: from })} submitLabel="Save" onSubmit={onSubmit} />);
    await choose(to);
    await save();
    expect(dialogText()).toBeNull();
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect((onSubmit.mock.calls[0] as unknown[])[0]).toMatchObject({ locationVisibility: to });
  });

  it.each(['DISTRICT_ONLY', 'LOCALITY_ONLY', 'APPROXIMATE_MAP', 'EXACT_ADDRESS'] as const)(
    'no silent change: saving an untouched %s listing submits exactly that visibility',
    async (vis) => {
      const onSubmit = vi.fn(async () => {});
      await render(<PropertyForm initial={managedProperty({ ...pin, locationVisibility: vis })} submitLabel="Save" onSubmit={onSubmit} />);
      await save();
      expect(dialogText()).toBeNull();
      expect(onSubmit).toHaveBeenCalledTimes(1);
      expect((onSubmit.mock.calls[0] as unknown[])[0]).toMatchObject({ locationVisibility: vis });
    },
  );
});
