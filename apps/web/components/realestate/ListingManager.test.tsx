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

/** MDF-1834: on a LIVE listing the one-click fix must not publish a pin, or unpublish the listing, on one click. */
describe.each(['PUBLISHED', 'UNDER_OFFER'])('ListingManager — pin hidden on a %s listing', (status) => {
  const base = {
    id: 'p1', title: 'A villa', slug: 'a-villa', reference: 'REF-1', status, purpose: 'FOR_SALE',
    propertyType: 'HOUSE', description: 'A lovely family home.', priceMinor: 1000000, currency: 'BZD',
    rentalPeriod: null, negotiable: false, district: 'BELIZE', locality: 'Belize City', generalAddress: 'Near the park',
    latitude: 17.1, longitude: -88.6, locationVisibility: 'LOCALITY_ONLY', amenities: [], utilities: [],
    images: [], documents: [], statusHistory: [], priceHistory: [], assignments: [],
  };
  const button = (label: string) => Array.from(document.querySelectorAll('button')).find((b) => b.textContent === label);
  const click = (label: string) => act(async () => button(label)!.click());
  async function open() {
    const api = await mount(() => Promise.resolve(base));
    const update = vi.fn((_id: string, body: object) => Promise.resolve({ ...base, ...body, status: 'SUBMITTED' }));
    (api as unknown as { updateListing: unknown }).updateListing = update;
    return update;
  }
  const stillPublic = () => expect(el.textContent).toContain('View public');

  it('says what happens next before anything is pressed', async () => {
    await open();
    expect(el.textContent).toContain('an administrator reviews the listing again, and it is off the public site until approved');
  });

  it.each([
    ['Show an approximate map', 'APPROXIMATE_MAP'],
    ['Show the map and general address', 'EXACT_ADDRESS'],
  ])('"%s" saves only after both confirmations', async (label, visibility) => {
    const update = await open();
    await click(label);
    expect(document.body.textContent).toContain('Show a map of this location?');
    expect(update).not.toHaveBeenCalled();
    stillPublic();
    await click('Yes, show the map');
    expect(document.body.textContent).toContain('Take this listing off the public site?');
    expect(update).not.toHaveBeenCalled();
    stillPublic();
    await click('Save and send for review');
    expect(update.mock.calls).toEqual([['p1', { locationVisibility: visibility }]]);
    expect(el.textContent).not.toContain('View public');
  });

  it('names the general address only for the choice that publishes it', async () => {
    await open();
    await click('Show an approximate map');
    expect(document.body.textContent).not.toContain('and the general address you typed');
    await click('Keep it private');
    await click('Show the map and general address');
    expect(document.body.textContent).toContain('and the general address you typed');
  });

  it('backing out of the first confirmation saves nothing', async () => {
    const update = await open();
    await click('Show an approximate map');
    await click('Keep it private');
    expect(button('Save and send for review')).toBeUndefined();
    expect(update).not.toHaveBeenCalled();
    stillPublic();
  });

  it('backing out of the second confirmation saves nothing', async () => {
    const update = await open();
    await click('Show an approximate map');
    await click('Yes, show the map');
    await click('Keep it public');
    expect(update).not.toHaveBeenCalled();
    stillPublic();
  });
});
