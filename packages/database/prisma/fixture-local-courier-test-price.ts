/**
 * FIXTURE-NO-PRICED-LOCAL-ROUTE — test fixture only, never a real price.
 *
 * WHY THIS EXISTS: a same-town DOOR_TO_DOOR journey never needs a priced
 * `CourierLane` row — `isLocalDoorToDoor()` (packages/shared/src/route-planner.ts)
 * routes it straight to a DIRECT leg with no terminal and no lane lookup at
 * all. What actually prices that DIRECT leg is a single platform-wide
 * setting, `PlatformSetting.localCourierFeeTestMinor` for an isTest booking
 * (`localCourierFeeMinor` for a real one) — see
 * `apps/api/src/shipping/shipment.service.ts`'s `courierFees()`. Left at its
 * schema default of 0n, that setting means "not priced yet", and
 * `ShipmentService.create()` refuses the booking outright ("This journey has
 * not been priced yet, so it cannot be booked.") rather than quoting it free.
 * This is a DATA gap, not a code gap — Stanley correctly declined to invent a
 * rate himself to unblock it. This fixture sets the TEST-ONLY column so the
 * DIRECT-leg acceptance path becomes bookable, without ever touching the
 * REAL-customer rate column, which stays "not priced" regardless of whether
 * this fixture has run.
 *
 * SAFETY, by construction, not just by convention:
 *   - Only `localCourierFeeTestMinor` (and `localCourierMinutes`, a duration,
 *     not a rate) are ever written. `localCourierFeeMinor`, the real rate, is
 *     never referenced anywhere in this file — there is no code path here
 *     that could touch it even by a typo.
 *   - `courierFees()` only reads `localCourierFeeTestMinor` when the booking
 *     account's own `user.isTest` is true (never request-supplied) — a real
 *     customer's quote is unaffected by this fixture under any booking.
 *   - The value itself is deliberately implausible as a real price (see
 *     TEST_LOCAL_COURIER_FEE_MINOR below) — obviously synthetic on its face,
 *     not just by the column it lives in.
 *   - The guard below refuses to run anywhere but a database named twice,
 *     independently, by the person running it — it cannot fire by accident,
 *     and it refuses `bmpl_stanley` by name even if someone tries anyway.
 *
 * Idempotent — safe to run repeatedly; updates the one existing
 * `PlatformSetting` row if present, creates it (database default) otherwise.
 * Never wired into `pnpm db:seed`/`seed:uat`/any package.json script — this
 * is a fixture for an acceptance run, not part of the product's seed data,
 * and must never become one.
 *
 * Run (from packages/database), DATABASE_URL already pointed at YOUR scratch
 * database, confirming that exact name a second time:
 *
 *   FIXTURE_CONFIRM_DB=<your_scratch_db_name> dotenv -e ../../.env -- tsx prisma/fixture-local-courier-test-price.ts
 */
import 'dotenv/config';
import { prisma } from '../src/index';

/** BZD $1,234.00 — a same-town courier run never costs this in reality; the
 *  repeating 1-2-3-4 digit pattern is a widely recognised placeholder, so the
 *  number reads as synthetic even stripped of every comment around it. */
const TEST_LOCAL_COURIER_FEE_MINOR = 123_400n;
/** A plausible duration. Not a price, so it carries none of the synthetic-
 *  value requirement above; left realistic on purpose. */
const TEST_LOCAL_COURIER_MINUTES = 20;

/**
 * Refuses to run against anything but a database whose name the operator
 * has typed twice, independently — once in DATABASE_URL, once in
 * FIXTURE_CONFIRM_DB. A single mistyped/forgotten env var fails closed.
 * `bmpl_stanley` is refused by literal name regardless, since it holds
 * unrelated evidence and must never be migrated, seeded, or reused.
 */
function assertScratchDatabase(): void {
  const fail = (why: string): never => {
    console.error(`✗ REFUSING TO RUN: ${why}`);
    process.exit(1);
  };
  if (process.env.NODE_ENV === 'production') fail('NODE_ENV is production.');
  const raw = process.env.DATABASE_URL;
  if (!raw) fail('DATABASE_URL is not set.');
  let url: URL;
  try {
    url = new URL(raw as string);
  } catch {
    return fail('DATABASE_URL is not a parseable URL.');
  }
  if (!['localhost', '127.0.0.1'].includes(url.hostname)) {
    fail(`database host "${url.hostname}" is not localhost.`);
  }
  const dbName = url.pathname.replace(/^\//, '');
  if (dbName === 'bmpl_stanley') {
    fail('DATABASE_URL points at bmpl_stanley — that database is evidence (stranded wallet holds), never a fixture target.');
  }
  const confirm = process.env.FIXTURE_CONFIRM_DB;
  if (confirm !== dbName) {
    fail(
      `FIXTURE_CONFIRM_DB is "${confirm ?? '(not set)'}" but DATABASE_URL names "${dbName}". ` +
        `Set FIXTURE_CONFIRM_DB="${dbName}" to confirm this is really the database you mean to run this against.`,
    );
  }
}

async function main() {
  assertScratchDatabase();

  const existing = await prisma.platformSetting.findFirst({ orderBy: { createdAt: 'asc' } });
  const row = existing
    ? await prisma.platformSetting.update({
        where: { id: existing.id },
        data: {
          localCourierFeeTestMinor: TEST_LOCAL_COURIER_FEE_MINOR,
          localCourierMinutes: TEST_LOCAL_COURIER_MINUTES,
        },
      })
    : await prisma.platformSetting.create({
        data: {
          localCourierFeeTestMinor: TEST_LOCAL_COURIER_FEE_MINOR,
          localCourierMinutes: TEST_LOCAL_COURIER_MINUTES,
        },
      });

  console.info(`✓ TEST FIXTURE applied against ${process.env.DATABASE_URL}`);
  console.info(`  localCourierFeeTestMinor = ${row.localCourierFeeTestMinor} (BZD $1,234.00 — isTest bookings only)`);
  console.info(`  localCourierMinutes      = ${row.localCourierMinutes}`);
  console.info(`  localCourierFeeMinor (REAL customer rate) left untouched at ${row.localCourierFeeMinor} — still "not priced" for any real customer, by design, regardless of this fixture.`);
  console.info('  A DOOR_TO_DOOR booking by an isTest=true account between two doors in the same town can now be booked (DIRECT leg).');
}

main()
  .catch((err) => {
    console.error('Fixture failed:', err instanceof Error ? err.message : err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
