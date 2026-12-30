import { spawn, type ChildProcess } from 'node:child_process';
import path from 'node:path';

/**
 * The ADMIN app's dev-server lifecycle, for the local-only runner only
 * (MDF-1894).
 *
 * Two of apps/web's own `*.local-only.spec.ts` files drive the real admin
 * console as a SECOND Next.js origin — mdf587-shipping-journey (step 18,
 * admin visibility of a delivered shipment) and
 * mdf705-terminal-workspace-journey (the handoff desk, where a human reads a
 * code off a screen rather than out of an API response). Both already resolve
 * it as `ADMIN_BASE_URL ?? http://localhost:3178`, and 3178 is exactly the
 * port apps/admin's own e2e harness uses (apps/admin/e2e/support/server.ts).
 * Nothing started it. So the documented command could never run those specs,
 * and the only way anyone ever ran them was a throwaway config — which is how
 * 118 local-only tests rotted without anyone noticing.
 *
 * WHY THIS LIVES HERE AND NOT IN A SHARED PACKAGE: apps/web and apps/admin
 * already duplicate their whole `e2e/support` directory with identical
 * filenames and there is no shared e2e package. Inventing one for this would
 * be the second-way defect (root CLAUDE.md §12). What is NOT duplicated is the
 * part that was hard-won: `ensurePortFree` and `stopDevServer` are imported
 * from ./server and re-used at this port, because their OS-level PID lookup is
 * the thing three separate incidents taught (BMPL-213/217, #469) and a second
 * copy of it would be a second thing to get wrong.
 *
 * READINESS is the admin app's own two-part check, mirroring
 * apps/admin/e2e/support/server.ts rather than apps/web's: the admin app has
 * no `/e2e-test-fixtures` route at all, so web's fixture-marker probe would
 * never pass against it. It confirms the real `/login` screen rendered (its
 * own `login-email` field) AND that a static chunk that page references
 * actually returns JavaScript — the shell-200/chunk-404 shape that started
 * this whole convention.
 */
export const ADMIN_PORT = 3178;
export const ADMIN_BASE_URL = `http://localhost:${ADMIN_PORT}`;

/** The admin app's own login field id, as apps/admin's harness looks for it. */
const ADMIN_READY_MARKER = 'login-email';

const ADMIN_ROOT = path.resolve(__dirname, '..', '..', '..', 'admin');

export function startAdminDevServer(port: number = ADMIN_PORT): ChildProcess {
  return spawn('pnpm', ['exec', 'next', 'dev', '-p', String(port)], {
    cwd: ADMIN_ROOT,
    shell: true,
    stdio: 'pipe',
    env: { ...process.env, NODE_ENV: 'development' },
  });
}

async function fetchOk(url: string): Promise<Response | null> {
  try {
    const res = await fetch(url);
    return res.ok ? res : null;
  } catch {
    return null;
  }
}

export async function waitForAdminReadiness(timeoutMs = 120_000, baseUrl: string = ADMIN_BASE_URL): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastReason = 'no response yet';
  while (Date.now() < deadline) {
    const pageRes = await fetchOk(`${baseUrl}/login`);
    if (pageRes) {
      const html = await pageRes.text();
      if (!html.includes(ADMIN_READY_MARKER)) {
        lastReason = 'root document responded but the admin login form is missing';
      } else {
        const chunkMatch = html.match(/\/_next\/static\/[^"'\\]+\.js/);
        if (!chunkMatch) {
          lastReason = 'admin login form present but no static JS chunk reference found in the HTML';
        } else {
          const chunkRes = await fetchOk(`${baseUrl}${chunkMatch[0]}`);
          const contentType = chunkRes?.headers.get('content-type') ?? '';
          if (chunkRes && contentType.includes('javascript')) {
            return; // Real page, real asset. Genuinely ready.
          }
          lastReason = `admin login form present but its own static chunk did not load as JavaScript (${chunkMatch[0]})`;
        }
      }
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`Admin dev server never reached real readiness within ${timeoutMs}ms: ${lastReason}`);
}
