import type { Server } from 'node:http';
import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import { expect } from 'vitest';
import cookieParser from 'cookie-parser';
import {
  MAX_DOCUMENT_BYTES,
  MAX_PRODUCT_IMAGE_BYTES,
  ROLE_CODES,
  ROLE_DEFINITIONS,
  PERMISSION_BUNDLES,
  WALLET_ACCOUNT_TYPES,
} from '@bmpl/shared';
import { hashPassword } from '@bmpl/authentication';
import type { PrismaClient } from '@bmpl/database';

export interface TestContext {
  app: INestApplication;
  prisma: PrismaClient;
  /**
   * The HTTP server supertest drives. Typed as the real `Server` rather than
   * `unknown`: every spec passes this straight to `request()`, so `unknown` made
   * each of those call sites a type error the moment the specs were brought under
   * typechecking at all — which is why they never were.
   */
  server: Server;
}

export async function bootApp(): Promise<TestContext> {
  const { AppModule } = await import('../src/app.module');
  const { prisma } = await import('@bmpl/database');
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
  const app = moduleRef.createNestApplication();
  app.use(cookieParser(process.env.COOKIE_SECRET));
  // Mirror main.ts: scoped raw-body parser for binary uploads (browser → API → storage).
  const { rawUploadBody } = await import('../src/common/raw-upload-body.middleware');
  app.use(rawUploadBody(Math.max(MAX_PRODUCT_IMAGE_BYTES, MAX_DOCUMENT_BYTES) + 1024 * 1024));
  app.setGlobalPrefix('api');
  // Mirror main.ts so the CORS allow-list is genuinely exercised by tests.
  const origins = (process.env.CORS_ORIGINS ?? 'http://localhost:3000,http://localhost:3001')
    .split(',')
    .map((o) => o.trim());
  app.enableCors({ origin: origins, credentials: true });
  await app.init();
  return { app, prisma, server: app.getHttpServer() as Server };
}

/**
 * BMPL-386: assert that `read()` returns the same value immediately before
 * and after `action()` runs, by diffing a freshly-taken baseline rather than
 * asserting against an assumed literal. This suite hit the same bug four
 * times in one night, always the same shape: a test asserted a field or a
 * row count against a value it ASSUMED (a payment sitting at `'CREATED'`, a
 * ledger with zero entries) when the fixture's own setup had ALREADY
 * legitimately touched the same thing first -- `createForShipment`
 * internally transitions `CREATED` -> `PENDING` before returning; a test's
 * own funding call posts a real ledger entry on the wallet it then asserts
 * against. An assertion built on an assumed value measures the fixture, not
 * the action under test -- worse than a missing test, since a CORRECTLY
 * fixed system can then read as still broken (the assumed literal no longer
 * matches reality), or a guard that silently stops working can keep passing
 * forever (the assumed zero happens to still be literally true by luck).
 *
 * `action` may itself reject -- proving a write is refused is usually the
 * whole point of calling this -- so it runs inside a try/catch and, with no
 * `expectRejection` given, any rejection is swallowed; `read()` is what gets
 * compared, before and after.
 *
 * That swallow is itself a version of the exact bug this helper exists to
 * prevent, one level deeper: if `action` rejects for an UNRELATED reason --
 * a typo, a missing fixture, a closed connection -- the call never reaches
 * whatever it was meant to exercise, `read()` naturally shows no change
 * either way, and the test passes while proving nothing. The author would
 * believe they had demonstrated a guard works when their own setup never
 * reached it. Pass `expectRejection` (a substring or a pattern) when the
 * point IS that `action` must be refused, so a DIFFERENT failure still
 * fails the test for its real reason instead of passing by accident.
 */
export async function expectUnchangedBy<T>(
  read: () => Promise<T>,
  action: () => Promise<unknown>,
  expectRejection?: string | RegExp,
): Promise<void> {
  const before = await read();
  try {
    await action();
  } catch (e) {
    if (expectRejection !== undefined) {
      const message = e instanceof Error ? e.message : String(e);
      const matches = typeof expectRejection === 'string' ? message.includes(expectRejection) : expectRejection.test(message);
      if (!matches) throw e; // a DIFFERENT failure -- let it fail the test for its real reason.
    }
  }
  expect(await read()).toEqual(before);
}

/**
 * MDF-499 FOLLOW-UP: a reusable harness for the owner's §10 "duplicate,
 * concurrent and retried actions" requirement, built because `Promise.all`
 * of N HTTP requests was already shown, twice independently in this suite, to
 * be WEAK evidence of a real race — each call does open its own TCP
 * connection (supertest does not reuse one across separate `request(...)`
 * calls), but whether the underlying database work for two of them was ever
 * genuinely in flight AT THE SAME INSTANT was never measured, only assumed
 * from the HTTP calls being unawaited relative to each other.
 *
 * This measures it directly: while the N request-thunks run, a side
 * connection polls `pg_stat_activity` in a tight loop (bounded only by its
 * own round-trip time — no sleep between samples, to maximise the sampling
 * rate) for how many OTHER backends on this same database are `state =
 * 'active'` (mid-query) at that instant. `pid <> pg_backend_pid()` excludes
 * the poll's own backend; no column that requires same-role/superuser
 * visibility is read, only `state`, so this works regardless of which DB
 * role the pool connects as.
 *
 * `observed: true` is real, DB-level proof that two requests' queries
 * overlapped — not inferred from timing or from the response shape.
 * `observed: false` means only that THIS run's sampling never caught an
 * overlap; it is not proof no race is possible, since a short critical
 * section on a fast local Postgres can start and finish between two samples.
 * Report whichever one actually came back — do not round a `false` up to "a
 * race was impossible", and do not round a `true` down to "probably nothing".
 */
export interface ConcurrencyProbe<T> {
  responses: T[];
  observed: boolean;
  /**
   * How many thunks were fired. Reported next to `peakConcurrentActive`
   * on purpose: `requested` is what the test ASKED for and
   * `peakConcurrentActive` is what the database actually saw at once, and
   * the gap between them is the most useful number here. A run reporting
   * `requested: 20, peakConcurrentActive: 2` was a two-caller race
   * whatever the N in the test said. See MDF-1827 under
   * `raceWithRequiredOverlap` below.
   */
  requested: number;
  peakConcurrentActive: number;
  samples: number;
  elapsedMs: number;
}

/**
 * One line naming what a probe actually measured, for a throw message or
 * an `expect(..., message)` argument. It exists because a thin run and a
 * decisive one should not look alike in the output.
 */
export function probeSummary(probe: ConcurrencyProbe<unknown>): string {
  return [
    'requested=' + probe.requested,
    'peakConcurrentActive=' + probe.peakConcurrentActive,
    'observed=' + probe.observed,
    'samples=' + probe.samples,
    'elapsedMs=' + probe.elapsedMs,
  ].join(' ');
}

export async function raceOverSeparateConnections<T>(
  prisma: PrismaClient,
  fns: Array<() => Promise<T>>,
): Promise<ConcurrencyProbe<T>> {
  const start = Date.now();
  let peak = 0;
  let samples = 0;
  let polling = true;
  const poll = (async () => {
    while (polling) {
      samples += 1;
      try {
        const rows = await prisma.$queryRawUnsafe<Array<{ n: number | bigint }>>(
          `SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND state = 'active' AND pid <> pg_backend_pid()`,
        );
        const n = Number(rows[0]?.n ?? 0);
        if (n > peak) peak = n;
      } catch {
        // A transient probe failure (e.g. a pool connection momentarily
        // unavailable) must not fail the thing it only exists to observe.
      }
    }
  })();
  const responses = await Promise.all(fns.map((fn) => fn()));
  polling = false;
  await poll;
  return { responses, observed: peak >= 2, requested: fns.length, peakConcurrentActive: peak, samples, elapsedMs: Date.now() - start };
}

/**
 * `raceOverSeparateConnections`, but makes the DB-level overlap proof part
 * of the test itself rather than something each caller has to remember to
 * check: throws if `pg_stat_activity` never caught 2+ backends `active` at
 * once.
 *
 * WHAT THIS PROVES: a test built on this result can only pass by exercising
 * a genuine race — if the calls happened to serialize (not raced at all),
 * this throws instead of letting the test's own correctness assertions run
 * against calls that never actually contended for anything. That closes a
 * real failure mode: a concurrency-guard test that "assumes overlap" from
 * `Promise.all` alone can keep passing under CI load even after its guard
 * regresses, simply because the calls serialized by accident and never hit
 * the code path being guarded.
 *
 * WHAT THIS DOES NOT PROVE: a *pass* here is not proof the guard is correct
 * on every possible interleaving, only that this run's sampling caught two
 * backends genuinely active at the same instant — ordinary DB-level
 * overlap evidence, nothing stronger. And a throw here is an inconclusive
 * run, not a defect: it means this attempt's timing didn't produce a real
 * race, not that the code under test is broken. Treat a throw as "rerun, or
 * loosen the setup so the calls take long enough to overlap" — never as a
 * failing assertion about the guard itself.
 *
 * OVERLAP IS NOT LANDING IN THE CRITICAL WINDOW. This is the one that cost
 * real time (MDF-1827), and it is sharper than the paragraph above. This
 * helper proves two backends were active at the same instant. It can never
 * prove either of them entered the few microseconds a particular guard
 * protects — `pg_stat_activity` sees that a backend was mid-query, never
 * which line it was on. Reporting more than that would mean instrumenting
 * the guard site in `apps/api/src` to be test-observable, which is not a
 * trade this repo makes.
 *
 * Measured, not reasoned: four cap guards of the shape "count the rows,
 * branch on a limit, then create" were tested with 2 concurrent callers,
 * and ALL FOUR PASSED AGAINST DELIBERATELY REVERTED, BUGGY CODE. Overlap
 * was confirmed on those runs and nothing threw — the two calls really
 * were in flight together; they simply never landed between the count and
 * the create. At 20 callers all four reddened reliably, 14 to 20
 * duplicates out of 20. Where the window is WIDE — a numeric accumulation
 * held under a row lock, or a whole order unwind — a handful of callers
 * hit it: MDF-1823 had five of five commit, MDF-1824 dropped a delta both
 * times. Where it is a count-then-create, two callers sail past.
 *
 * SO N IS AN OUTPUT, NOT AN INPUT. You cannot pick N from the window
 * width, because the width is what the run tells you — MDF-1823's window
 * was known to be wide BECAUSE five of five committed, not beforehand.
 * Calibrate it: revert the guard, run, read how many of N actually
 * double-applied, raise N until it reddens on every one of k consecutive
 * runs, then keep that N. Keep it small where small suffices — this suite
 * shares one Postgres with every other worktree on the host (MDF-1303),
 * so a blanket N=20 taxes everyone for cases where 5 is decisive.
 *
 * AND DO NOT LET THE FIXTURE INHERIT N. Calibrate the RACE's N; the setup
 * almost never needs the same multiplier. A test that needs twenty
 * concurrent callers rarely needs twenty concurrent SETUP operations, and
 * setup is where a raised N quietly multiplies work against whatever the
 * fixture touches — object storage, an external stub, anything that is not
 * the row under contention. Measured on MDF-1827's own CI run: 2 of 2386
 * tests failed with `read ECONNRESET`, a socket error rather than a failed
 * assertion, with no cap reported exceeded. Both of them built their
 * fixture with twenty CONCURRENT presign-plus-PUT uploads; the two tests in
 * that same run with the same N and the same helper that upload nothing
 * both passed, and a failing one died in 93ms against its sibling's 455ms
 * — too early to have reached the race at all. The resetting resource was
 * never caught in the act, so that is a strong split by mechanism, not a
 * proven culprit. The fix is to serialise or chunk the fixture work and
 * KEEP N: the race itself is pure database work and was never the
 * expensive part. Note what that means about the paragraph above — it
 * points the cost of a raised N at the shared Postgres, which is where it
 * was expected and not where it landed.
 *
 * AND STATE THE MARGIN. A race test's pull request reports its
 * REVERTED-GUARD MARGIN — "X of N double-applied, over k consecutive runs"
 * — not merely that it reddened. A single red is a sample of one. What
 * made MDF-1827 expensive was not a thin margin; it was that a 2-caller
 * green and a 20-caller green looked identical in the output, with nothing
 * in the result to tell them apart. `requested` and `probeSummary` exist
 * to make that difference visible at a glance.
 *
 * What NOT to do with those two numbers: do not gate on
 * `peakConcurrentActive >= requested`. Twenty callers are almost never all
 * `active` at one sampled instant, so that gate would throw on healthy
 * runs. Report both, and judge the test by whether it reddens.
 */
export async function raceWithRequiredOverlap<T>(
  prisma: PrismaClient,
  fns: Array<() => Promise<T>>,
): Promise<ConcurrencyProbe<T>> {
  const probe = await raceOverSeparateConnections(prisma, fns);
  if (!probe.observed) {
    throw new Error(
      `raceWithRequiredOverlap: pg_stat_activity never observed 2+ concurrent active backends ` +
        `(${probeSummary(probe)}) ` +
        `— this run's calls did not provably overlap, so it proves nothing about the guard under contention. ` +
        `This is an inconclusive run, not a failing assertion about the code under test.`,
    );
  }
  return probe;
}

/**
 * `raceWithRequiredOverlap`, but for a MULTI-TRIAL proof: retries the whole
 * trial — fresh fixtures and all, via `attempt` — until the database proves
 * overlap, up to `maxAttempts`.
 *
 * WHY THIS EXISTS SEPARATELY. `raceWithRequiredOverlap` throws on the first
 * non-overlapping attempt, which is right for a single-shot race and wrong
 * for a 20-trial guard: one inconclusive trial (timing, not a defect) would
 * abort all twenty instead of just that one. Retrying follows that helper's
 * own documented guidance — "rerun, or loosen the setup" — rather than
 * treating an inconclusive run as a failure.
 *
 * WHEN TO REACH FOR IT RATHER THAN A BIGGER N. An ASYMMETRIC TWO-PARTY race
 * — confirm against cancel, a lapsed driver against a passing one — has no
 * larger N available: there is no such thing as twenty of a two-party race.
 * There the lever is TRIALS, not racers, and raising N would change what the
 * test is about. `passenger-confirm-cancel-race.integration.spec.ts` is the
 * worked example: it records that a single-shot version of its race passes
 * roughly seven times in eight and would therefore certify a broken guard,
 * and answers that with twenty trials on fixtures built fresh each time.
 *
 * A trial whose two calls are both single fast statements needs more
 * attempts to overlap than a heavier one, so `maxAttempts` is per-caller
 * rather than fixed. Measured while moving this (MDF-1828): with the retry
 * removed, that spec's heavier trial (confirm does a lock, a fetch, an
 * aggregate and an update) still overlapped on its first attempt and
 * passed, while its lighter one (two single cancel statements) went
 * inconclusive. Same helper, same host, opposite outcomes — which is why
 * the retry count belongs to the caller and not to this function.
 *
 * Moved here from that spec (MDF-1828) because it had been sitting in one
 * file's header while the thing an author reads when writing a race test is
 * this one.
 */
export async function raceTrialWithOverlapRetry<T>(
  attempt: () => Promise<ConcurrencyProbe<T>>,
  maxAttempts = 15,
): Promise<ConcurrencyProbe<T>> {
  let last: ConcurrencyProbe<T> | undefined;
  for (let i = 0; i < maxAttempts; i++) {
    last = await attempt();
    if (last.observed) return last;
  }
  throw new Error(
    `raceTrialWithOverlapRetry: never observed 2+ concurrent active backends in ${maxAttempts} attempts ` +
      `(last ${last ? probeSummary(last) : 'attempt never ran'}) — inconclusive, not a failing assertion.`,
  );
}

/** Wipe all application data between test groups (keeps schema + migrations). */
export async function resetDb(prisma: PrismaClient): Promise<void> {
  const rows = await prisma.$queryRaw<Array<{ tablename: string }>>`
    SELECT tablename FROM pg_tables
    WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'`;
  const list = rows.map((r) => `"public"."${r.tablename}"`).join(', ');
  if (list) {
    await prisma.$executeRawUnsafe(`TRUNCATE TABLE ${list} RESTART IDENTITY CASCADE`);
  }
}

/** The baseline Belize Connect job categories (mirrors seed.ts + the
 *  20260915120000_seed_job_categories migration). Idempotent by unique slug. */
export const BASELINE_JOB_CATEGORIES: Array<{ name: string; slug: string; sortOrder: number }> = [
  { name: 'Accounting & Finance', slug: 'accounting-finance', sortOrder: 10 },
  { name: 'Administration & Office Support', slug: 'administration-office-support', sortOrder: 20 },
  { name: 'Agriculture & Fisheries', slug: 'agriculture-fisheries', sortOrder: 30 },
  { name: 'Construction & Skilled Trades', slug: 'construction-skilled-trades', sortOrder: 40 },
  { name: 'Customer Service', slug: 'customer-service', sortOrder: 50 },
  { name: 'Education & Training', slug: 'education-training', sortOrder: 60 },
  { name: 'Engineering', slug: 'engineering', sortOrder: 70 },
  { name: 'Government & Public Service', slug: 'government-public-service', sortOrder: 80 },
  { name: 'Healthcare', slug: 'healthcare', sortOrder: 90 },
  { name: 'Hospitality & Tourism', slug: 'hospitality-tourism', sortOrder: 100 },
  { name: 'Human Resources', slug: 'human-resources', sortOrder: 110 },
  { name: 'Information Technology', slug: 'information-technology', sortOrder: 120 },
  { name: 'Legal', slug: 'legal', sortOrder: 130 },
  { name: 'Logistics & Transportation', slug: 'logistics-transportation', sortOrder: 140 },
  { name: 'Manufacturing', slug: 'manufacturing', sortOrder: 150 },
  { name: 'Marketing & Communications', slug: 'marketing-communications', sortOrder: 160 },
  { name: 'Retail & Sales', slug: 'retail-sales', sortOrder: 170 },
  { name: 'Security', slug: 'security', sortOrder: 180 },
  { name: 'Social Services', slug: 'social-services', sortOrder: 190 },
  { name: 'Other', slug: 'other', sortOrder: 200 },
];

/** Idempotently seed the baseline job categories (upsert by slug). */
export async function seedJobCategories(prisma: PrismaClient): Promise<void> {
  for (const c of BASELINE_JOB_CATEGORIES) {
    await prisma.jobCategory.upsert({ where: { slug: c.slug }, update: { name: c.name, sortOrder: c.sortOrder }, create: c });
  }
}

/** Seed the role catalog + system wallet accounts. */
export async function seedRoles(prisma: PrismaClient): Promise<void> {
  for (const code of ROLE_CODES) {
    const d = ROLE_DEFINITIONS[code];
    await prisma.role.upsert({
      where: { code },
      update: {},
      create: {
        code,
        label: d.label,
        description: d.description,
        isAdminRole: d.isAdminRole,
        requiresApproval: d.requiresApproval,
        autoGranted: d.autoGranted,
      },
    });
  }
  for (const type of WALLET_ACCOUNT_TYPES) {
    if (type === 'USER') continue;
    const existing = await prisma.walletAccount.findFirst({ where: { type, userId: null } });
    if (!existing) await prisma.walletAccount.create({ data: { type, currency: 'BZD' } });
  }
  // A driver-worked leg now refuses booking outright when nobody has ever
  // configured coverage for its district (districtHasConfiguredCoverage).
  // Almost every existing spec books a shipment to assert something else
  // entirely, with no driver fixture of its own, so the baseline goes here
  // — the one setup call every integration spec already makes — rather than
  // threading it individually through every file that books a shipment.
  // Offline and invisible to assignment (see seedBaselineCourierCoverage's
  // own comment); a spec whose own beforeEach wipes driver tables between
  // tests calls seedBaselineCourierCoverage itself, after its own fixture,
  // to restore it.
  await seedBaselineCourierCoverage(prisma);
}

/**
 * A driver-worked leg (FIRST_MILE/LAST_MILE/DIRECT) now refuses booking
 * outright when nobody has ever configured coverage for its district
 * (ShipmentService#runCreate, districtHasConfiguredCoverage). Almost no
 * existing shipping spec cares about driver assignment at all — they book a
 * parcel to assert something else entirely — so most need this called once
 * in their own `beforeAll`, for every district their fixtures use, to keep
 * booking exactly as unblocked as it always was.
 *
 * Deliberately OFFLINE: this exists ONLY to satisfy "configured", never to
 * be dispatched. `eligibleDriversForDistrict`'s pool requires `ONLINE`, so
 * this driver can never be offered, assigned, ranked above, or otherwise
 * interfere with a test's own specific driver/assignment fixtures — it is
 * invisible to every assertion except the new UNSUPPORTED gate.
 */
export async function seedBaselineCourierCoverage(
  prisma: PrismaClient,
  districts: string[] = ['BELIZE', 'CAYO', 'COROZAL', 'ORANGE_WALK', 'STANN_CREEK', 'TOLEDO'],
): Promise<void> {
  // Both sides of the simulation boundary — a test driver can never satisfy
  // a real booking's coverage check (districtHasConfiguredCoverage filters
  // on isTest, same as every other driver-matching query), and the reverse,
  // so one baseline account per side.
  for (const isTest of [false, true]) {
    const email = isTest ? 'it-baseline-courier-test@example.bz' : 'it-baseline-courier@example.bz';
    const user = await prisma.user.upsert({
      where: { email },
      update: {},
      create: {
        email,
        isTest,
        passwordHash: await hashPassword('BaselinePass123'),
        firstName: 'Baseline',
        lastName: 'Courier',
        emailVerifiedAt: new Date(),
        roles: { create: [{ roleCode: 'CUSTOMER', status: 'APPROVED', approvedAt: new Date() }] },
        walletAccounts: { create: { type: 'USER', currency: 'BZD' } },
      },
    });
    await prisma.userRole.upsert({
      where: { userId_roleCode: { userId: user.id, roleCode: 'DELIVERY_DRIVER' } },
      update: { status: 'APPROVED', approvedAt: new Date() },
      create: { userId: user.id, roleCode: 'DELIVERY_DRIVER', status: 'APPROVED', approvedAt: new Date() },
    });
    const profile = await prisma.driverProfile.upsert({
      where: { userId: user.id },
      update: { isActive: true, isTest },
      create: {
        userId: user.id,
        isTest,
        legalName: 'Baseline Courier',
        displayName: 'Baseline Courier',
        phone: '+5016000001',
        homeDistrict: 'BELIZE',
        licenceNumber: `DL-BASELINE${isTest ? '-T' : ''}`,
        licenceExpiry: new Date(Date.now() + 365 * 24 * 3600 * 1000),
        vehicleOwnership: 'OWNED',
        availability: 'OFFLINE',
        isActive: true,
      },
    });
    for (const district of districts) {
      await prisma.driverServiceArea.upsert({
        where: { driverProfileId_district: { driverProfileId: profile.id, district: district as never } },
        update: { isActive: true },
        create: { driverProfileId: profile.id, district: district as never, isActive: true },
      });
    }
  }
}

/** Create a super-admin with all permissions (for admin-workflow tests). */
export async function seedSuperAdmin(
  prisma: PrismaClient,
  email = 'it-admin@example.bz',
  password = 'AdminPass123',
): Promise<{ id: string; email: string; password: string }> {
  const passwordHash = await hashPassword(password);
  const admin = await prisma.user.upsert({
    where: { email },
    update: {},
    create: {
      email,
      passwordHash,
      firstName: 'IT',
      lastName: 'Admin',
      emailVerifiedAt: new Date(),
      activeRoleCode: 'SUPER_ADMIN',
      roles: {
        create: [
          { roleCode: 'CUSTOMER', status: 'APPROVED', approvedAt: new Date() },
          { roleCode: 'SUPER_ADMIN', status: 'APPROVED', approvedAt: new Date() },
        ],
      },
      walletAccounts: { create: { type: 'USER', currency: 'BZD' } },
    },
  });
  for (const permission of PERMISSION_BUNDLES.SUPER_ADMIN!) {
    await prisma.adminPermissionGrant.upsert({
      where: { userId_permission: { userId: admin.id, permission } },
      update: {},
      create: { userId: admin.id, permission },
    });
  }
  return { id: admin.id, email, password };
}

/** Create a limited admin holding only the given permissions. */
export async function seedLimitedAdmin(
  prisma: PrismaClient,
  email: string,
  permissions: string[],
  password = 'AdminPass123',
): Promise<{ id: string; email: string; password: string }> {
  const passwordHash = await hashPassword(password);
  const admin = await prisma.user.create({
    data: {
      email,
      passwordHash,
      firstName: 'Limited',
      lastName: 'Admin',
      emailVerifiedAt: new Date(),
      activeRoleCode: 'ADMIN',
      roles: {
        create: [
          { roleCode: 'CUSTOMER', status: 'APPROVED', approvedAt: new Date() },
          { roleCode: 'ADMIN', status: 'APPROVED', approvedAt: new Date() },
        ],
      },
    },
  });
  for (const permission of permissions) {
    await prisma.adminPermissionGrant.create({ data: { userId: admin.id, permission } });
  }
  return { id: admin.id, email, password };
}

export function cookiesOf(res: { headers: Record<string, unknown> }): string[] {
  const raw = res.headers['set-cookie'];
  return Array.isArray(raw) ? (raw as string[]) : raw ? [raw as string] : [];
}

/** Read a single cookie's value from a Set-Cookie array. */
export function cookieValue(cookies: string[], name: string): string | undefined {
  for (const c of cookies) {
    const m = new RegExp(`(?:^|; )${name}=([^;]+)`).exec(c);
    if (m) return decodeURIComponent(m[1]!);
  }
  return undefined;
}

/** Upload a buffer to a presigned PUT URL (real MinIO round-trip). */
export async function putToPresigned(
  url: string,
  body: Buffer,
  contentType: string,
): Promise<number> {
  const res = await fetch(url, {
    method: 'PUT',
    headers: { 'Content-Type': contentType },
    body,
  });
  return res.status;
}

/**
 * Runs `fn` over `items` with at most `limit` in flight at once. MDF-1827: twenty
 * concurrent real HTTP PUTs to the MinIO container in a fixture's own setup (not
 * the race under test) reset sockets in CI — diagnosed as MinIO/network, not
 * Postgres, since nothing in that setup window touches the database concurrently.
 * Chunk the uploads with this; leave the actual N-caller race uncapped.
 */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  async function worker(): Promise<void> {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i]!, i);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

/**
 * CI-BLOCKER-1827 DIAGNOSTIC — TEMPORARY. Remove with the card.
 *
 * WHY THIS EXISTS AND WHY IT IS NOT A FIX. One test
 * (`jobs.integration.spec.ts` > the MDF-1827 résumé cap race) has been
 * failing on EVERY branch with a bare `Error: read ECONNRESET` and no stack
 * frames, and four rounds of fixes have now been written against hypotheses
 * that fit the symptom and then failed when they were actually tested. These
 * two helpers add no assertion, change no concurrency and weaken nothing:
 * they only make the NEXT red say which operation died, at which index, and
 * how long each phase of the fixture took before it did. Nothing here is a
 * claim about the cause.
 *
 * WHAT THE TIMING IS FOR. The failing runs end at 86ms, 93ms, 105ms and
 * 173ms. The test's own fixture performs 20 presigned-URL requests through
 * the full guard chain plus 20 real HTTP PUTs to MinIO before the race under
 * test makes its first call, and the whole test takes 830-1461ms locally. A
 * run that ENDED at 86ms therefore ended inside the fixture — but WHICH part
 * of the fixture is something nobody has measured, so these marks measure it
 * rather than inferring it.
 *
 * Logged with `console.log` deliberately, line by line as the test
 * progresses, rather than collected and printed at the end: a socket error
 * that arrives out-of-band never reaches the end of the test, so a buffered
 * report would be lost in exactly the case it exists for.
 */
export function diagMark(testLabel: string): (phase: string, detail?: string) => void {
  const start = Date.now();
  let last = start;
  return function mark(phase: string, detail?: string): void {
    const now = Date.now();
    // eslint-disable-next-line no-console
    console.log(`[1827] ${testLabel} | ${phase} | +${now - last}ms | t=${now - start}ms${detail ? ` | ${detail}` : ''}`);
    last = now;
  };
}

/**
 * CI-BLOCKER-1827 DIAGNOSTIC — TEMPORARY. Remove with the card. See
 * `diagMark` above for why it is here.
 *
 * Names the operation and its index on the way out of a failure, then
 * rethrows. The raw error is preserved as `cause`, and `code`/`syscall` are
 * read off it because that is what distinguishes the two transports this
 * fixture uses. `putToPresigned` goes through Node's `fetch`, which always
 * wraps a transport failure as `TypeError: fetch failed` carrying a `cause`
 * — checked directly against this repo's own Node and undici 6.27.0
 * (`lib/web/fetch/index.js:230`), not assumed. supertest's superagent
 * instead passes the raw socket error straight through its `req.on('error')`
 * handler, unwrapped (`superagent@10.3.0/lib/node/index.js:769-781`), which
 * is what produces a bare `Error: read ECONNRESET` with no useful frames.
 * The failing CI runs show the bare form, so the SHAPE of the error is
 * itself evidence about which half of the fixture died — this helper records
 * that shape rather than leaving it to be re-derived from a stackless
 * message. Recording it is not the same as concluding from it: the point of
 * the push is to read a real red that says so.
 *
 * `stateAt`, when given, is read INSIDE the catch, so it samples at the
 * instant THIS operation failed rather than after the whole batch settles.
 * That distinction is the diagnostic, and it was measured before pushing: a
 * sample taken before or after the race reads `listening=false port=none`
 * every time, because supertest has already closed that batch's listener by
 * then — so the before/after samples establish a baseline and cannot
 * discriminate anything on their own. Only a reading taken in the failing
 * operation's own catch can say what the listener was when that socket died.
 */
export async function diagOp<T>(op: string, index: number, fn: () => Promise<T>, stateAt?: () => string): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    const e = error as { name?: string; message?: string; code?: string; syscall?: string; cause?: unknown };
    const causeErr = e?.cause instanceof Error ? e.cause : undefined;
    const causeCode = causeErr as unknown as { code?: string; syscall?: string } | undefined;
    const line =
      `[1827] FAILED op=${op} index=${index} ${e?.name ?? 'Error'}: ${e?.message ?? String(error)} ` +
      `code=${e?.code ?? causeCode?.code ?? 'none'} syscall=${e?.syscall ?? causeCode?.syscall ?? 'none'}` +
      (stateAt ? ` ${stateAt()}` : '') +
      (causeErr ? ` cause=${causeErr.name}: ${causeErr.message}` : '');
    // eslint-disable-next-line no-console
    console.log(line);
    throw new Error(line, { cause: error });
  }
}


/**
 * CI-BLOCKER-1827 DIAGNOSTIC — TEMPORARY. Remove with the card.
 *
 * Reports the shared test server's listener state as one string. THE PORT IS
 * THE POINT, not the boolean: `listening` tells you the state at an instant,
 * but a CHANGED PORT between two samples is direct positive evidence that a
 * NEW ephemeral listener was created in between — supertest's per-request
 * `listen(0)`/`close()` — rather than an inference from a boolean that has
 * two different explanations ("never listened" and "listened, then closed").
 *
 * WHAT THIS IS TESTING, with a prediction made BEFORE the run, so a result
 * either way is informative. Measured on a Windows host against a plain
 * `http.Server` with a listening/close event counter: TWENTY CONCURRENT
 * supertest requests produce exactly ONE `listening` event and ONE `close`
 * event — they SHARE a listener, the first creating it and the rest finding
 * `address()` already set — while SEQUENTIAL requests each produce their own
 * pair. So "a listener per request" is false for a concurrent race and true
 * for a sequential fixture. If CI behaves the same way, the port is non-null
 * and unchanged across the race and the churn family of hypotheses dies in
 * the place the failure actually happens. If instead the port is null or
 * moves during the race, churn is live in CI and a Windows probe simply
 * cannot show it.
 */
export function serverState(server: { listening: boolean; address: () => unknown }): string {
  const addr = server.address();
  const port = addr !== null && typeof addr === 'object' && 'port' in addr ? (addr as { port: number }).port : null;
  return `listening=${server.listening} port=${port ?? 'none'}`;
}
/**
 * BMPL-348 / SEC-1: `JSON.stringify(body)` then `.not.toContain(pin)` flattens
 * the whole document into one string first — and a flattened document has
 * substrings that exist in no actual value, manufactured across field
 * boundaries and punctuation. That is how this assertion has failed on real,
 * correct code twice: a fixture phone number ending `...2223333` colliding
 * with a random PIN `2223`, and `"501-4445555"` colliding with pin `4445` —
 * four digits sitting inside one unrelated field's value, not leaked from
 * anywhere. Walking the PARSED body and checking real leaf values avoids both
 * directions of the mistake:
 *
 * 1. Every leaf, compared to the PIN as a string, must not be an exact
 *    match — this is what actually does the work: it finds the PIN under a
 *    key nobody thought to name, and it catches one serialized as a NUMBER
 *    (`String(2223) === '2223'`), which a substring search on stringified
 *    JSON would miss (`2223` with no surrounding quotes never appears as a
 *    substring of `"2223"`).
 * 2. A string leaf must not contain the PIN as a STANDALONE TOKEN — bounded
 *    by a non-alphanumeric character (or the start/end of the string) on
 *    both sides — which is what preserves "your code is 2223" inside a
 *    notification body or an echoed error. A bare `\b` is not enough: it
 *    still fires inside a cuid like `cmuoid2223x`. `501-2223333` does not
 *    match because the run is followed by another digit; `cmuoid2223x` does
 *    not match because it is preceded by a letter.
 *
 * RESIDUAL, not pretended away: a prose field that legitimately contains a
 * standalone run equal to this run's real PIN would still fire. Far rarer
 * than an arbitrary digit run landing inside an unrelated field, and when it
 * fires it is at least pointing at something shaped like a code — rule that
 * out first if this ever goes red, rather than assuming the assertion itself
 * regressed.
 */
export function findPinLeak(value: unknown, pin: string, path = '$'): string | null {
  if (value == null) return null;
  if (typeof value === 'object') {
    const entries = Array.isArray(value) ? value.map((v, i) => [i, v] as const) : Object.entries(value as Record<string, unknown>);
    for (const [key, child] of entries) {
      const hit = findPinLeak(child, pin, `${path}.${key}`);
      if (hit) return hit;
    }
    return null;
  }
  if (String(value) === pin) return path;
  if (typeof value === 'string' && new RegExp(`(?<![0-9A-Za-z])${pin}(?![0-9A-Za-z])`).test(value)) return path;
  return null;
}
