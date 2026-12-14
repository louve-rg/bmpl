// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// MDF-1042: an anonymous visitor's browser must never call the
// recommendations endpoint at all — not call-and-ignore-the-401, no call.
const apiGet = vi.fn();
vi.mock('../../lib/api', () => ({ api: { get: (...a: unknown[]) => apiGet(...a) } }));
// Each card's heart overlay is irrelevant here and fires its own network call
// on mount (fetchSaved) — same reasoning as Header.test.tsx stubbing out
// CartButton/SavedNavButton: keep this test about ForYou's own gating only.
vi.mock('../saved/SaveButton', () => ({ SaveButton: () => null }));

import { ForYou } from './ForYou';

const product = {
  id: 'p1',
  title: 'Test Product',
  slug: 'test-product',
  priceMinor: 1000,
  salePriceMinor: null,
  vendor: { businessName: 'Test Vendor', slug: 'test-vendor' },
  primaryImageUrl: null,
  inStock: true,
};

let root: Root | null = null;
let container: HTMLDivElement | null = null;

function clearHint() {
  document.cookie = 'bml_hint=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/';
}

beforeEach(() => {
  clearHint();
  apiGet.mockReset();
  apiGet.mockResolvedValue({ personalized: true, items: [product] });
});

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  clearHint();
  root = null;
  container = null;
});

async function mount() {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(<ForYou />);
  });
  await act(async () => {
    await Promise.resolve();
  });
}

describe('ForYou', () => {
  it('makes no call when the anonymous visitor carries no session hint, and renders nothing', async () => {
    await mount();
    expect(apiGet).not.toHaveBeenCalled();
    expect(container!.innerHTML).toBe('');
  });

  it('fetches and renders recommendations when the session hint is present', async () => {
    document.cookie = 'bml_hint=1';
    await mount();
    expect(apiGet).toHaveBeenCalledWith('/recommendations/for-you');
    expect(container!.textContent).toContain('Recommended for you');
  });
});
