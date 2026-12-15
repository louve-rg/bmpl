import { test, expect, type Page } from '@playwright/test';

/**
 * [LOCAL ONLY, MDF-1775] Real browser journey proving the happy path: with
 * `locationVisibility` explicitly set to APPROXIMATE_MAP and real
 * coordinates, a pin placed through the real PropertyForm UI renders on the
 * public listing's map for a separate customer, at desktop AND mobile
 * widths, against the real local API and web server.
 *
 * This is NOT a fix for the client's original report. Investigation
 * (2026-12-15, god's messages on MDF-1775) found:
 * - The production listing this symptom was reported against is
 *   `locationVisibility=LOCALITY_ONLY` with NO coordinates stored at all.
 *   `publicLocation()` (apps/api/src/realestate/properties.service.ts)
 *   correctly withholds coordinates for DISTRICT_ONLY/LOCALITY_ONLY, and
 *   there are none to withhold here either way -- the public page is
 *   behaving exactly as designed for that row. There is no rendering bug.
 * - `apps/api/test/realestate.integration.spec.ts` confirms directly against
 *   the database that coordinates DO persist through create, edit and
 *   republish when a pin is actually saved -- persistence is not broken.
 * - The real gap is PropertyForm.tsx's pin picker and its "Location
 *   visibility" select being two fully independent controls: dropping a pin
 *   never changes visibility. Whether that should change, or what the
 *   default visibility should be, is a product/privacy decision for the
 *   owner (Edward) to make -- not something this agent decided or coded.
 *   Reported to god as a UX finding, not fixed here.
 *
 * So this spec explicitly SELECTS "Approximate map" in the real UI after
 * dropping the pin (never relying on any default), to prove the rendering
 * path itself works end to end -- the regression coverage the dispatch
 * asked for, which was missing regardless of the production cause.
 *
 * The owner's account, role application (with document upload) and admin
 * approval are done via the real API (same mechanism
 * packages/database/prisma/seed-uat-roles.ts uses, and the pattern
 * mdf705-terminal-manager-operator-login.local-only.spec.ts already
 * establishes for this suite) -- that machinery is not the bug and is
 * already covered elsewhere. The steps that matter here -- the owner placing
 * a pin and explicitly choosing a visibility through the real PropertyForm
 * UI, and a separate customer viewing the real public page -- run through
 * the actual browser.
 */
const WEB = process.env.BASE_URL ?? 'http://localhost:3177';
const API = process.env.API_BASE_URL ?? 'http://localhost:4025';
const ADMIN_EMAIL = process.env.SEED_SUPER_ADMIN_EMAIL ?? 'admin@bzemarketplace.com';
const ADMIN_PASSWORD = process.env.SEED_SUPER_ADMIN_PASSWORD;

// Within Belize (packages/shared BELIZE_BOUNDS) -- LocationPicker refuses anything outside it.
const PIN_LAT = 17.4957;
const PIN_LNG = -88.1877;

const stamp = Date.now();

/** `body` may be a plain `number[]` (raw bytes, structured-clones fine) which is
 *  rebuilt into a Uint8Array inside the page before being handed to fetch --
 *  a raw array is not valid fetch BodyInit, only what's constructed FROM it. */
async function apiFetch<T>(page: Page, path: string, init: Omit<RequestInit, 'body'> & { body?: string | number[] } = {}): Promise<{ status: number; body: T }> {
  return page.evaluate(
    async ({ path, init }) => {
      const win = window as unknown as { API_BASE: string };
      const method = (init.method as string | undefined) ?? 'GET';
      let csrfToken: string | undefined;
      if (method !== 'GET') {
        csrfToken = document.cookie.match(/(?:^|;\s*)csrf_token=([^;]+)/)?.[1];
        if (!csrfToken) {
          await fetch(`${win.API_BASE}/api/auth/csrf`, { credentials: 'include', cache: 'no-store' }).catch(() => {});
          csrfToken = document.cookie.match(/(?:^|;\s*)csrf_token=([^;]+)/)?.[1];
        }
        csrfToken = csrfToken ? decodeURIComponent(csrfToken) : undefined;
      }
      const body = Array.isArray(init.body) ? new Uint8Array(init.body) : init.body;
      const res = await fetch(`${win.API_BASE}/api${path}`, {
        method,
        body,
        credentials: 'include',
        headers: { ...(init.headers as Record<string, string> | undefined), ...(csrfToken ? { 'x-csrf-token': csrfToken } : {}) },
      });
      const text = await res.text();
      let parsed: unknown = null;
      try {
        parsed = text ? JSON.parse(text) : null;
      } catch {
        parsed = text;
      }
      return { status: res.status, body: parsed };
    },
    { path, init: { ...init, headers: init.headers ?? {} } },
  ) as Promise<{ status: number; body: T }>;
}

/** Same page.evaluate shape as apiFetch, but with API as a free variable the page can see. */
async function withApiBase(page: Page): Promise<void> {
  await page.addInitScript((api) => {
    (window as unknown as { API_BASE: string }).API_BASE = api;
  }, API);
}

test('MDF-1775: owner places a pin and explicitly sets Approximate map through the real PropertyForm UI, and a separate customer sees the map on the public page (desktop + mobile)', async ({
  browser,
}) => {
  test.setTimeout(120_000);

  const ownerContext = await browser.newContext({ permissions: ['geolocation'], geolocation: { latitude: PIN_LAT, longitude: PIN_LNG } });
  const ownerPage = await ownerContext.newPage();
  await withApiBase(ownerPage);
  const ownerEmail = `mdf1775-owner-${stamp}@example.bz`;
  const password = 'Mdf1775OwnerPass!';

  // ---- Owner signs up through the real form ----
  await ownerPage.goto(`${WEB}/register`);
  await ownerPage.getByLabel('First name').fill('Mdf1775');
  await ownerPage.getByLabel('Last name').fill('Owner');
  await ownerPage.getByLabel('Email').fill(ownerEmail);
  await ownerPage.getByLabel('Password').fill(password);
  await ownerPage.getByRole('checkbox').check();
  await ownerPage.getByRole('button', { name: /create account/i }).click();
  await ownerPage.waitForURL(/\/dashboard/, { timeout: 15_000 });
  console.log('STEP 1 owner registered through the real form: OK');

  // ---- Verify email (dev mailbox), apply for PROPERTY_OWNER, admin approves ----
  const mailbox = await apiFetch<{ body: string }>(ownerPage, `/dev/emails/latest?email=${encodeURIComponent(ownerEmail)}`);
  const vToken = mailbox.body?.body?.match(/token=([^"&\s]+)/)?.[1];
  expect(vToken, 'no verification token in the dev mailbox -- is NODE_ENV production?').toBeTruthy();
  expect((await apiFetch(ownerPage, '/auth/verify-email', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: vToken }) })).status).toBe(201);

  const pdf = new Uint8Array(
    new TextEncoder().encode('%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]>>endobj\nxref\n0 4\ntrailer<</Size 4/Root 1 0 R>>\n%%EOF\n'),
  );
  const keys: string[] = [];
  for (const label of ['id', 'supporting']) {
    const up = await apiFetch<{ key?: string }>(ownerPage, `/roles/applications/PROPERTY_OWNER/documents/upload?filename=mdf1775-${label}.pdf`, {
      method: 'POST',
      headers: { 'content-type': 'application/pdf' },
      body: Array.from(pdf), // structured-cloned through page.evaluate as a plain array; re-typed below
    });
    expect(up.status, `document upload (${label}) failed`).toBe(201);
    expect(up.body.key, `document upload (${label}) returned no key`).toBeTruthy();
    keys.push(up.body.key!);
  }
  const applied = await apiFetch<{ applicationId: string }>(ownerPage, '/roles/applications', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ roleCode: 'PROPERTY_OWNER', message: 'MDF-1775 e2e', documentKeys: keys }),
  });
  expect(applied.status, 'PROPERTY_OWNER application failed').toBe(201);
  console.log('STEP 2 owner verified + applied for PROPERTY_OWNER: OK');

  expect(ADMIN_PASSWORD, 'SEED_SUPER_ADMIN_PASSWORD not set in this environment -- hard stop, not a skip').toBeTruthy();
  const adminContext = await browser.newContext();
  const adminPage = await adminContext.newPage();
  await withApiBase(adminPage);
  await adminPage.goto(`${WEB}/login`);
  await adminPage.getByLabel('Email').fill(ADMIN_EMAIL);
  await adminPage.getByLabel('Password').fill(ADMIN_PASSWORD!);
  await adminPage.getByRole('button', { name: /sign in/i }).click();
  await adminPage.waitForURL(/\/dashboard/, { timeout: 15_000 });
  const approve = await apiFetch(adminPage, '/admin/applications/approve', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ applicationId: applied.body.applicationId, note: 'MDF-1775 e2e' }),
  });
  expect(approve.status, 'admin approval of the PROPERTY_OWNER application failed').toBe(201);
  console.log('STEP 3 admin approved the role application: OK');

  // ---- Owner profile (real API, not the feature under test) ----
  await ownerPage.reload();
  const profile = await apiFetch(ownerPage, '/property-owner/profile', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ legalName: 'Mdf1775 Owner', displayName: 'Mdf1775 Owner', email: ownerEmail, district: 'BELIZE', contactPreference: 'EMAIL' }),
  });
  expect(profile.status, 'owner profile upsert failed').toBe(200);

  // ---- THE ACTUAL BUG: owner creates a listing through the real PropertyForm UI ----
  await ownerPage.goto(`${WEB}/dashboard/property-owner/listings/new`);
  const title = `MDF1775 E2E House ${stamp}`;
  await ownerPage.getByLabel('Title').fill(title);
  await ownerPage.getByLabel('Description').fill('A real-browser e2e listing for MDF-1775, not a real property.');
  await ownerPage.getByLabel('Price (BZ$)').fill('450000');
  // getByLabel('District') also matches the "Location visibility" select --
  // its accessible name picks up the "District only" option text. The real
  // District field is the first (and only pre-pin) match in DOM order.
  await ownerPage.getByLabel('District').first().selectOption('BELIZE');

  // Drop the pin the way a real owner does: the map picker's own "use my
  // current location" button, with geolocation mocked to a fixed point
  // inside Belize (see newContext above) -- deterministic, no map-pixel math.
  await ownerPage.getByRole('button', { name: /use my current location/i }).click();
  await expect(ownerPage.getByText(/pin set|current location/i).first(), 'pin was not confirmed as placed').toBeVisible({ timeout: 15_000 });

  // EXPLICITLY select "Approximate map" -- the picker and this select are
  // two independent controls (that disconnect is a separate, reported UX
  // finding, not something this fix changes); proving the happy path means
  // choosing visibility on purpose, never relying on any default.
  await ownerPage.getByLabel('Location visibility').selectOption('APPROXIMATE_MAP');
  console.log('STEP 4 pin placed via the real picker UI, visibility explicitly set to Approximate map: OK');

  await ownerPage.getByRole('button', { name: /save and continue/i }).click();
  // Exclude "new" -- the create page's own URL already matches a bare
  // [^/]+ tail, so without the exclusion this resolves immediately against
  // the pre-save URL instead of waiting for the post-save redirect.
  await ownerPage.waitForURL(/\/dashboard\/property-owner\/listings\/(?!new\b)[^/]+/, { timeout: 15_000 });
  const listingId = ownerPage.url().split('/').filter(Boolean).pop()?.split('?')[0];
  expect(listingId, 'no listing id in the post-save URL').toBeTruthy();
  console.log('STEP 5 listing saved:', listingId);

  // ---- Submit for review (real UI button), admin approves (API -- not the feature under test) ----
  await ownerPage.getByRole('button', { name: /submit for review/i }).click();
  await expect(ownerPage.getByText(/submitted|under review/i).first()).toBeVisible({ timeout: 10_000 });
  const moderate = await apiFetch(adminPage, `/admin/properties/${listingId}/moderate`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'APPROVE' }),
  });
  expect(moderate.status, 'admin moderation APPROVE failed').toBe(201);
  const published = moderate.body as { status: string; slug: string };
  expect(published.status).toBe('PUBLISHED');
  console.log('STEP 6 admin approved -> PUBLISHED, slug:', published.slug);

  // ---- A SEPARATE, anonymous customer views the public listing: desktop ----
  const desktopCustomer = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const desktopPage = await desktopCustomer.newPage();
  await desktopPage.goto(`${WEB}/properties/${published.slug}`);
  await expect(desktopPage.getByRole('heading', { name: title })).toBeVisible({ timeout: 15_000 });
  const desktopMap = desktopPage.locator('.leaflet-container').first();
  await expect(desktopMap, 'DESKTOP: no map rendered on the public listing for a listing where the owner placed a pin').toBeVisible({ timeout: 15_000 });
  await expect(desktopPage.getByText(/approximate area only/i), 'DESKTOP: missing the "approximate, not exact" disclosure near the map').toBeVisible();
  console.log('STEP 7 DESKTOP customer sees the map: OK');
  await desktopCustomer.close();

  // ---- Same check at a mobile viewport, in a fresh anonymous context ----
  const mobileCustomer = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const mobilePage = await mobileCustomer.newPage();
  await mobilePage.goto(`${WEB}/properties/${published.slug}`);
  await expect(mobilePage.getByRole('heading', { name: title })).toBeVisible({ timeout: 15_000 });
  const mobileMap = mobilePage.locator('.leaflet-container').first();
  await expect(mobileMap, 'MOBILE: no map rendered on the public listing for a listing where the owner placed a pin').toBeVisible({ timeout: 15_000 });
  console.log('STEP 8 MOBILE customer sees the map: OK');
  await mobileCustomer.close();

  await ownerContext.close();
  await adminContext.close();
});

test('MDF-1775: a listing with no coordinates at all still degrades gracefully -- no map box, no error', async ({ browser, page }) => {
  test.setTimeout(60_000);
  expect(ADMIN_PASSWORD, 'SEED_SUPER_ADMIN_PASSWORD not set in this environment -- hard stop, not a skip').toBeTruthy();

  const ownerContext = await browser.newContext();
  const ownerPage = await ownerContext.newPage();
  await withApiBase(ownerPage);
  const ownerEmail = `mdf1775-nopin-owner-${stamp}@example.bz`;
  const password = 'Mdf1775OwnerPass!';
  await ownerPage.goto(`${WEB}/register`);
  await ownerPage.getByLabel('First name').fill('Nopin');
  await ownerPage.getByLabel('Last name').fill('Owner');
  await ownerPage.getByLabel('Email').fill(ownerEmail);
  await ownerPage.getByLabel('Password').fill(password);
  await ownerPage.getByRole('checkbox').check();
  await ownerPage.getByRole('button', { name: /create account/i }).click();
  await ownerPage.waitForURL(/\/dashboard/, { timeout: 15_000 });

  const mailbox = await apiFetch<{ body: string }>(ownerPage, `/dev/emails/latest?email=${encodeURIComponent(ownerEmail)}`);
  const vToken = mailbox.body?.body?.match(/token=([^"&\s]+)/)?.[1];
  await apiFetch(ownerPage, '/auth/verify-email', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: vToken }) });
  const pdf = Array.from(new TextEncoder().encode('%PDF-1.4\n%%EOF\n'));
  const keys: string[] = [];
  for (const label of ['id', 'supporting']) {
    const up = await apiFetch<{ key?: string }>(ownerPage, `/roles/applications/PROPERTY_OWNER/documents/upload?filename=nopin-${label}.pdf`, {
      method: 'POST',
      headers: { 'content-type': 'application/pdf' },
      body: pdf,
    });
    keys.push(up.body.key!);
  }
  const applied = await apiFetch<{ applicationId: string }>(ownerPage, '/roles/applications', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ roleCode: 'PROPERTY_OWNER', message: 'MDF-1775 e2e no-pin', documentKeys: keys }),
  });

  const adminContext = await browser.newContext();
  const adminPage = await adminContext.newPage();
  await withApiBase(adminPage);
  await adminPage.goto(`${WEB}/login`);
  await adminPage.getByLabel('Email').fill(ADMIN_EMAIL);
  await adminPage.getByLabel('Password').fill(ADMIN_PASSWORD!);
  await adminPage.getByRole('button', { name: /sign in/i }).click();
  await adminPage.waitForURL(/\/dashboard/, { timeout: 15_000 });
  await apiFetch(adminPage, '/admin/applications/approve', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ applicationId: applied.body.applicationId, note: 'MDF-1775 e2e no-pin' }),
  });
  await ownerPage.reload();
  await apiFetch(ownerPage, '/property-owner/profile', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ legalName: 'Nopin Owner', displayName: 'Nopin Owner', email: ownerEmail, district: 'BELIZE', contactPreference: 'EMAIL' }),
  });

  const title = `MDF1775 No Pin House ${stamp}`;
  const created = await apiFetch<{ id: string; slug: string }>(ownerPage, '/property-owner/listings', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      purpose: 'FOR_SALE', propertyType: 'HOUSE', title,
      description: 'No coordinates at all -- must degrade gracefully, no empty map box.',
      priceMinor: 20000000, district: 'BELIZE',
    }),
  });
  await apiFetch(ownerPage, `/property-owner/listings/${created.body.id}/submit`, { method: 'POST' });
  const moderate = await apiFetch<{ slug: string; status: string }>(adminPage, `/admin/properties/${created.body.id}/moderate`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'APPROVE' }),
  });
  expect(moderate.body.status).toBe('PUBLISHED');

  await page.goto(`${WEB}/properties/${moderate.body.slug}`);
  await expect(page.getByRole('heading', { name: title })).toBeVisible({ timeout: 15_000 });
  await expect(page.locator('.leaflet-container')).toHaveCount(0);
  await expect(page.getByText(/approximate area only/i)).toHaveCount(0);
  console.log('STEP: no-coordinates listing shows no map box and no error -- OK');

  await ownerContext.close();
  await adminContext.close();
});
