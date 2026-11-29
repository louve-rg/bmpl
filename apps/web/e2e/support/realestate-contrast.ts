import { expect, type Page } from '@playwright/test';
import { defineContrastRouteSpec } from './contrast-route-spec';
import type { FixtureRoleCode } from './auth';

/**
 * Real Estate contrast specs: Erin's shared defineContrastRouteSpec (same
 * sampler / ratchet / known-violations machinery as wallet.spec.ts) plus the
 * one thing a data-dependent route needs and a width count cannot give: a
 * CONTENT PRECONDITION. A contrast spec over an EMPTY page (an unseeded CI
 * database) passes everything and proves nothing -- assertAllWidthsExamined
 * checks widths, not content -- so each route here asserts its seeded
 * content is on screen before it is swept, and fails loudly when it is not.
 *
 * Mechanism: Erin's `prepare(page)` hook runs after the page is open and
 * before the sweep. `resolve` (optional) navigates to the real URL of a
 * dynamic route by reading an id out of a list page's own links (never a
 * hard-coded id: the fixtures are re-seeded), then `expectContent` asserts
 * the seeded rows, then a visible-text floor guards against a page that
 * rendered a title and an empty state only.
 *
 * Fixtures: packages/database/prisma/seed-uat-roles.ts (seedRealEstate).
 * A route that is legitimately empty must say so: use `emptyState` (asserts
 * the empty-state text explicitly) instead of `expectContent`.
 */

export const SEED = {
  houseTitle: 'UAT Walkthrough House (sale)',
  flatTitle: 'UAT Walkthrough Flat (rent)',
  agentName: 'UAT Walkthrough Agent',
  agencyName: 'UAT Walkthrough Realty',
} as const;

export interface RealEstateContrastRoute {
  /** Ratchet key (a pattern such as '/dashboard/property-owner/listings/[id]' for dynamic routes). */
  route: string;
  label: string;
  role?: FixtureRoleCode;
  /** Dynamic routes: navigate to the real URL after the generic goto. */
  resolve?: (page: Page) => Promise<string>;
  /** Assert the SEEDED content is rendered (rows, cards, names). Required unless `emptyState`. */
  expectContent?: (page: Page) => Promise<void>;
  /** For a legitimately empty route: the explicit empty-state text that must be shown. */
  emptyState?: string | RegExp;
  /** Native #974/#978 content precondition: selector that must match >= contentMin elements. */
  contentSelector?: string;
  /** Native empty-by-design declaration (route key must carry "(empty state)"); used instead of contentSelector. */
  emptyStateByDesign?: { text: string; unexpectedContent: string };
  contentMin?: number;
  /** Floor on visible text-bearing elements (a title + empty state is single-digit). */
  minTextElements?: number;
}

/** First href on `listPath` starting with `hrefPrefix` (not under `exclude`); waits for the client-rendered list. */
export async function firstLinkHref(page: Page, listPath: string, hrefPrefix: string, exclude: string[] = []): Promise<string> {
  await page.goto(listPath);
  await page
    .waitForFunction(
      ([prefix, ex]) =>
        Array.from(document.querySelectorAll('a[href]')).some((el) => {
          const h = el.getAttribute('href') ?? '';
          return h.startsWith(prefix) && h.length > prefix.length && !ex.some((e) => h.startsWith(e));
        }),
      [hrefPrefix, exclude] as [string, string[]],
      { timeout: 20_000 },
    )
    .catch(() => undefined);
  const hrefs = await page.$$eval('a[href]', (as) => as.map((a) => a.getAttribute('href') ?? ''));
  const found = hrefs.find((h) => h.startsWith(hrefPrefix) && h.length > hrefPrefix.length && !exclude.some((e) => h.startsWith(e)));
  if (!found) throw new Error(`No link starting with ${hrefPrefix} on ${listPath}: the Real Estate fixtures (seed-uat-roles.ts seedRealEstate) are not seeded in this database, or the page did not render them.`);
  return found;
}

/** Visible elements that directly own non-empty text -- a cheap, same-spirit floor for the sweep's measured count. */
async function visibleTextElementCount(page: Page): Promise<number> {
  return page.evaluate(() => {
    let n = 0;
    for (const el of Array.from(document.body.querySelectorAll('*'))) {
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) continue;
      const own = Array.from(el.childNodes).some((c) => c.nodeType === Node.TEXT_NODE && (c.textContent ?? '').trim().length > 0);
      if (own) n += 1;
    }
    return n;
  });
}

export function defineRealEstateContrastSpec(spec: RealEstateContrastRoute): void {
  if (!spec.expectContent && !spec.emptyState) {
    throw new Error(`${spec.route}: a Real Estate contrast spec must assert seeded content (expectContent) or name its empty state (emptyState).`);
  }
  const floor = spec.minTextElements ?? 25;
  defineContrastRouteSpec({
    route: spec.route,
    label: spec.label,
    role: spec.role,
    ...(spec.emptyStateByDesign
      ? { emptyStateByDesign: spec.emptyStateByDesign }
      : { content: { selector: spec.contentSelector ?? "body", min: spec.contentMin ?? 1 } }),
    prepare: async (page) => {
      if (spec.resolve) {
        const url = await spec.resolve(page);
        await page.goto(url);
      }
      if (spec.expectContent) {
        await spec.expectContent(page);
      } else if (spec.emptyState) {
        await expect(page.getByText(spec.emptyState).first(), `${spec.route}: expected the explicit empty state`).toBeVisible({ timeout: 20_000 });
      }
      // The tell of an empty page is low N PLUS empty-state copy, not N alone: fail on the literal copy too.
      if (spec.expectContent) {
        await expect(
          page.getByText(/No properties (match|found)|temporarily unavailable|not found/i),
          `${spec.route}: an empty-state / error message is on screen where seeded content was expected`,
        ).toHaveCount(0);
      }
      const n = await visibleTextElementCount(page);
      expect(n, `${spec.route}: only ${n} visible text elements -- looks like an empty page, not the seeded content`).toBeGreaterThanOrEqual(floor);
    },
  });
}

/** Visible-text assertion with a generous wait (client-rendered dashboards fetch after paint). */
export async function seeText(page: Page, text: string | RegExp): Promise<void> {
  await expect(page.getByText(text).first(), `expected seeded content ${String(text)} to be visible`).toBeVisible({ timeout: 25_000 });
}

/** Href of the first link on `listPath` whose visible text contains `text` (waits for client-rendered lists). */
export async function linkByText(page: Page, listPath: string, hrefPrefix: string, text: string): Promise<string> {
  await page.goto(listPath);
  const link = page.locator(`a[href^="${hrefPrefix}"]`, { hasText: text }).first();
  await expect(link, `${listPath}: expected a link to "${text}" (is the Real Estate fixture seeded?)`).toBeVisible({ timeout: 25_000 });
  const href = await link.getAttribute('href');
  if (!href) throw new Error(`${listPath}: link to "${text}" has no href`);
  return href;
}

/** A form field (by its label) carries a seeded value. */
export async function seeValue(page: Page, label: string | RegExp, value: string): Promise<void> {
  await expect(page.getByLabel(label).first(), `expected field ${String(label)} to hold the seeded "${value}"`).toHaveValue(value, { timeout: 25_000 });
}
