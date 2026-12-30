import { expect, type Page } from '@playwright/test';

/**
 * MDF-1784: the instrument this directory did not have — an assertion that
 * state SURVIVES a real page reload.
 *
 * WHY THIS IS NOT ALREADY HERE, established by reading the call sites rather
 * than by failing to find a grep hit. Six e2e specs already call
 * `page.reload()`, and every one of them uses it as a REFRESH: reload, then
 * look for state the server has only just started returning
 * (`mdf705-terminal-workspace-journey.local-only.spec.ts:364` is the clearest
 * — reload, then wait for the row to appear in the counter queue). That is
 * the opposite question. A refresh-style reload reads fresh server state by
 * definition, so it cannot detect the failure it would need to detect here.
 *
 * THE BUG CLASS THIS EXISTS FOR: state that lives only in client memory and
 * quietly goes stale, or vanishes, across a navigation — a page that looked
 * correct right up until somebody pressed F5. Three open fixes on this floor
 * are all instances of it (#1336 a recipient's code entry on the tracking
 * page, #1342 an admin recovery confirmation that unmounts, #1358 a terminal
 * counter queue that counted client-side instead of re-reading), and ALL
 * THREE are proven only in jsdom with a stubbed fetch. #1358's own test reads
 * `stubFetch({ queueRows: [RELEASE_ROW], queueRowsAfter: [] })` — the stub
 * returns the after-state because the test told it to, which is exactly what
 * a real reload is not obliged to do.
 *
 * SCOPE: this helper asserts survival. It deliberately does not navigate, log
 * in, seed, or know anything about any particular page — the caller brings a
 * page that is already where it needs to be, an optional action, and a way to
 * read the state as the USER sees it. Read from the DOM, not from the API:
 * reading the API back would prove the server kept the record, which was never
 * the question.
 *
 * Duplicated per app rather than shared: `apps/web/e2e/support` and
 * `apps/admin/e2e/support` already duplicate their whole support directory
 * (auth.ts, geometry.ts, server.ts, global-setup.ts, contrast.ts, visual.ts)
 * and there is no shared e2e package. A new package to save thirty lines
 * would be the second-way-to-do-something defect root CLAUDE.md §12 names.
 */

/** Set on `window` before the reload; its ABSENCE afterwards is how we know a real navigation happened. */
const PROBE = '__mdf1784ReloadProbe';

/**
 * The one failure `assertDoesNotSurviveReload` is allowed to accept as its
 * control passing. Any OTHER failure — nothing on screen to begin with, or a
 * reload that never happened — means the control proved nothing, and must not
 * be read as the instrument working.
 */
const GONE_AFTER_RELOAD = 'MDF-1784: state did not survive the reload.';

/**
 * Proves the page really navigated, rather than the reload being a no-op that
 * would let every assertion below it pass for free.
 *
 * This is the part a weaker helper would omit. Without it, a `reload()` that
 * silently did nothing — a navigation swallowed by an open dialog's
 * beforeunload, a hash-only change, a framework intercepting it — leaves the
 * original DOM in place, and "the state is still on screen" becomes true
 * because nothing ever left. The helper would then report survival on every
 * surface it was ever pointed at, including a broken one.
 */
async function reloadForReal(page: Page, label: string): Promise<void> {
  await page.evaluate((key) => {
    (window as unknown as Record<string, unknown>)[key] = true;
  }, PROBE);

  const stamped = await page.evaluate((key) => (window as unknown as Record<string, unknown>)[key] === true, PROBE);
  expect(stamped, `[${label}] could not stamp the reload probe, so this run could not have proved anything`).toBe(true);

  await page.reload({ waitUntil: 'domcontentloaded' });

  const survivedProbe = await page.evaluate((key) => (window as unknown as Record<string, unknown>)[key] === true, PROBE);
  expect(
    survivedProbe,
    `[${label}] the reload did not actually happen — the window object stamped before it is still there, so nothing below this line would have meant anything`,
  ).toBe(false);
}

export interface ReloadSurvivalCheck<T> {
  /** Optional: the action that creates the state. Runs once, before the reload. */
  act?: (page: Page) => Promise<void>;
  /** How the state reads on screen. Called before the reload and again after. Read the DOM, not the API. */
  read: (page: Page) => Promise<T>;
}

/**
 * Load, act, reload, read again, assert the state survived.
 *
 * Returns both readings so a caller can assert something further about them.
 * Throws — with both values in the message — when the state does not survive,
 * and separately when the reload itself did not happen.
 */
export async function assertSurvivesReload<T>(page: Page, label: string, check: ReloadSurvivalCheck<T>): Promise<{ before: T; after: T }> {
  if (check.act) await check.act(page);

  const before = await check.read(page);
  expect(
    before,
    `[${label}] there was nothing on screen to survive a reload — the action did not produce the state, so this is a fixture problem, not a reload finding`,
  ).toBeTruthy();

  await reloadForReal(page, label);

  const after = await check.read(page);
  // Compared through a stable serialization rather than `toEqual`, so the
  // helper stays generic over whatever shape a caller's `read` returns — and
  // so the failure message can carry BOTH readings, which is the part someone
  // debugging a red actually needs.
  const unchanged = JSON.stringify(after) === JSON.stringify(before);
  expect(
    unchanged,
    `${GONE_AFTER_RELOAD} [${label}] It was on screen before and is not after. Read before: ${JSON.stringify(before)}. Read after: ${JSON.stringify(after)}.`,
  ).toBe(true);

  return { before, after };
}

/**
 * The negative half of the pair, and the only reason the positive half can be
 * believed: asserts that a piece of state does NOT survive a reload.
 *
 * Used to prove the instrument can fail. `assertSurvivesReload` passing on a
 * real surface means nothing unless the same helper, pointed at something
 * that genuinely cannot survive a navigation, reports that. This is the
 * positive-control shape root CLAUDE.md §12 names (Kevin, #1031: an error code
 * alone proves nothing; the identical case plus the field under test
 * succeeding is what identifies the cause).
 */
export async function assertDoesNotSurviveReload<T>(page: Page, label: string, check: ReloadSurvivalCheck<T>): Promise<void> {
  let message: string | null = null;
  try {
    await assertSurvivesReload(page, label, check);
  } catch (e) {
    message = e instanceof Error ? e.message : String(e);
  }

  expect(
    message,
    `[${label}] the control did not fail. State that cannot outlive a navigation was reported as surviving one, which means this helper cannot detect the defect it exists for — treat every pass it has ever given as unproven until this is fixed.`,
  ).not.toBeNull();

  // It is not enough that it threw. A control that "passes" because the state
  // was never on screen, or because the reload silently did not happen, has
  // demonstrated a broken fixture rather than a working instrument — and would
  // read as green either way. Only the one failure this helper exists to
  // produce counts.
  expect(
    message,
    `[${label}] the control failed for the WRONG reason, so it proves nothing about whether this helper can detect a real reload defect. Actual failure: ${message}`,
  ).toContain(GONE_AFTER_RELOAD);
}
