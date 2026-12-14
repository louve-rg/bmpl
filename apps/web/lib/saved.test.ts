// @vitest-environment jsdom
// jsdom is needed below for fetchSaved()'s MDF-1042 session-hint gating
// (it reads document.cookie); isVariantSaved is a pure function and is
// unaffected by the environment.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const apiGet = vi.fn();
vi.mock('./api', () => ({ api: { get: (...a: unknown[]) => apiGet(...a) } }));

import { fetchSaved, invalidateSaved, isVariantSaved, type SavedKey } from './saved';

const saved: SavedKey[] = [
  { productId: 'p1', variantId: 'v-pink-m' },
  { productId: 'p1', variantId: 'v-pink-l' },
  { productId: 'p2', variantId: null }, // product-level (no-variant) entry
];

describe('isVariantSaved', () => {
  it('matches the exact (productId, variantId) pair', () => {
    expect(isVariantSaved(saved, 'p1', 'v-pink-m')).toBe(true);
    expect(isVariantSaved(saved, 'p1', 'v-pink-l')).toBe(true);
  });

  it('is per-variant: a different variant of the same product is NOT active', () => {
    expect(isVariantSaved(saved, 'p1', 'v-pink-s')).toBe(false);
    // A product-level query (variantId=null) must not match a saved variant.
    expect(isVariantSaved(saved, 'p1', null)).toBe(false);
  });

  it('matches a product-level entry when variantId is null', () => {
    expect(isVariantSaved(saved, 'p2', null)).toBe(true);
    // Asking for a specific variant of a product only saved at product level → false.
    expect(isVariantSaved(saved, 'p2', 'v-anything')).toBe(false);
  });

  it('treats undefined variantId the same as null (product-level)', () => {
    expect(isVariantSaved(saved, 'p2', undefined as unknown as string | null)).toBe(true);
    expect(isVariantSaved(saved, 'p1', undefined as unknown as string | null)).toBe(false);
  });

  it('returns false for an unknown product', () => {
    expect(isVariantSaved(saved, 'nope', null)).toBe(false);
    expect(isVariantSaved([], 'p1', 'v-pink-m')).toBe(false);
  });
});

function clearHint() {
  document.cookie = 'bml_hint=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/';
}

describe('fetchSaved (MDF-1042 session-hint gating)', () => {
  beforeEach(() => {
    clearHint();
    invalidateSaved();
    apiGet.mockReset();
    apiGet.mockResolvedValue({ productIds: ['p1'], saved: [{ productId: 'p1', variantId: null }] });
  });

  afterEach(() => {
    clearHint();
    invalidateSaved();
  });

  it('makes no call and resolves empty when the anonymous visitor carries no session hint', async () => {
    const result = await fetchSaved();
    expect(apiGet).not.toHaveBeenCalled();
    expect(result).toEqual([]);
  });

  it('fetches (and caches) the real saved set when the session hint is present', async () => {
    document.cookie = 'bml_hint=1';
    const first = await fetchSaved();
    expect(apiGet).toHaveBeenCalledTimes(1);
    expect(first).toEqual([{ productId: 'p1', variantId: null }]);

    // Deduped: a second call with no new invalidation does not refetch.
    const second = await fetchSaved();
    expect(apiGet).toHaveBeenCalledTimes(1);
    expect(second).toBe(first);
  });

  it('does not permanently cache the skipped (no-hint) result — a hint that appears later still gets a real fetch', async () => {
    const anon = await fetchSaved();
    expect(anon).toEqual([]);
    expect(apiGet).not.toHaveBeenCalled();

    document.cookie = 'bml_hint=1';
    const afterLogin = await fetchSaved();
    expect(apiGet).toHaveBeenCalledTimes(1);
    expect(afterLogin).toEqual([{ productId: 'p1', variantId: null }]);
  });
});
