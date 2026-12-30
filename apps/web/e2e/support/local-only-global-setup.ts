import { chromium } from '@playwright/test';
import baseGlobalSetup from './global-setup';
import { ensurePortFree, stopDevServer } from './server';
import { ADMIN_PORT, startAdminDevServer, waitForAdminReadiness } from './admin-server';
import { writeSharedAuthState, cleanupSharedAuthState } from './local-only-shared-auth';

/**
 * TERM-STAFF-INFRA: the local-only runner's own global setup. Wraps the
 * shared dev-server-lifecycle setup (./global-setup.ts -- also used by the
 * main CI config, left untouched, same server/port/readiness contract) with
 * TWO extra steps specific to this runner:
 *
 *  1. MDF-1894: start the ADMIN app as well, on its own port (3178), because
 *     two of this directory's own specs drive the real admin console as a
 *     second origin and nothing started it -- see ./admin-server.ts. Skipped
 *     when ADMIN_BASE_URL is set, since that means the operator has pointed
 *     those specs at an admin app this harness does not own (a staging URL, or
 *     one they are already running); starting a second one would then fight
 *     for the port and prove nothing.
 *  2. Once the dev servers are actually ready, build the shared
 *     SUPER_ADMIN/UAT_CUSTOMER auth state (see local-only-shared-auth.ts)
 *     before any spec file's own beforeAll runs, so dense spec files stop each
 *     logging those two in fresh and colliding with /auth/login's own rate
 *     limit the moment more than one or two of them share an invocation.
 *
 * EVERY STEP AFTER THE FIRST SERVER STARTS IS INSIDE try/catch, and that is
 * load-bearing rather than defensive habit (MDF-1726, hit for real on
 * 2026-12-30): `baseGlobalSetup` starts the web dev server and RETURNS its
 * teardown. If anything later threw -- one flaky SUPER_ADMIN login was enough
 * -- that teardown was never called and never returned either, so the dev
 * server was orphaned on 3177 and the next three runs refused to start at all
 * ("Port 3177 already has a listener"). A failure in setup has to leave the
 * floor as it found it, or the first failure costs every run after it. With a
 * SECOND server now in the picture there are two things to orphan, so this
 * stopped being optional.
 */
export default async function localOnlyGlobalSetup() {
  const baseTeardown = await baseGlobalSetup();

  const ownAdminApp = !process.env.ADMIN_BASE_URL;
  let adminServer: ReturnType<typeof startAdminDevServer> | null = null;
  const stopAdmin = () => {
    if (adminServer) stopDevServer(adminServer, ADMIN_PORT);
    adminServer = null;
  };

  try {
    if (ownAdminApp) {
      ensurePortFree(ADMIN_PORT);
      adminServer = startAdminDevServer();
      let adminStderr = '';
      adminServer.stderr?.on('data', (chunk) => {
        adminStderr += String(chunk);
      });
      try {
        await waitForAdminReadiness();
      } catch (e) {
        throw new Error(`${(e as Error).message}\n--- admin dev server stderr ---\n${adminStderr}`);
      }
    }

    const browser = await chromium.launch();
    try {
      await writeSharedAuthState(browser);
    } finally {
      await browser.close();
    }
  } catch (e) {
    cleanupSharedAuthState();
    stopAdmin();
    await baseTeardown?.();
    throw e;
  }

  return async () => {
    cleanupSharedAuthState();
    stopAdmin();
    await baseTeardown?.();
  };
}
