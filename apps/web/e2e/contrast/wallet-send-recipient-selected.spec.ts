import { test } from '@playwright/test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { loginAsRole, UAT_CUSTOMER_EMAIL } from '../support/auth';
import { settleForSnapshot, CONTRAST_VIEWPORTS } from '../support/visual';
import { sweepContrast, formatSweepReport, writeSweepResultRecords } from '../support/contrast-sweep';
import { assertRatchet, assertAllWidthsExamined, type KnownViolationEntry } from '../support/contrast-ratchet';

/**
 * The spec that actually answers god's question (OVERNIGHT-MERGE-QUEUE,
 * 2026-11-29): "if the send-page exception at :313 measures BELOW 4.5 on
 * that bg-slate-50 surface, tell me -- do not quietly fix it and do not
 * allowlist it. We reasoned that one was safe; I want to know if we were
 * wrong, and that is a decision, not a cleanup."
 *
 * apps/web/app/wallet/send/page.tsx's recipient card (data-testid
 * send-money-recipient-card) only renders its "Sending to {name}" row
 * (text-slate-900, :304) and "Change" button (text-belize-blue, :313)
 * AFTER a recipient lookup succeeds -- wallet-send.spec.ts's plain page
 * load never reaches this state, so that spec cannot measure it. This one
 * drives the real lookup flow (the same `#recipient-email` fill +
 * `send-money-find-recipient` click wallet-p2p-transfer.local-only.spec.ts
 * uses) to render the card for real, then sweeps it.
 *
 * It looks up the SAME account that is logged in, by its own email
 * (UAT_CUSTOMER_EMAIL). `lookupTransferRecipient` (apps/api/src/wallet/
 * wallet.service.ts) does a plain email lookup with no self-check -- only
 * `transferFunds` rejects a self-transfer ("You cannot send money to
 * yourself.", wallet.service.ts:637), and this spec never calls that
 * endpoint. No second fixture account exists to look up instead
 * (apps/web/e2e/support/auth.ts has exactly one CUSTOMER fixture), and
 * registering a throwaway one is what wallet-p2p-transfer.local-only.spec.ts
 * does for real transfer testing -- out of scope for a read-only contrast
 * sweep. Self-lookup renders the identical card markup a real recipient
 * would; the measurement is of the CSS, not of who is named in it.
 *
 * Same sampler/ratchet/baseline machinery as the rest of this directory,
 * scoped to its own route label since there is no second navigable URL for
 * this state.
 */

const VIEWPORTS = CONTRAST_VIEWPORTS;
const ROUTE = '/wallet/send (recipient selected)';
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

test.describe('contrast: wallet send, recipient selected -- the :313 bg-slate-50 exception', () => {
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
        // nobody sees is indistinguishable from a pass" -- log before the
        // skip call so this is grep-able regardless of whether afterAll
        // ever runs for a fully-skipped file.
        console.log(`[contrast] SKIPPED ${ROUTE} @ ${viewport}px: no live API/seeded UAT customer fixture -- this width was never measured.`);
      }
      test.skip(!loggedIn, 'Needs a live API + seeded dev database with the UAT customer fixture -- not provisioned in CI unless the visual-regression job seeded it.');

      await page.setViewportSize({ width: viewport, height: 900 });
      await page.goto('/wallet/send');
      await settleForSnapshot(page);

      await page.locator('#recipient-email').fill(UAT_CUSTOMER_EMAIL);
      await page.getByTestId('send-money-find-recipient').click();
      const recipientCard = page.getByTestId('send-money-recipient-name');
      const appeared = await recipientCard
        .waitFor({ state: 'visible', timeout: 10_000 })
        .then(() => true)
        .catch(() => false);
      if (!appeared) {
        console.log(`[contrast] SKIPPED ${ROUTE} @ ${viewport}px: self-lookup did not render the recipient-selected card within 10s -- this width was never measured, not a clean result.`);
      }
      test.skip(!appeared, 'Self-lookup did not render the recipient-selected card within 10s -- cannot measure this state in this environment.');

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
