import { test } from '@playwright/test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { loginAsRole } from '../support/auth';
import { settleForSnapshot, CONTRAST_VIEWPORTS } from '../support/visual';
import { sweepContrast, formatSweepReport, writeSweepResultRecords } from '../support/contrast-sweep';
import { assertRatchet, assertAllWidthsExamined, type KnownViolationEntry } from '../support/contrast-ratchet';

/**
 * Requirement 7 regression coverage for one of W1's sibling pages
 * (WEB-CONTRAST-SWEEP / OVERNIGHT-MERGE-QUEUE, god, 2026-11-29): one of the
 * three other pages #936 moved into the dashboard's glass shell alongside
 * wallet, fixed in the same PR #966 commit (a1007ce5) that fixed wallet
 * itself. No real-pixel spec existed for this route before now -- god's own
 * handoff named it as the single highest-value item on the floor, because
 * every page where the night's defect was found was a page with no contrast
 * spec, and the one spec that did exist (wallet.spec.ts) caught a violation
 * its own author had missed within an hour of existing.
 *
 * Several of this page's own text-belize-navy/text-belize-blue instances
 * are deliberately NOT bugs -- they sit inside literal `bg-white`/
 * `bg-emerald-50` product cards, a fixed non-adaptive surface (see PR #972's
 * commit message for the full surface-by-surface check). This spec measures
 * the real painted result rather than re-deriving that by reading the
 * markup, so it is the thing that actually proves those cards still read
 * correctly rather than merely arguing that they should.
 *
 * Same sampler/ratchet/baseline machinery as the rest of this directory --
 * `apps/web/lib/adaptive-text-guard.test.ts` is this spec's fast,
 * no-browser complement, not a substitute for it.
 */

const VIEWPORTS = CONTRAST_VIEWPORTS;
const ROUTE = '/wishlist';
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

test.describe('contrast: wishlist (W1 sibling)', () => {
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
