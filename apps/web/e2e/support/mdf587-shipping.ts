import { expect, type Browser, type BrowserContext, type Page, type Response } from '@playwright/test';
import { tryLogin, UAT_FIXTURE_PASSWORD } from './auth';

/** The same base URL rule both specs use. */
const BASE = process.env.BASE_URL ?? 'http://localhost:3177';

/**
 * The steps the two mdf587 local-only specs share: getting a leg to the UAT
 * driver, and reading a delivery code from the person who is meant to hold it.
 * Real pages and real API calls only, no database access.
 */

async function request<T>(page: Page, method: 'GET' | 'POST', path: string, body?: unknown): Promise<{ status: number; body: T }> {
  return page.evaluate(
    async ({ method, path, body }) => {
      let headers: Record<string, string> = {};
      if (method === 'POST') {
        const read = () => document.cookie.match(/(?:^|;\s*)csrf_token=([^;]+)/)?.[1];
        if (!read()) await fetch('/api/auth/csrf', { credentials: 'include', cache: 'no-store' });
        headers = { 'Content-Type': 'application/json', 'x-csrf-token': decodeURIComponent(read() ?? '') };
      }
      const res = await fetch(`/api${path}`, {
        method,
        headers,
        credentials: 'include',
        cache: 'no-store',
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const text = await res.text();
      let parsed: unknown = text;
      try {
        parsed = JSON.parse(text);
      } catch {
        // not JSON: keep the text so a failed assertion can show it
      }
      return { status: res.status, body: parsed };
    },
    { method, path, body },
  ) as Promise<{ status: number; body: T }>;
}

type SavedSession = Awaited<ReturnType<BrowserContext['storageState']>>;
const sessions = new Map<string, SavedSession>();

/**
 * A page signed in as a shared fixture account, in its own browser context.
 *
 * The first call signs in through the real login form; later calls reuse that
 * session. Signing in again for every test passes the API's limit of ten
 * sign-ins a minute partway through the file. Accounts a test creates for
 * itself still sign in for real.
 */
export async function signedInPage(browser: Browser, email: string, password: string): Promise<Page> {
  const saved = sessions.get(email);
  const context = await browser.newContext(saved ? { storageState: saved } : {});
  const page = await context.newPage();
  if (saved) {
    await page.goto(`${BASE}/dashboard`);
    await expect(page, `the saved session for ${email} is no longer signed in`).toHaveURL(/\/dashboard/);
  } else {
    expect(await tryLogin(page, email, password), `${email} could not log in -- hard stop, not a skip`).toBeTruthy();
    sessions.set(email, await context.storageState());
  }
  return page;
}

/**
 * Books and pays for a door-to-door parcel through the real booking form, from
 * the customer's first saved address, and returns its reference.
 *
 * The API allows ten quotes a minute and one booking on this form asks for two,
 * so a run of bookings can be told to wait. Only that answer (429) is retried,
 * once, after the time the API itself gives. Any other reason for the book
 * button staying disabled still fails.
 */
export async function bookDoorToDoorOnScreen(page: Page, recipientName: string, destinationPhone: string): Promise<string> {
  let quoteStatus = 0;
  let retryAfterSeconds = 0;
  const onResponse = (res: Response) => {
    if (!res.url().endsWith('/api/shipping/quote')) return;
    quoteStatus = res.status();
    retryAfterSeconds = Number(res.headers()['retry-after'] ?? 60);
  };
  page.on('response', onResponse);

  const fillForm = async () => {
    await page.goto(`${BASE}/dashboard/shipments/new`);
    await page.waitForTimeout(1500); // hubs/modes/wallet fetch, same wait the proven mdf560 spec used
    const collectGroup = page.getByRole('group', { name: 'Collect from' });
    await collectGroup.getByLabel('How would you like to give us the address?').selectOption('SAVED');
    await page.waitForTimeout(500);
    await collectGroup.getByLabel('Saved address', { exact: true }).selectOption({ index: 1 });
    const deliverGroup = page.getByRole('group', { name: 'Deliver to' });
    await deliverGroup.getByLabel('Full name').fill(recipientName);
    await deliverGroup.getByLabel('Phone').fill(destinationPhone);
    await deliverGroup.getByLabel('Street').fill('77 Freetown Road');
    await deliverGroup.getByLabel('City, town or village').fill('Belize City');
    await deliverGroup.getByLabel('District or island').selectOption('BELIZE');
    await page.waitForTimeout(1200); // debounced re-quote
  };

  await fillForm();
  if (quoteStatus === 429) {
    console.log(`[BOOKING] quote limit reached, waiting the ${retryAfterSeconds}s the API asked for`);
    await page.waitForTimeout((retryAfterSeconds + 1) * 1000);
    await fillForm();
  }

  const bookButton = page.getByRole('button', { name: /pay.*book shipment|book shipment/i }).first();
  await expect(bookButton, `book button never became enabled (last quote answered ${quoteStatus})`).toBeEnabled({ timeout: 10_000 });
  page.off('response', onResponse);
  await bookButton.click();
  await page.waitForURL((u) => u.pathname.startsWith('/dashboard/shipments/') && u.pathname !== '/dashboard/shipments/new', {
    timeout: 15_000,
  });
  const reference = decodeURIComponent(new URL(page.url()).pathname.split('/').pop() ?? '');
  expect(reference, 'no shipment reference in the post-booking URL').toBeTruthy();
  return reference;
}

/**
 * Puts the first leg in front of the UAT driver and opens it.
 *
 * With automatic dispatch on, this waits for the real offer. With it off, an
 * admin assigns the driver through the normal assign endpoint. The setting is
 * only ever read here, never changed.
 */
export async function openOfferedLeg(
  driverPage: Page,
  adminPage: Page,
  reference: string,
): Promise<{ legId: string; legUrl: string }> {
  const settings = await request<{ dispatchAutomatic: boolean }>(adminPage, 'GET', '/admin/ops/settings');
  expect(settings.status, 'could not read whether automatic dispatch is on').toBe(200);

  if (!settings.body.dispatchAutomatic) {
    const shipment = await request<{ legs: Array<{ id: string }> }>(
      adminPage,
      'GET',
      `/admin/logistics/shipments/${encodeURIComponent(reference)}`,
    );
    expect(shipment.status, `admin could not read ${reference}`).toBe(200);
    const driver = await request<{ id: string }>(driverPage, 'GET', '/driver/profile');
    expect(driver.status, 'could not read the UAT driver profile').toBe(200);
    const vehicles = await request<Array<{ id: string }>>(driverPage, 'GET', '/driver/vehicles');
    expect(vehicles.body.length, 'the UAT driver has no vehicle -- expected from seed-uat-logistics.ts').toBeGreaterThan(0);
    const assigned = await request(adminPage, 'POST', `/admin/logistics/legs/${shipment.body.legs[0]!.id}/assign`, {
      driverProfileId: driver.body.id,
      vehicleId: vehicles.body[0]!.id,
    });
    expect(assigned.status, `admin assign refused: ${JSON.stringify(assigned.body)}`).toBe(201);
  }
  console.log(`[DISPATCH] ${reference} ${settings.body.dispatchAutomatic ? 'left to automatic dispatch' : 'assigned by an admin (automatic dispatch is off)'}`);

  // Wait for the job itself to appear. The page loads its jobs after it has
  // rendered, so reading the text straight after goto() misses a job that is
  // there. Reload between waits because an automatic offer can take ~100s.
  const job = driverPage.getByText(reference, { exact: false }).first();
  await expect(async () => {
    await driverPage.goto(`${BASE}/dashboard/driver/jobs`);
    await expect(job).toBeVisible({ timeout: 10_000 });
  }, `${reference} never appeared on the UAT driver's jobs page`).toPass({ timeout: 150_000 });

  await job.click();
  await driverPage.waitForURL(/\/dashboard\/driver\/shipping\//, { timeout: 20_000 });
  const legUrl = driverPage.url();
  return { legId: legUrl.split('/').pop() ?? '', legUrl };
}

/**
 * Registers a new recipient account and saves the parcel to it through the
 * sender's real tracking link.
 *
 * It has to be a new account: a claim needs a test account whose phone or
 * email matches the parcel's destination, and the UAT customer and driver are
 * already the sender and the courier.
 */
export async function claimAsNewRecipient(
  browser: Browser,
  opts: { senderPage: Page; adminPage: Page; reference: string; phone: string; email: string },
): Promise<Page> {
  const { senderPage, adminPage, reference, phone, email } = opts;
  await senderPage.goto(`${BASE}/dashboard/shipments/${encodeURIComponent(reference)}`);
  const shareLink = await senderPage.getByLabel('Recipient tracking link').inputValue();
  expect(shareLink, "no recipient tracking link on the sender's shipment page").toContain('/track/');

  const recipientPage = await (await browser.newContext()).newPage();
  await recipientPage.goto(shareLink);
  await expect(recipientPage.getByText(reference).first(), 'the public tracking page did not open this parcel').toBeVisible();

  await recipientPage.goto(`${BASE}/register`);
  await recipientPage.getByLabel('First name').fill('Mdf587');
  await recipientPage.getByLabel('Last name').fill('Recipient');
  await recipientPage.getByLabel('Email').fill(email);
  await recipientPage.getByLabel('Password').fill(UAT_FIXTURE_PASSWORD);
  await recipientPage.getByRole('checkbox').check();
  await recipientPage.getByRole('button', { name: 'Create account' }).click();
  await recipientPage.waitForURL(/\/dashboard/, { timeout: 15_000 });

  await recipientPage.goto(`${BASE}/dashboard/profile`);
  await recipientPage.getByLabel('Phone').fill(phone);
  await recipientPage.getByRole('button', { name: 'Save changes' }).click();
  await expect(recipientPage.getByText('Profile saved.'), 'profile phone save did not confirm').toBeVisible({ timeout: 10_000 });

  const found = await request<{ items: Array<{ id: string; email: string }> }>(
    adminPage,
    'GET',
    `/admin/users?query=${encodeURIComponent(email)}`,
  );
  const userId = found.body.items?.find((u) => u.email === email)?.id;
  expect(userId, 'could not find the new recipient account via /admin/users').toBeTruthy();
  const flagged = await request(adminPage, 'POST', '/admin/users/test-flag', {
    userId,
    isTest: true,
    reason: 'MDF-587 E2E recipient-claim account',
  });
  expect(flagged.status, `marking the recipient as a test account failed: ${JSON.stringify(flagged.body)}`).toBe(201);

  await recipientPage.goto(shareLink);
  await recipientPage.getByRole('button', { name: 'Save to my account' }).click();
  await expect(
    recipientPage.getByText('Saved. This parcel now shows up in your BML account too.'),
    'claim click did not show the "Saved" confirmation',
  ).toBeVisible({ timeout: 10_000 });
  return recipientPage;
}

/**
 * Reads the delivery code off the RECIPIENT's own page, and proves the sender
 * is not shown it. The code is the recipient's proof that the parcel reached
 * them, so a sender who can read it out defeats the check (MDF-1040).
 */
export async function readRecipientDeliveryCode(recipientPage: Page, senderPage: Page, reference: string): Promise<string> {
  await recipientPage.goto(`${BASE}/dashboard/incoming/${encodeURIComponent(reference)}`);
  const card = recipientPage.getByRole('heading', { name: 'Your delivery code', exact: true }).locator('..');
  await expect(card, "no 4-digit delivery code on the recipient's own page").toContainText(/(?<!\d)\d{4}(?!\d)/);
  const code = (await card.innerText()).match(/(?<!\d)\d{4}(?!\d)/)![0];

  await senderPage.goto(`${BASE}/dashboard/shipments/${encodeURIComponent(reference)}`);
  await expect(senderPage.getByText('Your recipient has a delivery code', { exact: true })).toBeVisible();
  await expect(senderPage.getByText('Your delivery code', { exact: true }), "the sender is shown the recipient's code").toHaveCount(0);
  const senderView = await request<{ legs: Array<{ handoffPin?: string | null }> }>(
    senderPage,
    'GET',
    `/shipping/${encodeURIComponent(reference)}`,
  );
  expect(senderView.status).toBe(200);
  expect(
    senderView.body.legs.every((l) => l.handoffPin == null),
    "the sender's API response carries the recipient's delivery code",
  ).toBe(true);
  return code;
}

/** Proves the shipment is really finished, as the sender's own account sees it. */
export async function expectDelivered(senderPage: Page, reference: string): Promise<void> {
  await expect
    .poll(
      async () =>
        (await request<{ status: string }>(senderPage, 'GET', `/shipping/${encodeURIComponent(reference)}`)).body.status,
      { message: `${reference} did not reach DELIVERED after the code was accepted`, timeout: 15_000 },
    )
    .toBe('DELIVERED');
}
