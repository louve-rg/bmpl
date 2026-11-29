import { test } from '@playwright/test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { loginAsRole } from '../support/auth';
import { settleForSnapshot, CONTRAST_VIEWPORTS } from '../support/visual';
import { sweepContrast, formatSweepReport, writeSweepResultRecords } from '../support/contrast-sweep';
import { assertRatchet, assertAllWidthsExamined, type KnownViolationEntry } from '../support/contrast-ratchet';

/**
 * Requirement 7 regression coverage for one of the three wallet SUB-routes
 * PR #972 (`fix/wallet-link-color-sweep`) retargeted, left unmeasured by
 * wallet.spec.ts -- that spec only covers `/wallet` itself (god,
 * OVERNIGHT-MERGE-QUEUE, 2026-11-29: "three routes you edited this morning
 * are completely unmeasured").
 *
 * This spec is the PLAIN page-load state only -- the recipient field empty,
 * no card selected. It does NOT exercise the deliberate `text-belize-blue`/
 * `text-slate-900` exception at wallet/send/page.tsx:304/313 (the "Sending
 * to {name}" row and its "Change" button, inside a `bg-slate-50` box),
 * because that markup does not render until a recipient has been looked up.
 * See wallet-send-recipient-selected.spec.ts for the spec that drives that
 * state and measures it directly -- that is the one answering god's actual
 * question, not this one.
 *
 * Same sampler/ratchet/baseline machinery as the rest of this directory.
 */

const VIEWPORTS = CONTRAST_VIEWPORTS;
const ROUTE = '/wallet/send';
const KNOWN_VIOLATIONS: KnownViolationEntry[] = JSON.parse(
  fs.readFileSync(path.join(__dirname, '..', 'contrast-known-violations.json'), 'utf8'),
);

// See analytics.spec.ts's identical copy of this comment for the full
// mechanism (Playwright restarts its worker after a failed test, resetting
// this module -- workers:1/fullyParallel:false rules out parallel splitting
// only, not that).
const discoveredPassNames = new Set<string>();
let contributedCount = 0;

function recordPassNames(result: { text: { pass: Array<{ element: { accessibleRole: string | null; accessibleName: string | null } }> }; icon: { pass: Array<{ element: { accessibleRole: string | null; accessibleName: string | null } }> } }): void {
  contributedCount += 1;
  for (const reading of [...result.text.pass, ...result.icon.pass]) {
    discoveredPassNames.add(`role=${reading.element.accessibleRole ?? '(none)'} name="${reading.element.accessibleName ?? '(none)'}"`);
  }
}

test.describe('contrast: wallet send (empty state) -- W1 sub-route', () => {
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
      await page.goto(ROUTE);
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
