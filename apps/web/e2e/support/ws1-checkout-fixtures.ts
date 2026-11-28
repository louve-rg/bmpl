import { request, type APIRequestContext } from '@playwright/test';

/**
 * WS1-CHECKOUT-INTEGRITY: Node-side (non-browser) setup for the checkout
 * journey spec. Separate from `auth.ts`'s ROLE_FIXTURES on purpose -- that
 * file logs real browser pages into SHARED, long-lived UAT accounts other
 * local-only specs also touch. The scenarios here (insufficient balance,
 * cancellation, a session we deliberately invalidate mid-test) mutate
 * account-specific state in ways that would corrupt a shared fixture for
 * whichever spec runs next, so every scenario gets its OWN fresh, disposable
 * account instead, registered and torn down to nobody's state but its own.
 *
 * Uses Playwright's own `request` module (an API-testing context, not a
 * browser) exactly the way `packages/database/prisma/seed-uat-logistics.ts`'s
 * hand-rolled `Client` does: no Origin header is sent, so the API's CSRF
 * guard treats the caller as non-browser and does not require the
 * double-submit token real browser traffic needs. `APIRequestContext` keeps
 * its own cookie jar per instance, so one instance = one logged-in session.
 */
export const API_BASE = process.env.NEXT_PUBLIC_API_URL ?? process.env.API_BASE_URL ?? 'http://localhost:4011';
export const WS1_PASSWORD = 'Ws1Checkout!2026';

const SUPER_ADMIN_EMAIL = process.env.SEED_SUPER_ADMIN_EMAIL ?? 'admin@bzemarketplace.com';
const SUPER_ADMIN_PASSWORD = process.env.SEED_SUPER_ADMIN_PASSWORD;

/** The isTest, OPEN, delivery-enabled vendor + product MDF-410's dispatch
 *  fixture (seed-uat-logistics.ts) already provisions through real endpoints.
 *  Reused rather than creating a second vendor/product -- creating a NEW
 *  vendor product here would need a live `categoryId` from
 *  `/marketplace/categories`, and PR #500 (open, DO NOT MERGE / no working
 *  around it) documents that some databases still carry non-cuid category
 *  primary keys that make that call 400. Reusing an already-working fixture
 *  sidesteps that card entirely instead of quietly working around it. */
export const DISPATCH_VENDOR_EMAIL = 'uat-dispatch-vendor@bzemarketplace.com';
export const DISPATCH_VENDOR_PASSWORD = process.env.UAT_SEED_PASSWORD ?? 'UatWalkthrough!123';
export const DISPATCH_PRODUCT_SKU = 'UATDISPATCH-1';

export interface ApiFailure {
  status: number;
  message: string;
  body: unknown;
}
export const isApiFailure = (e: unknown): e is ApiFailure =>
  typeof e === 'object' && e !== null && 'status' in e && 'message' in e;

async function unwrap<T>(res: Awaited<ReturnType<APIRequestContext['fetch']>>): Promise<T> {
  const text = await res.text();
  let data: unknown = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  if (!res.ok()) {
    const message =
      typeof data === 'object' && data !== null && 'message' in (data as Record<string, unknown>)
        ? String((data as Record<string, unknown>).message)
        : `HTTP ${res.status()}`;
    throw { status: res.status(), message, body: data } satisfies ApiFailure;
  }
  return data as T;
}

export async function apiGet<T>(ctx: APIRequestContext, path: string): Promise<T> {
  return unwrap<T>(await ctx.get(`${API_BASE}/api${path}`));
}
export async function apiPost<T>(ctx: APIRequestContext, path: string, data?: unknown): Promise<T> {
  return unwrap<T>(await ctx.post(`${API_BASE}/api${path}`, { data }));
}

/** A disposable customer: fresh email, logged in, isTest-flagged, funded with
 *  exactly `creditMinor` (0 = deliberately unfunded, for the failed-payment
 *  scenario). Needs an already-authenticated SUPER_ADMIN context to flag/fund
 *  through the real admin endpoints -- never a direct DB write. */
export async function freshTestCustomer(
  admin: APIRequestContext,
  label: string,
  creditMinor: number,
): Promise<{ api: APIRequestContext; userId: string; email: string }> {
  const email = `ws1-${label}-${Date.now()}-${Math.floor(Math.random() * 1e6)}@example.bz`;
  const api = await request.newContext();
  await apiPost(api, '/auth/register', {
    email,
    password: WS1_PASSWORD,
    firstName: 'Ws1',
    lastName: label,
    acceptedTerms: true,
  });
  await apiPost(api, '/auth/login', { email, password: WS1_PASSWORD });
  const me = await apiGet<{ id: string }>(api, '/me');
  await apiPost(admin, '/admin/users/test-flag', { userId: me.id, isTest: true, reason: 'WS1-CHECKOUT-INTEGRITY fixture' });
  if (creditMinor > 0) {
    await apiPost(admin, '/admin/wallet/test-credit', {
      userId: me.id,
      amountMinor: creditMinor,
      reason: 'WS1-CHECKOUT-INTEGRITY fixture funding',
    });
  }
  return { api, userId: me.id, email };
}

export async function superAdminContext(): Promise<APIRequestContext> {
  if (!SUPER_ADMIN_PASSWORD) {
    throw new Error('SEED_SUPER_ADMIN_PASSWORD not set -- required to flag/fund WS1 fixture customers.');
  }
  const admin = await request.newContext();
  await apiPost(admin, '/auth/login', { email: SUPER_ADMIN_EMAIL, password: SUPER_ADMIN_PASSWORD });
  return admin;
}

/** The dispatch-fixture product id, by SKU -- never hardcoded, since the
 *  fixture's own id is only knowable live. */
export async function dispatchProductId(dispatchVendor: APIRequestContext): Promise<string> {
  const products = await apiGet<Array<{ id: string; sku: string }>>(dispatchVendor, '/vendor/products');
  const found = products.find((p) => p.sku === DISPATCH_PRODUCT_SKU);
  if (!found) {
    throw new Error(
      `Dispatch fixture product (sku ${DISPATCH_PRODUCT_SKU}) not found -- run ` +
        `"pnpm --filter @bmpl/database seed:uat" against this API first (packages/database/prisma/seed-uat-logistics.ts).`,
    );
  }
  return found.id;
}

export async function dispatchVendorContext(): Promise<APIRequestContext> {
  const ctx = await request.newContext();
  await apiPost(ctx, '/auth/login', { email: DISPATCH_VENDOR_EMAIL, password: DISPATCH_VENDOR_PASSWORD });
  return ctx;
}
