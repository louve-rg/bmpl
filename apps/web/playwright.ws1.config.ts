import { defineConfig } from '@playwright/test';

/**
 * Standalone runner for ws1-checkout-integrity-journey.local-only.spec.ts
 * ONLY. The shared `playwright.local-only.config.ts` matches every
 * `*.local-only.spec.ts` file and starts its own dev server on the one fixed
 * port (3177, e2e/support/server.ts) every worktree's local-only runs share
 * by convention -- not usable here when another agent's worktree already
 * holds that port, and not desirable anyway (running every other agent's
 * local-only spec against this one journey's disposable fixtures is pure
 * scope creep). This file starts nothing itself: WS1-CHECKOUT-INTEGRITY's
 * own setup starts the API/web stack directly (see the handoff for this
 * card), and this config just points at it.
 *
 * Not named `*.config.ts` matched by anything else's testMatch, and never
 * referenced by CI (the spec file itself stays `.local-only.spec.ts`, so the
 * default `playwright.config.ts`'s `testIgnore` still excludes it there).
 *
 * USE THE SHARED CONFIG INSTEAD if: this spec gets folded into the general
 * local-only regression suite rather than staying its own disposable-fixture
 * journey, or any *new* spec needs the same fixed-port dev server -- don't
 * clone this file per port collision. This one exists specifically because
 * WS1's fixtures must never share the common suite's state, not merely
 * because port 3177 was busy during one run.
 */
export default defineConfig({
  testDir: './e2e',
  testMatch: ['ws1-checkout-integrity-journey.local-only.spec.ts'],
  timeout: 30_000,
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: [['list']],
  use: {
    baseURL: process.env.BASE_URL ?? 'http://localhost:3002',
    trace: 'retain-on-failure',
  },
  projects: [{ name: 'chromium', use: { browserName: 'chromium' } }],
});
