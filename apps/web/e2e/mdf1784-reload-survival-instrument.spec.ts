import { test, expect } from '@playwright/test';
import { FIXTURE_PATH } from './support/server';
import { assertSurvivesReload, assertDoesNotSurviveReload } from './support/reload-survival';

/**
 * [MDF-1784] The instrument's own proof: that `assertSurvivesReload` CAN FAIL.
 *
 * WHY THIS IS A SEPARATE FILE FROM THE SURFACE IT GUARDS, and not
 * `.local-only`. The companion spec
 * (`mdf1784-reload-survival-cart.local-only.spec.ts`) asserts that real,
 * server-persisted state survives a reload, and it needs a running API, a
 * login and seeded fixture data. This one needs a loaded document and a
 * reload — nothing else. Keeping it out of the local-only runner means the
 * proof that the helper can detect a failure runs in CI, on every pull
 * request, under `Browser tests (BMPL-217, required as of MDF-906)` — rather
 * than resting on one local run somebody once reported.
 *
 * THE POINT, in one sentence: `assertSurvivesReload` passing on a real surface
 * means nothing unless the same helper, pointed at state that genuinely cannot
 * outlive a navigation, says so. This is the positive-control shape root
 * CLAUDE.md §12 names (Kevin, #1031: an error code alone proves nothing; the
 * paired case is what identifies the cause). A test nobody has watched fail is
 * a claim, not a check — and that applies to the thing doing the checking at
 * least as much as to anything it checks.
 *
 * It runs on `/e2e-test-fixtures/dialogs`, the static page this directory
 * already keeps for instrument work (`dialog-focus-trap.spec.ts` uses it for
 * the same reason): no API, no login, no seed, nothing that could make a red
 * here ambiguous between "the helper is broken" and "the environment is".
 */

const UNSURVIVABLE_ID = 'mdf1784-control-node';

test('the reload-survival helper reports a failure when state genuinely cannot outlive a navigation', async ({ page }) => {
  await page.goto(FIXTURE_PATH);

  await assertDoesNotSurviveReload(page, 'control: a DOM node nothing persists', {
    act: async (p) => {
      // Appended in the browser, stored nowhere: no server record, no storage,
      // no URL state. No implementation of anything could bring this back
      // across a navigation, which is what makes it a usable control.
      await p.evaluate((id) => {
        const el = document.createElement('div');
        el.id = id;
        el.textContent = 'written in the browser, stored nowhere';
        document.body.append(el);
      }, UNSURVIVABLE_ID);
      await expect(p.locator(`#${UNSURVIVABLE_ID}`), 'the control node was never added, so the control proves nothing').toHaveCount(1);
    },
    read: async (p) => (await p.locator(`#${UNSURVIVABLE_ID}`).count()) > 0,
  });
});

test('the helper refuses a reload that did not actually happen, rather than passing for free', async ({ page }) => {
  /**
   * The second thing a weaker helper would get wrong. If `page.reload()` were
   * ever a no-op — a navigation swallowed by a dialog's beforeunload, a
   * hash-only change, a framework intercepting it — the original DOM would
   * still be there, "the state is still on screen" would be true because
   * nothing ever left, and the helper would report survival on every surface
   * it was ever pointed at, including a broken one.
   *
   * `reloadForReal` guards that by stamping `window` before the reload and
   * requiring the stamp to be GONE after. This test proves the guard is load
   * bearing: with the reload replaced by a no-op, the helper must refuse —
   * and it must refuse with the reload complaint, not the state complaint,
   * because those two reds mean entirely different things to whoever reads
   * them.
   */
  await page.goto(FIXTURE_PATH);

  const realReload = page.reload.bind(page);
  let message: string | null = null;
  try {
    // Deliberately neutered for this one assertion, then restored below.
    page.reload = (async () => null) as typeof page.reload;
    // Called directly rather than through assertDoesNotSurviveReload, so the
    // error read below is the helper's own reload complaint and not a wrapper's
    // report of it.
    await assertSurvivesReload(page, 'control: reload neutered', {
      act: async (p) => {
        await p.evaluate((id) => {
          const el = document.createElement('div');
          el.id = id;
          document.body.append(el);
        }, UNSURVIVABLE_ID);
      },
      read: async (p) => (await p.locator(`#${UNSURVIVABLE_ID}`).count()) > 0,
    });
  } catch (e) {
    message = e instanceof Error ? e.message : String(e);
  } finally {
    page.reload = realReload;
  }

  expect(message, 'with reload neutered, the helper reported a result instead of refusing — the probe is not load bearing').not.toBeNull();
  expect(message, 'the helper refused, but not for the reload reason, so the probe is not what stopped it').toContain('the reload did not actually happen');
});
