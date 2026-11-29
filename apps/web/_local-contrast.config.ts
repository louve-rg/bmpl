import { defineConfig } from '@playwright/test';

// LOCAL, UNTRACKED, DELETED AFTER USE: same as playwright.contrast.config.ts but on port 3185,
// because 3179 is held by a dev server this worktree does not own.
const PORT = 3185;
export default defineConfig({
  testDir: './e2e/contrast',
  timeout: 60_000,
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: [['list']],
  use: { baseURL: `http://localhost:${PORT}`, trace: 'off' },
  projects: [{ name: 'chromium', use: { browserName: 'chromium' } }],
  globalSetup: require.resolve('./_local-global-setup.ts'),
});
