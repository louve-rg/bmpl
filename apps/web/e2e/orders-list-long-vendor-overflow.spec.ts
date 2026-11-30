import http from 'node:http';
import { test, expect, type Page } from '@playwright/test';

/**
 * /orders (the customer's own order list) renders a joined list of vendor
 * business names (`o.vendors.join(', ')`) inside a <p> whose parent <div>
 * is an unguarded flex item of the row's own `flex flex-wrap` Card -- no
 * `min-w-0`, same mechanism as #413/#415/#418. A single long, unbroken
 * vendor business name (real data, same field already confirmed long-
 * capable in #415's checkout fix) pins the row's own <div> at its content
 * width, which is never clipped here -- the whole PAGE grows wider than
 * the viewport, a visible horizontal scrollbar (the #415 shape, not #413's
 * silent clip).
 *
 * `/orders` moved inside app/dashboard/*'s shell (#936, WS-D D1) to keep the
 * sidebar, which means it now picks up that layout's server-side
 * `serverGet('/me')` call -- a real Node `fetch()` to `NEXT_PUBLIC_API_URL`
 * that `page.route()` cannot touch (it never crosses the browser). A tiny
 * local HTTP server answers that one SSR call (same pattern as
 * driver-job-detail-free-text-overflow.spec.ts); the page's own `/api/orders`
 * call is still a browser fetch and stays route-mocked exactly as before.
 */

const WIDTHS = [320, 375, 768, 1024, 1440];
const LONG_VENDOR = 'E'.repeat(80);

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

function orders() {
  return [
    {
      id: 'order-1',
      orderNumber: 'ORD-0001',
      status: 'PENDING',
      itemCount: 2,
      totalMinor: 5000,
      placedAt: new Date().toISOString(),
      vendorCount: 1,
      vendors: [LONG_VENDOR],
    },
  ];
}

async function openOrdersList(page: Page) {
  await page.context().addCookies([
    { name: 'access_token', value: 'fake-for-layout-check', domain: 'localhost', path: '/' },
  ]);
  await page.route('**/api/orders', (r) => (r.request().method() === 'GET' ? r.fulfill({ json: orders() }) : r.continue()));
  await page.goto('/orders');
  await expect(page.getByText(LONG_VENDOR)).toBeVisible();
}

test.describe('customer orders list never widens the page on a long vendor name', () => {
  for (const width of WIDTHS) {
    test(`page stays inside the viewport at ${width}px`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      await openOrdersList(page);

      const { scrollWidth, clientWidth } = await page.evaluate(() => ({
        scrollWidth: document.documentElement.scrollWidth,
        clientWidth: document.documentElement.clientWidth,
      }));

      console.log(`page scrollWidth ${scrollWidth} vs clientWidth ${clientWidth} at ${width}px -- a long vendor name should never widen the page`);
      expect(
        scrollWidth,
        `page scrollWidth ${scrollWidth} vs clientWidth ${clientWidth} at ${width}px -- a long vendor name should never widen the page`,
      ).toBeLessThanOrEqual(clientWidth + 1);
    });
  }
});
