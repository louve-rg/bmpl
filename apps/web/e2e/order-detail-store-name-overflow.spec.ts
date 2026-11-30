import http from 'node:http';
import { test, expect, type Page } from '@playwright/test';

/**
 * apps/web/app/orders/[id]/page.tsx: the vendor-order header's store-name
 * Link, same min-width:auto trap named in CLAUDE.md and already fixed at
 * three other sites on branch fix/web-long-title-grid-overflow (ProductCard,
 * JobCard, /vendors) -- this is the fourth, found on this file specifically
 * (god, conv-modules-2026-10-14) rather than by the parked layout sweep.
 *
 * MECHANISM, confirmed live step by step before fixing anything, same order
 * as the other three sites: neither fixed -> each alone -> both together.
 * This file has ONE MORE flex-item boundary than the others, though: the
 * Link sits inside its own `<div className="flex items-center gap-2">`
 * (grouping it with DeliveryBadge), which is ITSELF a flex item of the
 * outer `<header>`. min-w-0 + break-words on the Link alone (header
 * 618/286) and min-w-0 on that inner div alone with break-words on the Link
 * (inner div's own box correctly narrows to 254, but its CONTENT still
 * overflows it, scrollWidth 602) were both confirmed NOT sufficient on
 * their own -- every flex item along the chain between the text node and
 * the point something finally constrains its width needs its own min-w-0.
 * All three together (min-w-0 on the inner div, min-w-0 AND break-words on
 * the Link) is what actually returned the header to 286/286.
 *
 * This page requires a session (middleware.ts gates /orders/:path* on
 * cookie PRESENCE only, not validity -- real authorization is the API's
 * job on every request). A fake access_token cookie satisfies the
 * middleware; the actual order data is supplied by intercepting
 * GET /api/orders/:id.
 *
 * `/orders/[id]` moved inside app/dashboard/*'s shell (#936, WS-D D1) to
 * keep the sidebar, which means it now also picks up that layout's
 * server-side `serverGet('/me')` call -- a real Node `fetch()` to
 * `NEXT_PUBLIC_API_URL` that `page.route()` cannot touch (it never crosses
 * the browser). A tiny local HTTP server answers that one SSR call (same
 * pattern as driver-job-detail-free-text-overflow.spec.ts); every other
 * data call here is still a browser fetch and stays route-mocked exactly
 * as before -- no live API call, login flow or seeded database is needed.
 *
 * MEASURED ON THE HEADER ELEMENT ITSELF, NOT document.documentElement --
 * caught live while writing this spec, not a precaution copied from
 * elsewhere: the ancestor Card carries `overflow-hidden` (apps/web/
 * components/ui.tsx, used so a long parcel description never blows out the
 * card's rounded corners), which silently clips the header's own overflow
 * before it can ever reach the page's scrollWidth -- confirmed by running
 * this exact spec against the UNFIXED markup first: document.documentElement
 * .scrollWidth stayed 320 (a false pass) while the header element's own
 * scrollWidth measured 618 against a clientWidth of 286. Same silent-clip
 * shape already on record for the dashboard/messages thread-pane card.
 */

const LONG_UNBROKEN_NAME =
  'SupercalifragilisticexpialidociousHardwareAndBuildingSupplyCompanyLtdxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx';

function mockOrder(businessName: string) {
  return {
    id: 'e2e-order-1',
    orderNumber: 'BML-ORD-0001',
    status: 'PENDING',
    currency: 'BZD',
    itemCount: 1,
    subtotalMinor: 1000,
    deliveryFeeMinor: 0,
    totalMinor: 1000,
    placedAt: new Date().toISOString(),
    deliveryAddress: null,
    vendorOrders: [
      {
        id: 'e2e-vo-1',
        orderNumber: 'BML-VO-0001',
        status: 'PENDING',
        deliveryMethod: 'PICKUP',
        customerNotes: null,
        currency: 'BZD',
        itemCount: 1,
        subtotalMinor: 1000,
        vendor: { businessName, slug: 'e2e-long-name-store' },
        items: [{ productTitle: 'A box', variantTitle: null, unitPriceMinor: 1000, quantity: 1, subtotalMinor: 1000, imageUrl: null }],
      },
    ],
  };
}

function fixtureMe() {
  return {
    id: 'customer-1',
    email: 'customer@example.bz',
    firstName: 'E2E',
    lastName: 'Customer',
    phone: null,
    district: null,
    addressLine1: null,
    addressLine2: null,
    city: null,
    avatarUrl: null,
    avatarStatus: 'NONE',
    avatarPendingUrl: null,
    avatarRejectedReason: null,
    avatarRequired: false,
    status: 'ACTIVE',
    emailVerified: true,
    activeRole: 'CUSTOMER',
    roles: [{ roleCode: 'CUSTOMER', label: 'Customer', status: 'APPROVED', isSelectable: true }],
  };
}

let server: http.Server;
let serverPort: number;

test.beforeAll(async () => {
  serverPort = Number(new URL(process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4000').port || 4000);
  server = http.createServer((req, res) => {
    if (req.url === '/api/me' && req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(fixtureMe()));
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ message: 'not found' }));
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(serverPort, '127.0.0.1', () => resolve());
  });
});

test.afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

async function gotoOrderAsFakeSession(page: Page, businessName: string) {
  await page.context().addCookies([
    { name: 'access_token', value: 'e2e-fake-for-layout-check-only', domain: 'localhost', path: '/' },
  ]);
  await page.route('**/api/orders/e2e-order-1', (r) => r.fulfill({ json: mockOrder(businessName) }));
  await page.route('**/api/payments/for-order/**', (r) => r.fulfill({ status: 404, json: { status: 404, message: 'none' } }));
  await page.goto('/orders/e2e-order-1');
}

async function measureHeaderBox(page: Page, linkTextSnippet: string) {
  return page.evaluate((snippet) => {
    const link = Array.from(document.querySelectorAll('a')).find((a) => a.textContent?.includes(snippet));
    const header = link?.closest('header');
    if (!header) return { found: false, scrollWidth: -1, clientWidth: -1, headroom: -1 };
    // CI-OVERFLOW-SPECS-PRINT-REAL-HEADROOM: see
    // driver-job-detail-free-text-overflow.spec.ts for why a CSS
    // sizing-keyword probe (width: min/max-content) is wrong here -- this
    // box relies on break-words, which both keywords ignore by spec -- and
    // why bisecting real pixel widths (which DOES go through real
    // constrained layout, where break-words actually applies) is correct
    // where the keyword probe was not. Entirely inside this one call, so no
    // intermediate width is ever observable.
    const scrollWidth = header.scrollWidth;
    const clientWidth = header.clientWidth;
    const prevWidth = header.style.width;
    let lo = 0;
    let hi = clientWidth;
    while (hi - lo > 1) {
      const mid = Math.floor((lo + hi) / 2);
      header.style.width = `${mid}px`;
      if (header.scrollWidth <= mid + 1) hi = mid;
      else lo = mid;
    }
    header.style.width = prevWidth;
    return { found: true, scrollWidth, clientWidth, headroom: clientWidth - hi };
  }, linkTextSnippet);
}

test.describe('/orders/[id] store-name Link does not overflow its own header at 320px', () => {
  test('an unbroken long business name stays inside the header', async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 1000 });
    await gotoOrderAsFakeSession(page, LONG_UNBROKEN_NAME);
    await expect(page.getByText('Supercalifragilistic', { exact: false })).toBeVisible();

    const box = await measureHeaderBox(page, 'Supercalifragilistic');
    expect(box.found, 'the vendor-order header should be found via the store-name Link').toBe(true);
    console.log(`header scrollWidth ${box.scrollWidth} vs clientWidth ${box.clientWidth} with an unbroken long business name (headroom ${box.headroom}px)`);
    expect(box.scrollWidth, `header scrollWidth ${box.scrollWidth} vs clientWidth ${box.clientWidth} with an unbroken long business name`).toBeLessThanOrEqual(box.clientWidth + 1);
  });

  test('a normal multi-word business name is unaffected', async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 1000 });
    await gotoOrderAsFakeSession(page, 'The Exceptionally Long Named Hardware And Building Supply Company Ltd');
    await expect(page.getByText('Exceptionally Long Named', { exact: false })).toBeVisible();

    const box = await measureHeaderBox(page, 'Exceptionally Long Named');
    expect(box.found, 'the vendor-order header should be found via the store-name Link').toBe(true);
    console.log(`header scrollWidth ${box.scrollWidth} vs clientWidth ${box.clientWidth} with a normal long business name (headroom ${box.headroom}px)`);
    expect(box.scrollWidth, `header scrollWidth ${box.scrollWidth} vs clientWidth ${box.clientWidth} with a normal long business name`).toBeLessThanOrEqual(box.clientWidth + 1);
  });
});
