// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

const list = vi.fn();
const unsave = vi.fn();
const recentlyViewed = vi.fn();
const clearRecentlyViewed = vi.fn();
vi.mock('../../lib/saved', () => ({
  savedApi: {
    list: (...args: unknown[]) => list(...args),
    unsave: (...args: unknown[]) => unsave(...args),
    recentlyViewed: (...args: unknown[]) => recentlyViewed(...args),
    clearRecentlyViewed: (...args: unknown[]) => clearRecentlyViewed(...args),
  },
  notifySavedChanged: () => {},
  invalidateSaved: () => {},
}));

vi.mock('../../lib/cart', () => ({
  cartApi: { add: vi.fn() },
  notifyCartChanged: () => {},
}));

const { default: WishlistPage } = await import('./page');

function savedItem(overrides: Record<string, unknown> = {}) {
  return {
    id: 'saved1',
    productId: 'product1',
    variantId: null,
    savedAt: '2026-12-01T00:00:00.000Z',
    available: true,
    product: {
      id: 'product1',
      title: 'Hand-Carved Coconut Bowl',
      slug: 'hand-carved-coconut-bowl',
      brand: null,
      priceMinor: 2500,
      salePriceMinor: null,
      currency: 'BZD',
      featured: false,
      ratingAverage: 0,
      ratingCount: 0,
      category: { name: 'Home', slug: 'home' },
      vendor: { businessName: 'Belize Crafts', slug: 'belize-crafts' },
      primaryImageUrl: null,
      inStock: true,
    },
    variant: null,
    ...overrides,
  };
}

let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(() => {
  if (root) act(() => root!.unmount());
  if (container) container.remove();
  document.body.innerHTML = '';
  root = null;
  container = null;
  list.mockReset();
  unsave.mockReset();
  recentlyViewed.mockReset();
  clearRecentlyViewed.mockReset();
});

async function mount() {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(<WishlistPage />);
  });
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
  return container;
}

function dialog() {
  return document.querySelector('[role="alertdialog"]') as HTMLElement | null;
}
function dialogBtn(label: string) {
  return Array.from(dialog()!.querySelectorAll('button')).find((b) => b.textContent === label)!;
}
function removeTrigger(el: HTMLElement) {
  return Array.from(el.querySelectorAll('button')).find((b) => b.textContent === 'Remove from Wishlist')!;
}

/**
 * MDF sprint — this surface had NO confirmation at all before removing a
 * saved item. Clicking "Remove from Wishlist" called the API directly and
 * the item vanished from the grid. Now it opens the shared ConfirmDialog
 * first.
 */
describe('WishlistPage — remove-item pop-up', () => {
  it('clicking "Remove from Wishlist" opens a pop-up naming the item, without calling the API', async () => {
    list.mockResolvedValue({ items: [savedItem()] });
    recentlyViewed.mockResolvedValue({ items: [] });
    const el = await mount();

    await act(async () => removeTrigger(el).click());

    const d = dialog();
    expect(d).not.toBeNull();
    expect(d!.textContent).toContain('Hand-Carved Coconut Bowl');
    expect(unsave).not.toHaveBeenCalled();
  });

  it('dismissing with "Keep it" never calls the API and leaves the item in place', async () => {
    list.mockResolvedValue({ items: [savedItem()] });
    recentlyViewed.mockResolvedValue({ items: [] });
    const el = await mount();

    await act(async () => removeTrigger(el).click());
    await act(async () => dialogBtn('Keep it').click());

    expect(unsave).not.toHaveBeenCalled();
    expect(dialog()).toBeNull();
    expect(el.textContent).toContain('Hand-Carved Coconut Bowl');
  });

  it('dismissing with Escape never calls the API and leaves the item in place', async () => {
    list.mockResolvedValue({ items: [savedItem()] });
    recentlyViewed.mockResolvedValue({ items: [] });
    const el = await mount();

    await act(async () => removeTrigger(el).click());
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });

    expect(unsave).not.toHaveBeenCalled();
    expect(dialog()).toBeNull();
    expect(el.textContent).toContain('Hand-Carved Coconut Bowl');
  });

  it('confirming calls unsave for this item and removes it from the grid', async () => {
    list.mockResolvedValue({ items: [savedItem()] });
    recentlyViewed.mockResolvedValue({ items: [] });
    unsave.mockResolvedValue({ saved: false });
    const el = await mount();

    await act(async () => removeTrigger(el).click());
    await act(async () => {
      dialogBtn('Remove from Wishlist').click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(unsave).toHaveBeenCalledWith('product1', null);
    expect(dialog()).toBeNull();
    expect(el.textContent).not.toContain('Hand-Carved Coconut Bowl');
  });

  it('a server refusal is shown inside the pop-up, which stays open, and the item is restored', async () => {
    list.mockResolvedValue({ items: [savedItem()] });
    recentlyViewed.mockResolvedValue({ items: [] });
    unsave.mockRejectedValue({ message: 'Could not remove this item right now.' });
    const el = await mount();

    await act(async () => removeTrigger(el).click());
    await act(async () => {
      dialogBtn('Remove from Wishlist').click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(dialog()).not.toBeNull();
    expect(dialog()!.textContent).toContain('Could not remove this item right now.');
    expect(el.textContent).toContain('Hand-Carved Coconut Bowl');
  });
});

describe('WishlistPage — prices name the product\'s own currency (MDF-1750)', () => {
  it.each([
    ['BZD', 'BZ$25.00'],
    ['USD', 'US$25.00'],
  ])('shows a %s product as %s, never a bare $', async (currency, expected) => {
    list.mockResolvedValue({ items: [savedItem({ product: { ...savedItem().product, currency } })] });
    recentlyViewed.mockResolvedValue({ items: [] });
    const el = await mount();
    expect(el.textContent).toContain(expected);
    expect(el.textContent).not.toMatch(/(^|[^A-Z])\$25\.00/);
  });
});
