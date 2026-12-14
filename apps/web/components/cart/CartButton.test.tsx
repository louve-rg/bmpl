// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// MDF-1042: an anonymous visitor's browser must never call the cart endpoint
// at all — not call-and-ignore-the-401, no call.
const cartGet = vi.fn();
vi.mock('../../lib/cart', () => ({
  cartApi: { get: (...a: unknown[]) => cartGet(...a) },
  CART_CHANGED: 'bmpl:cart-changed',
}));

import { CartButton } from './CartButton';

let root: Root | null = null;
let container: HTMLDivElement | null = null;

function clearHint() {
  document.cookie = 'bml_hint=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/';
}

beforeEach(() => {
  clearHint();
  cartGet.mockReset();
  cartGet.mockResolvedValue({ itemCount: 3 });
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
    root!.render(<CartButton />);
  });
  await act(async () => {
    await Promise.resolve();
  });
}

describe('CartButton', () => {
  it('makes no call when the anonymous visitor carries no session hint', async () => {
    await mount();
    expect(cartGet).not.toHaveBeenCalled();
    // No badge rendered either — same visible result as a 401 would produce.
    expect(container!.textContent).toBe('');
  });

  it('fetches and renders the count when the session hint is present', async () => {
    document.cookie = 'bml_hint=1';
    await mount();
    expect(cartGet).toHaveBeenCalledTimes(1);
    expect(container!.textContent).toContain('3');
  });
});
