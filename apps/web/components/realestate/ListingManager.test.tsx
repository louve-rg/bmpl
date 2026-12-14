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
