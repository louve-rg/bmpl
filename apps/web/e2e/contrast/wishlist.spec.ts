import type { Page } from '@playwright/test';
import { defineContrastRouteSpec } from '../support/contrast-route-spec';

/**
 * Requirement 7 regression coverage for one of W1's sibling pages
 * (WEB-CONTRAST-SWEEP, god, 2026-11-29): one of the three other pages #936
 * moved into the dashboard's glass shell alongside wallet, fixed in the same
 * PR #966 commit that fixed wallet itself.
 *
 * Several of this page's own text-belize-navy/text-belize-blue instances are
 * deliberately NOT bugs -- they sit inside literal `bg-white`/`bg-emerald-50`
 * product cards, a fixed non-adaptive surface (see PR #972's commit message
 * for the full surface-by-surface check). This spec was written to be the
 * real-pixel proof that those cards still read correctly -- but its FIRST
 * version never actually measured them: in CI, the UAT customer fixture's
 * wishlist was empty, so it swept 9 text nodes (a title + the real
 * "Your Wishlist is empty" EmptyState) at every width, not one product card.
 * god read this from PR #973's own Visual job log (not its green tick, which
 * never would have shown it) and ruled the earlier claim false -- not
 * through any fault in the spec's logic, just an untested assumption about
 * what the fixture account had in it.
 *
 * FIXED for real here, not just re-documented: `prepare` below seeds one
 * REAL saved-product entry through the actual API the browser already uses
 * (GET /api/marketplace/products, a public endpoint that only ever returns
 * real, non-test, PUBLISHED/APPROVED products; POST /api/saved/:productId,
 * the exact endpoint apps/web/lib/saved.ts's own `save()` calls) -- this is
 * the same thing a real customer does by tapping the heart icon, not
 * fabricated data. `engagement.service.ts`'s `save()` is idempotent (a
 * P2002 duplicate is swallowed), so this is safe to run on every width and
 * leaves the fixture account with one extra wishlist entry permanently --
 * disclosed here the same way wallet-p2p-transfer.local-only.spec.ts
 * discloses the fixture customers IT creates every run. A product that
 * declares active variants is rejected by the API (it requires a concrete
 * variantId, by design -- "Choose your options…"), so this tries a handful
 * of candidates and uses the first one the API actually accepts, rather than
 * assuming the catalog's first listed product has no variants.
 *
 * `content` below asserts a real product-card link is actually on the page
 * after `prepare` runs -- if the seed step silently stopped working, or the
 * fixture's wishlist is cleared between runs, this THROWS instead of
 * quietly re-measuring the empty state again.
 */

async function apiPost(page: Page, path: string): Promise<number> {
  return page.evaluate(async (path) => {
    let csrfToken = document.cookie.match(/(?:^|;\s*)csrf_token=([^;]+)/)?.[1];
    if (!csrfToken) {
      await fetch('/api/auth/csrf', { credentials: 'include', cache: 'no-store' }).catch(() => {});
      csrfToken = document.cookie.match(/(?:^|;\s*)csrf_token=([^;]+)/)?.[1];
    }
    csrfToken = csrfToken ? decodeURIComponent(csrfToken) : undefined;
    const res = await fetch(`/api${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(csrfToken ? { 'x-csrf-token': csrfToken } : {}) },
      credentials: 'include',
      body: JSON.stringify({}),
    });
    return res.status;
  }, path);
}

async function apiGet<T>(page: Page, path: string): Promise<T> {
  return page.evaluate(async (path) => {
    const res = await fetch(`/api${path}`, { credentials: 'include' });
    return res.json();
  }, path);
}

async function ensureOneWishlistItem(page: Page): Promise<void> {
  const listing = await apiGet<{ items: Array<{ id: string }> }>(page, '/marketplace/products?pageSize=10');
  let seeded = false;
  for (const item of listing.items ?? []) {
    const status = await apiPost(page, `/saved/${item.id}`);
    if (status < 400) {
      seeded = true;
      break;
    }
  }
  if (!seeded) {
    throw new Error(
      'wishlist.spec.ts: could not save any of the first 10 public catalog products to the fixture wishlist -- ' +
        'either /marketplace/products returned nothing (empty catalog in this environment) or every candidate ' +
        'required a variantId this spec does not pick. Investigate before trusting the content assertion below.',
    );
  }
  await page.reload();
  await page.waitForLoadState('domcontentloaded');
}

defineContrastRouteSpec({
  route: '/wishlist',
  role: 'CUSTOMER',
  label: 'wishlist, seeded with one real product (W1 sibling)',
  prepare: ensureOneWishlistItem,
  content: { selector: 'a[href^="/products/"]' },
});
