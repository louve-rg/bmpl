import { test } from '@playwright/test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { loginAsRole } from '../support/auth';
import { settleForSnapshot, CONTRAST_VIEWPORTS } from '../support/visual';
import { sweepContrast, formatSweepReport, writeSweepResultRecords } from '../support/contrast-sweep';
import { assertRatchet, assertAllWidthsExamined, type KnownViolationEntry } from '../support/contrast-ratchet';

/**
 * Requirement 7 regression coverage for one of the three wallet SUB-routes
 * PR #972 retargeted, left unmeasured by wallet.spec.ts (god,
 * OVERNIGHT-MERGE-QUEUE, 2026-11-29).
 *
 * `/wallet/[id]` is a dynamic route with no fixed id to navigate to directly
 * -- it is the detail page for any non-TRANSFER ledger row (apps/web/app/
 * wallet/page.tsx:295, which routes TRANSFER rows to
 * `/wallet/transfers/[transactionId]` instead; see that route's own spec).
 * This spec goes through `/wallet` first, picks the first row whose
 * `data-transaction-type` is NOT `TRANSFER` (a TOPUP, a payment, etc.), and
 * navigates to its real id -- the same account the suite already logs in
 * as, no fabricated data. If the fixture account has no such row at a given
 * moment, the test skips rather than failing: an empty wallet history is an
 * environment-data gap, not a contrast defect, and asserting on a page that
 * never loaded would be a false signal either way.
 *
 * Same sampler/ratchet/baseline machinery as the rest of this directory.
 */

const VIEWPORTS = CONTRAST_VIEWPORTS;
const ROUTE = '/wallet/[id]';
const KNOWN_VIOLATIONS: KnownViolationEntry[] = JSON.parse(
  fs.readFileSync(path.join(__dirname, '..', 'contrast-known-violations.json'), 'utf8'),
);

const discoveredPassNames = new Set<string>();
let contributedCount = 0;

function recordPassNames(result: { text: { pass: Array<{ element: { accessibleRole: string | null; accessibleName: string | null } }> }; icon: { pass: Array<{ element: { accessibleRole: string | null; accessibleName: string | null } }> } }): void {
  contributedCount += 1;
  for (const reading of [...result.text.pass, ...result.icon.pass]) {
    discoveredPassNames.add(`role=${reading.element.accessibleRole ?? '(none)'} name="${reading.element.accessibleName ?? '(none)'}"`);
  }
}

test.describe('contrast: wallet transaction detail (non-transfer) -- W1 sub-route', () => {
  test.afterAll(() => {
    const scope = contributedCount >= VIEWPORTS.length ? 'across all widths' : `across the ${contributedCount} width(s) this worker ran before restarting (NOT all ${VIEWPORTS.length} -- see this block's own comment)`;
    console.log(`[contrast] web ${ROUTE} -- pass-bucket elements discovered ${scope}, contributed=${contributedCount}/${VIEWPORTS.length} (deduped by role+name; absence below is only "not discovered" when contributed equals the total):`);
    if (discoveredPassNames.size === 0) {
      console.log('  (none -- either nothing passed at any contributing width, or every test above was skipped/threw)');
    } else {
      for (const name of [...discoveredPassNames].sort()) console.log(`  - ${name}`);
    }
    assertAllWidthsExamined(contributedCount, VIEWPORTS.length, { route: ROUTE });
  });

  for (const viewport of VIEWPORTS) {
    test(`${ROUTE} has no un-allowlisted contrast violations at ${viewport}px`, async ({ page }) => {
      const loggedIn = await loginAsRole(page, 'CUSTOMER');
      if (!loggedIn) {
        // LOUD-SKIP (god, OVERNIGHT-MERGE-QUEUE, 2026-11-29): "a skip that
        // nobody sees is indistinguishable from a pass" -- a plain
        // test.skip() with no console output relies on afterAll's
        // assertAllWidthsExamined to ever surface a full-file skip, and
        // that hook may not even run when every test in its describe block
        // was skipped rather than executed. Logging BEFORE the skip call
        // (the only statement guaranteed to run) means this is grep-able in
        // the raw job log the same way a real measurement is, independent
        // of whether any afterAll hook fires at all.
        console.log(`[contrast] SKIPPED ${ROUTE} @ ${viewport}px: no live API/seeded UAT customer fixture -- this width was never measured.`);
      }
      test.skip(!loggedIn, 'Needs a live API + seeded dev database with the UAT customer fixture -- not provisioned in CI unless the visual-regression job seeded it.');

      await page.setViewportSize({ width: viewport, height: 900 });
      await page.goto('/wallet');
      await settleForSnapshot(page);
      await Promise.race([
        page.getByTestId('wallet-transaction-row').first().waitFor({ state: 'visible', timeout: 8_000 }),
        page.getByText('Nothing yet').waitFor({ state: 'visible', timeout: 8_000 }),
      ]).catch(() => {});

      const nonTransferRow = page.locator('[data-testid="wallet-transaction-row"]:not([data-transaction-type="TRANSFER"])').first();
      const found = (await nonTransferRow.count()) > 0;
      if (!found) {
        console.log(`[contrast] SKIPPED ${ROUTE} @ ${viewport}px: the logged-in fixture account has no non-TRANSFER wallet transaction right now -- this width was never measured, not a clean result.`);
      }
      test.skip(!found, 'The logged-in fixture account has no non-TRANSFER wallet transaction right now -- nothing to navigate to. Not a contrast result either way.');

      const href = await nonTransferRow.getAttribute('href');
      if (!href) throw new Error('wallet-transaction-row matched but had no href -- the page markup changed underneath this spec.');

      await page.goto(href);
      await settleForSnapshot(page);
      await page.waitForTimeout(500);

      const result = await sweepContrast(page);
      console.log(formatSweepReport(`web ${ROUTE} CUSTOMER @ ${viewport}px`, result));
      recordPassNames(result);
      writeSweepResultRecords(result, { route: ROUTE, viewport });

      if (result.text.measuredCount === 0) {
        throw new Error(`contrast sweep measured ZERO text elements on ${ROUTE} at ${viewport}px -- this is a false clean, not a pass. Investigate before trusting this run.`);
      }

      const scoped = KNOWN_VIOLATIONS.filter((e) => e.route === ROUTE && e.viewport === viewport);
      assertRatchet(result, scoped, { route: ROUTE, viewport });
    });
  }
});
