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
 * `/wallet/transfers/[transactionId]` is the privacy-scoped receipt for a
 * P2P transfer (apps/web/app/wallet/page.tsx:295's own comment: the generic
 * `/wallet/[id]` detail page was never built to hide the OTHER customer's
 * account internals, so TRANSFER rows get this route instead). Same
 * approach as wallet-transaction.spec.ts's sibling: go through `/wallet`
 * first, pick the first row whose `data-transaction-type` IS `TRANSFER`,
 * navigate to its real id. Skips, rather than fails, if the fixture account
 * has sent or received no transfer at the time the suite runs -- an empty
 * history is an environment-data gap, not a contrast result.
 *
 * Same sampler/ratchet/baseline machinery as the rest of this directory.
 */

const VIEWPORTS = CONTRAST_VIEWPORTS;
const ROUTE = '/wallet/transfers/[transactionId]';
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

test.describe('contrast: wallet transfer receipt (TRANSFER) -- W1 sub-route', () => {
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
        // LOUD-SKIP (god, OVERNIGHT-MERGE-QUEUE, 2026-11-29): see
        // wallet-transaction.spec.ts's identical comment -- logging before
        // the skip call is grep-able regardless of whether afterAll ever
        // runs for a fully-skipped file.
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

      const transferRow = page.locator('[data-testid="wallet-transaction-row"][data-transaction-type="TRANSFER"]').first();
      const found = (await transferRow.count()) > 0;
      if (!found) {
        console.log(`[contrast] SKIPPED ${ROUTE} @ ${viewport}px: the logged-in fixture account has no TRANSFER wallet transaction right now -- this width was never measured, not a clean result.`);
      }
      test.skip(!found, 'The logged-in fixture account has no TRANSFER wallet transaction right now -- nothing to navigate to. Not a contrast result either way.');

      const href = await transferRow.getAttribute('href');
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
