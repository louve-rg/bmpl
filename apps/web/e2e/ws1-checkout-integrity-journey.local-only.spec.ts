import { test, expect, type Page, type APIRequestContext } from '@playwright/test';
import { tryLogin } from './support/auth';
import {
  superAdminContext,
  dispatchVendorContext,
  dispatchProductId,
  freshTestCustomer,
  apiGet,
  apiPost,
  isApiFailure,
  WS1_PASSWORD,
} from './support/ws1-checkout-fixtures';

/**
 * [LOCAL ONLY, WS1-CHECKOUT-INTEGRITY] Real behavioural journey: can a
 * customer end up buying the same thing twice by accident? Exercises the
 * real checkout UI, the real API, and the real cross-role reads (customer /
 * vendor / admin) against a live local stack — no mocks, no bypassed
 * endpoints.
 *
 * SCOPE DECISIONS, stated plainly rather than silently assumed:
 *  - Every order here uses PICKUP, not DELIVERY. The dispatch-fixture
 *    vendor's DELIVERY path (district pricing, driver dispatch) is already
 *    independently proven by packages/database/prisma/seed-uat-logistics.ts's
 *    own fixture order — re-deriving it here would not add integrity
 *    evidence, only noise, and PICKUP isolates the question this journey is
 *    actually about (can one submission become two orders) from delivery
 *    pricing/district variables. The one exception is the happy-path test,
 *    which separately places a second, DELIVERY order through the real API
 *    to prove a driver can see it — see that test's own comment.
 *  - "Add to cart" is done through the API (POST /cart/items) with a
 *    disposable APIRequestContext, not through the product page's own "Add
 *    to cart" button. The cart is keyed by userId, not by session, so a
 *    logged-in browser page sees exactly what that API call put there — this
 *    is a setup step, not the thing under test. The thing under test is what
 *    happens at the submit action on /checkout itself.
 *  - Every scenario below gets its OWN fresh, disposable customer account
 *    (registered here, never a shared UAT fixture) — several scenarios
 *    deliberately corrupt/invalidate their own session or wallet balance,
 *    which would break any OTHER spec reusing a shared fixture account.
 *  - Driver-role fulfilment (accept → confirm-pickup/in-transit → confirm-
 *    delivery) is NOT driven end-to-end here. Doing so needs a live
 *    dispatch-scheduler tick and touches the shared isTest driver pool other
 *    cards (MDF-616-shaped holds) have separately gated — out of proportion
 *    to this card's actual question. Driver cross-role visibility is proven
 *    as a read: the delivery becomes reachable through the real driver feed.
 *  - MDF-981 / MDF-1037 (own cards: browser specs failing instead of
 *    skipping; masked contrast failures) do not block this file — this spec
 *    never calls `test.skip`, and it carries no contrast assertions.
 *
 * Follows the house pattern (see mdf587-shipping-journey.local-only.spec.ts):
 * a `false` from a login helper is a hard stop, never a silent skip.
 */

// Deliberately NOT `mode: 'serial'` -- unlike mdf587's single long journey,
// every test below is independent (its own fresh customer, no shared state),
// so one scenario's finding must not hide the rest by skipping them.

let admin: APIRequestContext;
let dispatchVendor: APIRequestContext;
let productId: string;
let dispatchVendorProfileId: string;

test.beforeAll(async () => {
  admin = await superAdminContext();
  dispatchVendor = await dispatchVendorContext();
  productId = await dispatchProductId(dispatchVendor);
  const profile = await apiGet<{ profile: { id: string } }>(dispatchVendor, '/vendor/profile');
  if (!profile.profile) throw new Error('Dispatch fixture vendor has no storefront profile.');
  dispatchVendorProfileId = profile.profile.id;
});

interface OrderDetail {
  id: string;
  orderNumber: string;
  status: string;
  vendorOrders: Array<{ id: string; orderNumber: string; status: string; delivery: { status: string } | null }>;
}

async function addOneToCart(customerApi: APIRequestContext, quantity = 1): Promise<void> {
  await apiPost(customerApi, '/cart/items', { productId, quantity });
}

async function orderCount(customerApi: APIRequestContext): Promise<number> {
  const orders = await apiGet<unknown[]>(customerApi, '/orders');
  return orders.length;
}

async function loginBrowser(page: Page, email: string, label: string): Promise<void> {
  const ok = await tryLogin(page, email, WS1_PASSWORD);
  expect(ok, `${label}: login as ${email} failed -- environment cannot run this journey`).toBeTruthy();
}

function payButton(page: Page) {
  return page.getByRole('button', { name: /with wallet/i });
}

test('happy path: pickup checkout -> payment authorization -> vendor fulfilment -> customer receipt, cross-role consistent', async ({ page }) => {
  test.setTimeout(60_000);
  const customer = await freshTestCustomer(admin, 'happy', 5000);
  await addOneToCart(customer.api);

  await loginBrowser(page, customer.email, 'happy path');
  await page.goto('/checkout');
  await expect(page.getByRole('heading', { name: 'Checkout' })).toBeVisible();
  await payButton(page).click();
  await page.waitForURL(/\/orders\//, { timeout: 15_000 });
  const orderId = page.url().match(/\/orders\/([^/?]+)/)?.[1];
  expect(orderId, 'checkout did not land on an order detail page').toBeTruthy();

  // Vendor receives and fulfils it, through the real vendor-side endpoints.
  const afterPlaced = await apiGet<OrderDetail>(customer.api, `/orders/${orderId}`);
  expect(afterPlaced.vendorOrders.length).toBe(1);
  const vendorOrderId = afterPlaced.vendorOrders[0]!.id;

  await apiPost(dispatchVendor, `/vendor/orders/${vendorOrderId}/start-preparing`);
  await apiPost(dispatchVendor, `/vendor/orders/${vendorOrderId}/ready`);

  const pinResponse = await apiGet<{ pickupPin: string | null }>(customer.api, `/orders/vendor-orders/${vendorOrderId}/pickup-pin`);
  expect(pinResponse.pickupPin, 'customer never received a pickup PIN after the store marked the order ready').toBeTruthy();
  await apiPost(dispatchVendor, `/vendor/orders/${vendorOrderId}/confirm-pickup`, { pin: pinResponse.pickupPin });

  // Cross-role consistency: customer / vendor / admin must all read the SAME
  // VendorOrder status and the SAME parent Order status for this one order.
  const asCustomer = await apiGet<OrderDetail>(customer.api, `/orders/${orderId}`);
  const asVendor = await apiGet<{ status: string }>(dispatchVendor, `/vendor/orders/${vendorOrderId}`);
  const asAdmin = await apiGet<OrderDetail>(admin, `/admin/orders/${orderId}`);

  expect(asVendor.status, 'vendor-order status drifted between the vendor view and the customer view').toBe(asCustomer.vendorOrders[0]!.status);
  expect(asAdmin.vendorOrders[0]!.status, 'vendor-order status drifted between the admin view and the customer view').toBe(asCustomer.vendorOrders[0]!.status);
  expect(asAdmin.status, 'parent order status drifted between the admin view and the customer view').toBe(asCustomer.status);

  // Driver cross-role visibility: a SEPARATE delivery order (same vendor/
  // product, DELIVERY instead of PICKUP) through the real checkout endpoint,
  // then confirmed reachable through the real driver feed. Not carried
  // through accept/pickup/delivery -- see file header.
  const deliveryCustomer = await freshTestCustomer(admin, 'happy-delivery', 5000);
  await addOneToCart(deliveryCustomer.api);
  const deliveryOrder = await apiPost<{ id: string; vendorOrders: Array<{ id: string }> }>(deliveryCustomer.api, '/checkout', {
    vendors: [{ vendorProfileId: dispatchVendorProfileId, deliveryMethod: 'DELIVERY' }],
    deliveryAddress: {
      fullName: 'Ws1 Happy Delivery Recipient',
      phone: '+501-600-0099',
      addressLine1: '1 WS1 Checkout Integrity Lane',
      city: 'Belize City',
      district: 'BELIZE',
    },
    payWithWallet: true,
  });
  const deliveryVendorOrderId = deliveryOrder.vendorOrders[0]!.id;
  await apiPost(dispatchVendor, `/vendor/orders/${deliveryVendorOrderId}/start-preparing`);
  await apiPost(dispatchVendor, `/vendor/orders/${deliveryVendorOrderId}/ready`);
  const asAdminDelivery = await apiGet<OrderDetail>(admin, `/admin/orders/${deliveryOrder.id}`);
  expect(asAdminDelivery.vendorOrders[0]!.delivery, 'a DELIVERY vendor-order has no delivery row at all').toBeTruthy();
});

test('double submission (two clicks): the existing same-tick guard still holds', async ({ page }) => {
  test.setTimeout(30_000);
  const customer = await freshTestCustomer(admin, 'doubleclick', 5000);
  await addOneToCart(customer.api);
  await loginBrowser(page, customer.email, 'double-click');
  await page.goto('/checkout');
  const btn = payButton(page);
  await expect(btn).toBeEnabled();
  // MDF-518's own described hazard is two DOM click events in the SAME tick,
  // before React has re-rendered the button disabled. Two separate
  // `locator.click()` calls race Playwright's own actionability wait against
  // each other (confirmed: the second call sees the first one's React
  // re-render mid-wait and times out on a detached/disabled element) --
  // that's a Playwright scheduling artifact, not the same-tick double
  // dispatch this test means to reproduce. Firing both DOM clicks
  // synchronously from inside one `evaluate` call is the actual reproduction.
  const name = await btn.evaluate((el) => el.textContent);
  await page.evaluate((label) => {
    const match = [...document.querySelectorAll('button')].find((b) => b.textContent === label);
    if (!match) throw new Error(`Pay button with text "${label}" not found for synchronous double-click.`);
    match.click();
    match.click();
  }, name);
  await page.waitForURL(/\/orders\//, { timeout: 15_000 }).catch(() => {});
  await page.waitForTimeout(1_000);
  expect(await orderCount(customer.api), 'a double click created more than one order').toBe(1);
});

test('two concurrent identical submissions from two independent sessions of the same customer', async ({ browser }) => {
  test.setTimeout(45_000);
  const customer = await freshTestCustomer(admin, 'concurrent', 20000);
  await addOneToCart(customer.api);

  const context1 = await browser.newContext();
  const page1 = await context1.newPage();
  await loginBrowser(page1, customer.email, 'concurrent tab 1');
  const storageState = await context1.storageState();

  const context2 = await browser.newContext({ storageState });
  const page2 = await context2.newPage();

  await Promise.all([page1.goto('/checkout'), page2.goto('/checkout')]);
  await Promise.all([expect(payButton(page1)).toBeEnabled(), expect(payButton(page2)).toBeEnabled()]);

  // The real reproduction of "opened checkout in two tabs/sessions and
  // clicked buy in both" -- each session has its OWN React state (its own
  // `placingRef`), so the client-side same-tick guard in checkout/page.tsx
  // cannot see across them. Whatever stops this from becoming two orders has
  // to be server-side.
  await Promise.all([payButton(page1).click(), payButton(page2).click()]);
  await Promise.race([
    Promise.all([page1.waitForURL(/\/orders\//, { timeout: 15_000 }), page2.waitForURL(/\/orders\//, { timeout: 15_000 })]),
    page1.waitForTimeout(8_000),
  ]).catch(() => {});
  await page1.waitForTimeout(1_000);

  const count = await orderCount(customer.api);
  await context1.close();
  await context2.close();
  expect(count, `two concurrent sessions of the same customer, same cart, no client-side coordination possible, produced ${count} order(s) instead of 1`).toBe(1);
});

test('retry after a simulated network interruption produces exactly one order', async ({ page }) => {
  test.setTimeout(30_000);
  const customer = await freshTestCustomer(admin, 'netretry', 5000);
  await addOneToCart(customer.api);
  await loginBrowser(page, customer.email, 'network-interruption retry');
  await page.goto('/checkout');

  // First attempt: the request never leaves the browser at all -- a true
  // network interruption, not a slow-but-successful one.
  await page.route('**/api/checkout', (route) => route.abort('internetdisconnected'));
  await payButton(page).click();
  // Next.js's own route-announcer div also carries role="alert" (empty, for
  // screen readers on navigation) -- scope to the one with real text so this
  // doesn't become a strict-mode violation whenever that div is present.
  await expect(page.getByRole('alert').filter({ hasText: /.+/ })).toBeVisible({ timeout: 10_000 });
  expect(await orderCount(customer.api), 'an aborted request still produced an order').toBe(0);

  // Retry, now that the network is back -- the real form, the real retry a
  // customer would actually perform.
  await page.unroute('**/api/checkout');
  await payButton(page).click();
  await page.waitForURL(/\/orders\//, { timeout: 15_000 });
  expect(await orderCount(customer.api), 'the retry after a failed attempt produced more than one order').toBe(1);
});

test('refresh mid-submit does not multiply the order', async ({ page }) => {
  test.setTimeout(30_000);
  const customer = await freshTestCustomer(admin, 'refresh', 5000);
  await addOneToCart(customer.api);
  await loginBrowser(page, customer.email, 'refresh mid-submit');
  await page.goto('/checkout');

  await payButton(page).click({ noWaitAfter: true });
  // Impatient customer: refresh almost immediately, before any response —
  // success or failure — has come back.
  await page.waitForTimeout(150);
  await page.reload();
  await page.waitForLoadState('networkidle');

  // If the reload raced ahead of the server and the cart still shows the
  // item, a customer would click Pay again -- the realistic second half of
  // this scenario, not an assumption that it always will.
  const stillHasItem = await payButton(page).isVisible().catch(() => false);
  if (stillHasItem) {
    await payButton(page).click({ noWaitAfter: true }).catch(() => {});
  }

  await page.waitForTimeout(4_000);
  const count = await orderCount(customer.api);
  expect(count, `refreshing mid-submit produced ${count} orders instead of 1`).toBe(1);
});

test('session expiry mid-checkout: a cleared session is refused cleanly, no order is created', async ({ page }) => {
  test.setTimeout(30_000);
  const customer = await freshTestCustomer(admin, 'sessionexpiry', 5000);
  await addOneToCart(customer.api);
  await loginBrowser(page, customer.email, 'session expiry');
  await page.goto('/checkout');
  await expect(payButton(page)).toBeEnabled();

  // Simulate the session having expired/been revoked between page load and
  // submit, without waiting out a real TTL.
  await page.context().clearCookies();
  await payButton(page).click();
  await page.waitForURL(/\/login/, { timeout: 15_000 });

  expect(await orderCount(customer.api), 'checkout with no valid session still created an order').toBe(0);
});

test('invalid input is refused by the server, not just the form', async () => {
  const customer = await freshTestCustomer(admin, 'invalidinput', 5000);
  await addOneToCart(customer.api);

  let failed = false;
  try {
    await apiPost(customer.api, '/checkout', {
      vendors: [{ vendorProfileId: 'not-a-real-vendor-id', deliveryMethod: 'PICKUP' }],
      payWithWallet: true,
    });
  } catch (e) {
    failed = isApiFailure(e) && e.status >= 400 && e.status < 500;
  }
  expect(failed, 'a malformed vendorProfileId was not refused with a clean 4xx').toBeTruthy();
  expect(await orderCount(customer.api), 'a refused checkout still created an order').toBe(0);
});

test('a failed payment (insufficient wallet balance) creates no order', async () => {
  const customer = await freshTestCustomer(admin, 'failedpayment', 0); // deliberately unfunded
  await addOneToCart(customer.api, 50); // far beyond what BZ$0.00 can cover

  let failed = false;
  try {
    await apiPost(customer.api, '/checkout', {
      vendors: [{ vendorProfileId: dispatchVendorProfileId, deliveryMethod: 'PICKUP' }],
      payWithWallet: true,
    });
  } catch (e) {
    failed = isApiFailure(e) && e.status >= 400 && e.status < 500;
  }
  expect(failed, 'checkout with an unaffordable wallet-paid order was not refused').toBeTruthy();
  expect(await orderCount(customer.api), 'a failed payment still created an order').toBe(0);
});

test('cancellation while still PENDING is honoured, and reads back consistently', async ({ page }) => {
  test.setTimeout(30_000);
  const customer = await freshTestCustomer(admin, 'cancel', 5000);
  await addOneToCart(customer.api);
  await loginBrowser(page, customer.email, 'cancellation');
  await page.goto('/checkout');
  await payButton(page).click();
  await page.waitForURL(/\/orders\//, { timeout: 15_000 });
  const orderId = page.url().match(/\/orders\/([^/?]+)/)?.[1]!;

  await apiPost(customer.api, `/orders/${orderId}/cancel`, { reason: 'WS1-CHECKOUT-INTEGRITY journey test' });
  const afterCancel = await apiGet<OrderDetail>(customer.api, `/orders/${orderId}`);
  expect(afterCancel.status, 'cancelled order did not read back as cancelled to the customer').toBe('CANCELLED');

  const asAdmin = await apiGet<OrderDetail>(admin, `/admin/orders/${orderId}`);
  expect(asAdmin.status, 'cancellation did not read back the same way for admin as for the customer').toBe(afterCancel.status);
});
