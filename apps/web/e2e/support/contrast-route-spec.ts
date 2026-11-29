import { test } from '@playwright/test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { loginAsRole, type FixtureRoleCode } from './auth';
import { settleForSnapshot, CONTRAST_VIEWPORTS } from './visual';
import { sweepContrast, formatSweepReport, writeSweepResultRecords } from './contrast-sweep';
import { assertRatchet, assertAllWidthsExamined, type KnownViolationEntry } from './contrast-ratchet';

/**
 * One contrast spec for one route, at all nine CONTRAST_VIEWPORTS. This is the
 * body shared by the Belize Connect specs (e2e/contrast/jobs-*.spec.ts,
 * companies*.spec.ts) so each route's file stays a few lines; it is the SAME
 * sampler, ratchet and known-violations machinery wallet.spec.ts /
 * settlements.spec.ts use, not a second implementation. See wallet.spec.ts's
 * header for the history of the bug class this guards (hardcoded dark text on
 * an adaptive surface) and analytics.spec.ts for the worker-restart note the
 * per-spec pass-name bookkeeping below exists because of.
 *
 * Contract, deliberately identical to the hand-written specs:
 *  - a login that cannot happen (no live API/seeded fixture) SKIPS that width,
 *    never passes it; `assertAllWidthsExamined` then fails the run if fewer
 *    than all nine widths actually measured something;
 *  - measuring ZERO text elements is a false clean and throws;
 *  - a violation is fixed or argued as debt -- never written into
 *    contrast-known-violations.json to quiet a failure.
 */

const KNOWN_VIOLATIONS: KnownViolationEntry[] = JSON.parse(
  fs.readFileSync(path.join(__dirname, '..', 'contrast-known-violations.json'), 'utf8'),
);

export interface ContrastRouteSpec {
  /** Route as the ratchet keys it, e.g. '/jobs'. Query strings are allowed in `url`, not here. */
  route: string;
  /** URL actually visited (defaults to `route`); use it for a filtered or parameterised state. */
  url?: string | (() => Promise<string | null>);
  /** Reason shown when `url()` returns null (the fixture it needs could not be built): the width SKIPS, never passes. */
  noFixtureReason?: string;
  /** Fixture role to log in as; omit for a public (guest) page. */
  role?: FixtureRoleCode;
  /** Human label for describe()/logs. */
  label: string;
  /** Why this spec may skip (only shown when a login/fixture is missing). */
  skipReason?: string;
  /** Optional state setup after the page is open (e.g. open a dialog); runs before measuring. */
  prepare?: (page: import('@playwright/test').Page) => Promise<void>;
}

export function defineContrastRouteSpec(spec: ContrastRouteSpec): void {
  const VIEWPORTS = CONTRAST_VIEWPORTS;
  const { route, role, label } = spec;
  const discoveredPassNames = new Set<string>();
  let contributedCount = 0;

  function recordPassNames(result: {
    text: { pass: Array<{ element: { accessibleRole: string | null; accessibleName: string | null } }> };
    icon: { pass: Array<{ element: { accessibleRole: string | null; accessibleName: string | null } }> };
  }): void {
    contributedCount += 1;
    for (const reading of [...result.text.pass, ...result.icon.pass]) {
      discoveredPassNames.add(`role=${reading.element.accessibleRole ?? '(none)'} name="${reading.element.accessibleName ?? '(none)'}"`);
    }
  }

  test.describe(`contrast: ${label}`, () => {
    test.afterAll(() => {
      const scope =
        contributedCount >= VIEWPORTS.length
          ? 'across all widths'
          : `across the ${contributedCount} width(s) this worker ran before restarting (NOT all ${VIEWPORTS.length})`;
      console.log(`[contrast] web ${route} -- pass-bucket elements discovered ${scope}, contributed=${contributedCount}/${VIEWPORTS.length}:`);
      if (discoveredPassNames.size === 0) {
        console.log('  (none -- either nothing passed at any contributing width, or every test above was skipped/threw)');
      } else {
        for (const name of [...discoveredPassNames].sort()) console.log(`  - ${name}`);
      }
      assertAllWidthsExamined(contributedCount, VIEWPORTS.length, { route });
    });

    for (const viewport of VIEWPORTS) {
      test(`${route} has no un-allowlisted contrast violations at ${viewport}px`, async ({ page }) => {
        if (role) {
          const loggedIn = await loginAsRole(page, role);
          test.skip(
            !loggedIn,
            spec.skipReason ?? `Needs a live API + seeded dev database with the ${role} fixture -- not provisioned unless the visual-regression job seeded it.`,
          );
        }

        const resolved = typeof spec.url === 'function' ? await spec.url() : (spec.url ?? route);
        test.skip(resolved === null, spec.noFixtureReason ?? 'The fixture this route needs could not be built (no live API, missing fixture login, or a refused step).');
        const target = resolved as string;
        await page.setViewportSize({ width: viewport, height: 900 });
        await page.goto(target);
        await settleForSnapshot(page);
        await page.waitForTimeout(500);
        if (spec.prepare) {
          await spec.prepare(page);
          await settleForSnapshot(page);
        }

        const result = await sweepContrast(page);
        console.log(formatSweepReport(`web ${route}${role ? ` ${role}` : ' (guest)'} @ ${viewport}px`, result));
        recordPassNames(result);
        writeSweepResultRecords(result, { route, viewport });

        if (result.text.measuredCount === 0) {
          throw new Error(
            `contrast sweep measured ZERO text elements on ${route} at ${viewport}px -- this is a false clean, not a pass. Investigate before trusting this run.`,
          );
        }

        const scoped = KNOWN_VIOLATIONS.filter((e) => e.route === route && e.viewport === viewport);
        assertRatchet(result, scoped, { route, viewport });
      });
    }
  });
}
