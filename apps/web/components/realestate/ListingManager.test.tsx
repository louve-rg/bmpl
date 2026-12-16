// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ListingManager, type ManagerApi } from './ListingManager';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let el: HTMLDivElement;
afterEach(() => {
  act(() => root.unmount());
  el.remove();
});

async function mount(listing: () => Promise<unknown>) {
  const api = { listing: vi.fn(listing) } as unknown as ManagerApi;
  el = document.createElement('div');
  document.body.appendChild(el);
  root = createRoot(el);
  await act(async () =>
    root.render(<ListingManager api={api} listingId="p1" listPath="/x" eyebrow="Owner" onForbidden={() => {}} />),
  );
  return api;
}

/**
 * MDF-1701: this component collapsed EVERY 404 into the hardcoded string
 * 'Listing not found.', discarding whatever the API actually said. Now it
 * shows the API's own message, like every other failure already did.
 */
describe('ListingManager — a 404 shows the API\'s real message', () => {
  it('renders the API message verbatim, not the old hardcoded string', async () => {
    await mount(() => Promise.reject({ status: 404, message: 'This listing was deleted by its owner.' }));
    expect(el.textContent).toContain('This listing was deleted by its owner.');
    expect(el.textContent).not.toContain('Listing not found.');
  });

  it('a genuinely-missing listing still renders sensibly, worded by the API', async () => {
    await mount(() => Promise.reject({ status: 404, message: 'Listing not found.' }));
    expect(el.textContent).toContain('Listing not found.');
  });
});

/** MDF-1775: next to "Submit for review" the owner is told a hidden pin, with a one-step fix. */
describe('ListingManager — pin hidden by visibility, at the submit step', () => {
  const base = {
    id: 'p1', title: 'A villa', slug: 'a-villa', reference: 'REF-1', status: 'DRAFT', purpose: 'FOR_SALE',
    propertyType: 'HOUSE', description: 'A lovely family home.', priceMinor: 1000000, currency: 'BZD',
    rentalPeriod: null, negotiable: false, district: 'BELIZE', locality: 'Belize City', generalAddress: null,
    latitude: 17.1, longitude: -88.6, locationVisibility: 'LOCALITY_ONLY', amenities: [], utilities: [],
    images: [], documents: [], statusHistory: [], priceHistory: [], assignments: [],
  };
  const noticeText = 'Your pin will not be shown on the public map';

  it('warns on a draft with a hidden pin and one click saves only the visibility', async () => {
    const api = await mount(() => Promise.resolve(base));
    const updated = { ...base, locationVisibility: 'APPROXIMATE_MAP' };
    (api as unknown as { updateListing: unknown }).updateListing = vi.fn(() => Promise.resolve(updated));
    expect(el.textContent).toContain(noticeText);
    const btn = Array.from(el.querySelectorAll('button')).find((b) => b.textContent === 'Show an approximate map')!;
    await act(async () => btn.click());
    expect((api as unknown as { updateListing: ReturnType<typeof vi.fn> }).updateListing).toHaveBeenCalledWith('p1', { locationVisibility: 'APPROXIMATE_MAP' });
    expect(el.textContent).not.toContain(noticeText);
  });

  it('does not warn when the pin is already visible, or there is no pin', async () => {
    await mount(() => Promise.resolve({ ...base, locationVisibility: 'APPROXIMATE_MAP' }));
    expect(el.textContent).not.toContain(noticeText);
    act(() => root.unmount());
    el.remove();
    await mount(() => Promise.resolve({ ...base, latitude: null, longitude: null }));
    expect(el.textContent).not.toContain(noticeText);
  });
});

describe('ListingManager — the one-click fix keeps unsaved edits (MDF-1775)', () => {
  it('typed-but-unsaved form text survives choosing a map setting', async () => {
    const base = {
      id: 'p1', title: 'A villa', slug: 'a-villa', reference: 'REF-1', status: 'DRAFT', purpose: 'FOR_SALE',
      propertyType: 'HOUSE', description: 'A lovely family home.', priceMinor: 1000000, currency: 'BZD',
      rentalPeriod: null, negotiable: false, district: 'BELIZE', locality: 'Belize City', generalAddress: null,
      latitude: 17.1, longitude: -88.6, locationVisibility: 'LOCALITY_ONLY', amenities: [], utilities: [],
      images: [], documents: [], statusHistory: [], priceHistory: [], assignments: [],
    };
    const api = await mount(() => Promise.resolve(base));
    (api as unknown as { updateListing: unknown }).updateListing = vi.fn(() =>
      Promise.resolve({ ...base, locationVisibility: 'APPROXIMATE_MAP' }),
    );
    const area = el.querySelector('form textarea') as HTMLTextAreaElement;
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
    await act(async () => {
      setter.call(area, 'Half-typed description nobody has saved yet.');
      area.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const btn = Array.from(el.querySelectorAll('button')).find((b) => b.textContent === 'Show an approximate map')!;
    await act(async () => btn.click());
    expect((el.querySelector('form textarea') as HTMLTextAreaElement).value).toBe('Half-typed description nobody has saved yet.');
    const sel = Array.from(el.querySelectorAll('form select')).find((s) =>
      Array.from((s as HTMLSelectElement).options).some((o) => o.value === 'APPROXIMATE_MAP'),
    ) as HTMLSelectElement;
    expect(sel.value).toBe('APPROXIMATE_MAP');
  });
});
