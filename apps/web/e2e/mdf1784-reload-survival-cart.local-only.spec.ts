import { test, expect, type Page, type APIRequestContext } from '@playwright/test';
import { tryLogin } from './support/auth';
import { superAdminContext, dispatchVendorContext, dispatchProductId, freshTestCustomer, apiPost, WS1_PASSWORD } from './support/ws1-checkout-fixtures';
import { assertSurvivesReload } from './support/reload-survival';

/**
 * [LOCAL ONLY, MDF-1784] The reload-survival instrument pointed at a real
 * surface — proving it passes on state that genuinely does survive, on a page
 * whose behaviour is not in dispute on `main`.
 *
 * THE PAIR. `mdf1784-reload-survival-instrument.spec.ts` (CI, every pull
 * request) proves the helper CAN FAIL. This file proves it does not simply
 * fail on everything. Neither half is evidence without the other, which is
 * why they are named for the instrument rather than for the cart.
 *
 * WHY A SURFACE THAT ALREADY WORKS, instead of one of the three defects this
 * instrument exists for. #1336 (a recipient's code entry on the tracking
 * page), #1342 (an admin recovery confirmation that unmounts) and #1358 (a
 * terminal counter queue that counted client-side instead of re-reading) are
 * three instances of the same bug class, and all three are still OPEN. A
 * guard written against `main` for any of them would go red for the right
 * reason and be indistinguishable from a broken harness — and the first thing
 * anyone would do is doubt the instrument rather than read it. The guards
 * attach as each fix merges.
 *
 * WHY A REAL BROWSER. All three of those fixes are proven only in jsdom with a
 * stubbed fetch. #1358's own test reads
 * `stubFetch({ queueRows: [RELEASE_ROW], queueRowsAfter: [] })` — the stub
 * returns the after-state because the test told it to, which is exactly what a
 * real reload is not obliged to do.
 *
 * WHAT THIS RUN NEEDS THAT CI CANNOT GIVE IT. The local-only runner starts the
 * web dev server (`support/server.ts`, port 3177) and nothing else — it does
 * not start the API, and `local-only-global-setup.ts` logs in as SUPER_ADMIN
 * and UAT_CUSTOMER before any spec runs. So this file needs a separately
 * running API with the UAT logistics seed applied
 * (`pnpm --filter @bmpl/database seed:uat`). CI deliberately never runs
 * `*.local-only.spec.ts` (`playwright.config.ts:28`), so a local run is this
 * file's only instrument.
 *
 * THE SURFACE: the cart's own quantity control. A real click on "Increase
 * quantity" persists through the cart API, and the cart is keyed by userId
 * rather than by session, so what comes back after a reload is a genuine round
 * trip and not remembered React state. Putting the FIRST item in the cart is
 * done through the API — a setup step, the same scope decision
 * `ws1-checkout-integrity-journey.local-only.spec.ts` states for itself. The
 * thing under test is the quantity the user changed with the button.
 *
 * The customer is fresh, disposable and isTest: this walks a cart around and
 * must never share an account with another spec.
 */

async function loginBrowser(page: Page, email: string): Promise<void> {
  const ok = await tryLogin(page, email, WS1_PASSWORD);
  expect(ok, `login as ${email} failed — the environment cannot run this spec`).toBeTruthy();
}

async function seedOneItem(customerApi: APIRequestContext, productId: string): Promise<void> {
  await apiPost(customerApi, '/cart/items', { productId, quantity: 1 });
}

/** The quantity as the user reads it: the live region between the two quantity buttons. */
function quantityText(page: Page) {
  return page.locator('[aria-live="polite"]').first();
}

test('a quantity the customer changed with the real button is still there after a real reload', async ({ page }) => {
  const admin = await superAdminContext();
  const vendor = await dispatchVendorContext();
  try {
    const productId = await dispatchProductId(vendor);
    const customer = await freshTestCustomer(admin, 'reload-survives', 0);
    try {
      await seedOneItem(customer.api, productId);

      await loginBrowser(page, customer.email);
      await page.goto('/cart');
      await expect(quantityText(page), 'the seeded cart item never rendered — a fixture problem, not a reload finding').toHaveText('1', { timeout: 15_000 });

      const { after } = await assertSurvivesReload(page, 'cart quantity', {
        // A real pointer-driven click, not an API call: the question is whether
        // what the USER did survives, so the user's own control presses it.
        act: async (p) => {
          await p.getByRole('button', { name: 'Increase quantity' }).first().click();
          await expect(quantityText(p), 'the quantity never reached 2 before the reload').toHaveText('2', { timeout: 15_000 });
        },
        read: async (p) => (await quantityText(p).textContent())?.trim() ?? '',
      });

      expect(after, 'the quantity the customer set with the button did not survive a reload').toBe('2');
    } finally {
      await customer.api.dispose();
    }
  } finally {
    await vendor.dispose();
    await admin.dispose();
  }
});
