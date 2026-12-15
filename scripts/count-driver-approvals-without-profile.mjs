#!/usr/bin/env node
/**
 * count-driver-approvals-without-profile (MDF-301, part 2) — READ ONLY.
 *
 * THE PROBLEM: before this card, DELIVERY_DRIVER role approval
 * (admin.service.ts's `approve()`) and driver-profile creation
 * (driver.service.ts's `upsertProfile()`, open to "any customer (applying)")
 * were two unrelated flows with no ordering requirement between them. An
 * account could become a fully APPROVED driver with no DriverProfile row,
 * and every driver page then refuses it (DriverService.ownProfileOrThrow:
 * "Start your driver application first."). `approve()` now refuses to
 * commit without a profile row already existing, so this cannot happen
 * again going forward — but it says nothing about accounts already in that
 * state from before the fix.
 *
 * WHAT THIS DOES: counts, and lists, UserRole rows where
 * roleCode = 'DELIVERY_DRIVER', status = 'APPROVED', and the user has no
 * DriverProfile row. Nothing is written. There is no --apply mode — per the
 * card, remediating any existing row is a production data change and stays
 * an owner decision; this script exists only to answer "how many."
 *
 * Connects to DATABASE_URL from the repo root .env unless DATABASE_URL is
 * already set in the environment (same pattern as
 * scripts/reset-isTest-driver-pool.mjs). Run it against whichever database
 * you need the count for — this repo/worktree has no production credential
 * and is not pointed at one by default, so a local run only ever counts
 * local/dev-seeded rows. A production count requires running this against
 * production's DATABASE_URL, which is not something this agent has or
 * seeks (root CLAUDE.md section 5).
 */
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));

function loadDatabaseUrl() {
  if (process.env.DATABASE_URL) return process.env.DATABASE_URL;
  const envPath = join(repoRoot, '.env');
  const text = readFileSync(envPath, 'utf8');
  const m = text.match(/^DATABASE_URL\s*=\s*"?([^"\r\n]+)"?/m);
  if (!m) throw new Error(`DATABASE_URL not found in ${envPath} and not set in environment.`);
  return m[1];
}

async function main() {
  const url = loadDatabaseUrl();
  const requireDb = createRequire(join(repoRoot, 'packages', 'database', 'package.json'));
  const { PrismaClient } = requireDb('@prisma/client');
  const prisma = new PrismaClient({ datasources: { db: { url } } });

  try {
    const { hostname } = new URL(url);
    console.log(`Read-only census against ${hostname} (never writes; no --apply mode exists).\n`);

    const rows = await prisma.userRole.findMany({
      where: {
        roleCode: 'DELIVERY_DRIVER',
        status: 'APPROVED',
        user: { driverProfile: null },
      },
      select: {
        userId: true,
        approvedAt: true,
        user: { select: { email: true, createdAt: true } },
      },
      orderBy: { approvedAt: 'asc' },
    });

    console.log(`APPROVED DELIVERY_DRIVER accounts with no DriverProfile row: ${rows.length}`);
    if (rows.length > 0) {
      console.log('\n  userId                    approvedAt                 accountCreatedAt           email');
      for (const r of rows) {
        console.log(
          `  ${r.userId.padEnd(26)}  ${(r.approvedAt?.toISOString() ?? '(none)').padEnd(26)}  ${r.user.createdAt.toISOString().padEnd(26)}  ${r.user.email}`,
        );
      }
    }

    // Sanity cross-check via a second, independently-phrased query (NOT-exists
    // instead of relation-is-null) — if these two disagree, don't trust either.
    const total = await prisma.userRole.count({ where: { roleCode: 'DELIVERY_DRIVER', status: 'APPROVED' } });
    const withProfile = await prisma.userRole.count({
      where: { roleCode: 'DELIVERY_DRIVER', status: 'APPROVED', user: { driverProfile: { isNot: null } } },
    });
    console.log(`\nCross-check: ${total} APPROVED DELIVERY_DRIVER total, ${withProfile} have a profile, ${total - withProfile} do not.`);
    if (total - withProfile !== rows.length) {
      process.exitCode = 1;
      console.error(
        `MISMATCH: relation-is-null query found ${rows.length} but total-minus-withProfile is ${total - withProfile}. Do not trust this count — investigate before reporting it.`,
      );
    }
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
