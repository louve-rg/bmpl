/**
 * UAT logistics seed — a walkable simulation shipping network.
 *
 * Builds everything the manual-dispatch walkthrough needs, END TO END, with
 * every piece marked isTest so the simulation boundary holds:
 *
 *   * two simulation terminals (Belize City ⇄ Belmopan), a LAND route between
 *     them, and a priced courier lane;
 *   * a simulation customer with a funded test wallet, one PAID DOOR_TO_HUB
 *     shipment (unpaid shipments correctly refuse assignment, so payment is
 *     load-bearing), and a second, UNPAID, local DOOR_TO_DOOR shipment that
 *     exists solely to give /track/[token] (MDF-410) a reproducible public
 *     tracking fixture — told apart from the walkthrough shipment by
 *     `description`, never by status alone;
 *   * a simulation driver on a DIFFERENT user (the self-delivery exclusion
 *     empties the pool otherwise): approved role, ONLINE, in-district, with
 *     an approved vehicle whose documents have future expiry dates;
 *   * two operations admins: one holding logistics.read+operate+verify and
 *     one holding read+operate but NOT verify, so the #12 permission split
 *     can be demonstrated rather than asserted.
 *
 * HOW: wherever an endpoint exists, this script drives the REAL API over
 * HTTP — a hub created by POST admin/logistics/hubs is a hub the product can
 * actually produce. One direct Prisma write remains, marked FALLBACK below:
 * granting the ADMIN staff role (no endpoint grants admin roles; the base
 * seed does the same for SUPER_ADMIN). The two fallbacks earlier revisions
 * needed — pricing hubs and flagging hubs/routes isTest — were API gaps
 * fixed by #19, and this seed now exercises those endpoints for real: if
 * either call fails, #19 does not work as claimed.
 *
 * Idempotent — safe to run repeatedly. Reuses anything it already created;
 * the walkthrough shipment and the /track fixture shipment are each created
 * fresh only when their own distinctly-described one does not already
 * exist, so every run leaves exactly one parcel to walk plus one durable
 * /track fixture — never one masquerading as the other.
 *
 * Requires: `pnpm db:seed` run once before (roles + super admin), and the API
 * running locally (`pnpm --filter @bmpl/api dev`).
 *
 * Run: pnpm --filter @bmpl/database seed:uat
 */
import 'dotenv/config';
import { prisma } from '../src/index';

/* ------------------------------------------------------------------ guard */

/**
 * This seed writes business data and flips isTest flags. It must never run
 * against anything but a local development database — refuse loudly rather
 * than trust that nobody ever exports the wrong DATABASE_URL.
 */
function assertDevelopmentEnvironment(): void {
  const fail = (why: string): never => {
    console.error(`✗ REFUSING TO SEED: ${why}`);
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
  if (dbName === 'bmpl_test') {
    fail('DATABASE_URL points at bmpl_test — that database belongs to the integration suite.');
  }
  // MDF-1253 (supersedes FLOOR-UAT-SEED-DB-GUARD-TOO-NARROW, god, found live
  // via Erin): the literal allowlist below was itself still too narrow —
  // "widen it by one literal when a new agent is provisioned" meant every
  // agent/worktree NOT already on the list hit the exact same false refusal
  // the original FLOOR-UAT-SEED-DB-GUARD-TOO-NARROW fix existed to remove,
  // just one name later. The cost was real, not hypothetical: an agent who
  // could not pass this guard could not verify a role-gated spec locally at
  // all, and shipped on typecheck alone, waiting on CI to learn whether the
  // work did anything.
  //
  // THE PRIOR COMMENT'S OWN OBJECTION TO A PREFIX RULE, RECONSIDERED: it
  // argued a `bmpl_*` prefix "accepts any name anyone ever types, including
  // a typo." True, but that is not the risk this guard exists to prevent —
  // the hostname check a few lines up already makes a REAL remote database
  // (so: production) structurally unreachable here, whatever the name is.
  // What a typo'd `bmpl_*` name actually risks is seeding harmless,
  // idempotent UAT fixtures into a throwaway LOCAL scratch database nobody
  // asked for — recoverable by dropping it, nothing like the risk a literal
  // "might be production" guard needs to close. Recognising the naming
  // convention this repo's own tooling already follows (`bmpl`, `bmpl_jim`,
  // `bmpl_jim_pr960`, `bmpl_stanley`, every per-agent/per-worktree database
  // on this floor, without exception) is the safe path god asked be made
  // available — not a weakening of what this guard actually protects.
  if (dbName !== 'bmpl' && !/^bmpl_[a-z0-9_]+$/.test(dbName)) {
    fail(
      `database "${dbName}" does not look like a local BML scratch database — expected "bmpl" or a ` +
        `"bmpl_..." per-agent/per-worktree name. If this genuinely is a local scratch database for this ` +
        `repo, name it that way; this guard cannot verify a remote host is not production by name alone.`,
    );
  }
  // FLOOR-SEEDTARGET: deliberately NO default here. Multiple isolated
  // stacks on this machine can legitimately pass the DATABASE_URL check
  // above — the shared "bmpl" (docker-compose's own default) and every
  // allocated per-agent database both do — so that check alone cannot tell
  // "my stack" from "someone else's" — and a missing API target used to fall through
  // to localhost:4000, which is wherever a long-lived process on this shared
  // machine happens to be listening, not necessarily this run's own API.
  // Failing loudly here costs the operator one environment variable; the
  // silent version cost a real write into another agent's environment
  // (2026-11-10, FLOOR-SEEDTARGET incident).
  if (!API_BASE) {
    fail(
      'UAT_SEED_API_URL is not set. This script drives a real API over HTTP with no safe default — ' +
        'set it to the API you mean to seed, e.g. UAT_SEED_API_URL=http://localhost:4000.',
    );
  }
  const api = new URL(API_BASE as string);
  if (!['localhost', '127.0.0.1'].includes(api.hostname)) {
    fail(`API base "${API_BASE}" is not local.`);
  }
}

/* ------------------------------------------------------------- http client */

const API_BASE = process.env.UAT_SEED_API_URL;
// MDF-1258: lets this script log in dozens of fixture accounts in quick
// succession without tripping the auth throttle's per-IP bucket — see
// BmplThrottlerGuard.shouldSkip. Absent (the normal case) means every call
// here is throttled exactly like a real client; this only activates when
// THROTTLE_SEED_BYPASS_TOKEN is deliberately set in the target API's own
// environment, never in production.
const SEED_BYPASS_TOKEN = process.env.THROTTLE_SEED_BYPASS_TOKEN;

interface ApiFailure {
  status: number;
  message: string;
  body: unknown;
}

/**
 * A minimal cookie-session API client. Sends NO Origin header on purpose:
 * the CSRF guard treats origin-less callers as non-browser clients, which is
 * exactly what this is — so the session cookie alone authenticates, the same
 * way any server-side integration would.
 */
class Client {
  private cookies = new Map<string, string>();
  constructor(public readonly label: string) {}

  private cookieHeader(): string {
    return [...this.cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
  }

  private absorb(res: Response): void {
    for (const line of res.headers.getSetCookie()) {
      const [pair] = line.split(';');
      if (!pair) continue;
      const eq = pair.indexOf('=');
      if (eq < 1) continue;
      this.cookies.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
    }
  }

  async call<T>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await fetch(`${API_BASE}/api${path}`, {
      method,
      headers: {
        'content-type': 'application/json',
        ...(this.cookies.size > 0 ? { cookie: this.cookieHeader() } : {}),
        ...(SEED_BYPASS_TOKEN ? { 'x-bmpl-seed-bypass': SEED_BYPASS_TOKEN } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    this.absorb(res);
    const text = await res.text();
    let data: unknown = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = text;
    }
    if (!res.ok) {
      const message =
        typeof data === 'object' && data !== null && 'message' in data
          ? String((data as { message: unknown }).message)
          : `HTTP ${res.status}`;
      throw { status: res.status, message, body: data } satisfies ApiFailure;
    }
    return data as T;
  }

  /** Raw-byte upload, the way the product uploads documents: bytes in, key out. */
  async upload<T>(path: string, bytes: Uint8Array, contentType: string): Promise<T> {
    const res = await fetch(`${API_BASE}/api${path}`, {
      method: 'POST',
      headers: {
        'content-type': contentType,
        ...(this.cookies.size > 0 ? { cookie: this.cookieHeader() } : {}),
        ...(SEED_BYPASS_TOKEN ? { 'x-bmpl-seed-bypass': SEED_BYPASS_TOKEN } : {}),
      },
      body: bytes,
    });
    this.absorb(res);
    const data: unknown = await res.json().catch(() => null);
    if (!res.ok) {
      const message =
        typeof data === 'object' && data !== null && 'message' in data
          ? String((data as { message: unknown }).message)
          : `HTTP ${res.status}`;
      throw { status: res.status, message, body: data } satisfies ApiFailure;
    }
    return data as T;
  }

  get = <T>(path: string) => this.call<T>('GET', path);
  post = <T>(path: string, body?: unknown) => this.call<T>('POST', path, body);
  put = <T>(path: string, body?: unknown) => this.call<T>('PUT', path, body);
  patch = <T>(path: string, body?: unknown) => this.call<T>('PATCH', path, body);

  async login(email: string, password: string): Promise<void> {
    await this.post('/auth/login', { email, password });
    console.info(`  → signed in as ${this.label} (${email})`);
  }
}

const isFailure = (e: unknown): e is ApiFailure =>
  typeof e === 'object' && e !== null && 'status' in e && 'message' in e;

/** Host:port/dbname only — DATABASE_URL's credentials are never printed. */
function describeDatabaseTarget(): string {
  try {
    const u = new URL(process.env.DATABASE_URL ?? '');
    return `${u.hostname}:${u.port || '5432'}${u.pathname}`;
  } catch {
    return '(unparseable DATABASE_URL)';
  }
}

/* ---------------------------------------------------------------- fixtures */

// Simulation fixtures, named so nobody mistakes them for a real network. The
// towns are real (a UAT depot has to sit somewhere the district enum can
// name); the depots, the carrier and every rate are explicitly simulation.
const HUB_A = {
  code: 'UATBC',
  name: 'Belize City UAT Depot (simulation)',
  type: 'WAREHOUSE',
  district: 'BELIZE',
  city: 'Belize City',
  modes: ['LAND'],
  isTest: true,
};
const HUB_B = {
  code: 'UATBP',
  name: 'Belmopan UAT Depot (simulation)',
  type: 'WAREHOUSE',
  district: 'CAYO',
  city: 'Belmopan',
  // Owner ruling (god, conv-452925/CLOSE-3): this row is `isTest: true` and
  // was never a real depot, so a coordinate on it is controlled test data,
  // not the "do not guess, do not invent geography" real-operational-record
  // case. It is the town's own published coordinate, not a guessed or
  // invented doorstep — every other identifying field (addressLine1,
  // instructions, contactName/Phone) stays null on purpose, so nothing here
  // reads as a real facility with a real door. This makes the UAT route
  // RENDERABLE for sequencing/marker-kind/label verification; it does not
  // establish a real Belmopan facility — never phrase a label as if it did.
  latitude: 17.25,
  longitude: -88.7667,
  modes: ['LAND'],
  isTest: true,
};
const HUB_COURIER_FEE_MINOR = 700; // BZ$7.00 simulation first/last-mile rate
// The flat rate a local (same-district, same-city) DOOR_TO_DOOR run is priced
// from — see isLocalDoorToDoor()/courierFees() in shipment.service.ts. This
// field defaults to 0 on any database that has never set it, which includes a
// fresh CI database: PlatformSetting is not created by any migration or base
// seed. #507 found this the hard way (CI: "This journey has not been priced
// yet") after the equivalent local database had already had this set by hand.
const LOCAL_COURIER_TEST_FEE_MINOR = 111; // BZ$1.11 simulation local door-to-door rate
const ROUTE = { mode: 'LAND', carrierName: 'UAT Simulation Carrier', durationMinutes: 90, priceMinor: 1500, isTest: true };
const LANE = {
  originDistrict: 'BELIZE',
  originCity: 'Belize City',
  destinationDistrict: 'CAYO',
  destinationCity: 'Belmopan',
  priceMinor: 2500,
  durationMinutes: 120,
  note: 'UAT simulation lane',
  isTest: true,
};

const PASSWORD = process.env.UAT_SEED_PASSWORD ?? 'UatWalkthrough!123';
const USERS = {
  opsFull: { email: 'uat-ops-full@bzemarketplace.com', firstName: 'Uat', lastName: 'OpsFull' },
  opsLimited: { email: 'uat-ops-limited@bzemarketplace.com', firstName: 'Uat', lastName: 'OpsLimited' },
  customer: { email: 'uat-customer@bzemarketplace.com', firstName: 'Uat', lastName: 'Sender' },
  driver: { email: 'uat-driver@bzemarketplace.com', firstName: 'Uat', lastName: 'Driver' },
  // MDF-410: a dedicated, self-contained isTest vendor for the admin-dispatch
  // delivery fixture below — NOT the public uat-walk-store-simulation
  // storefront (packages/database/prisma/seed.ts), which must stay
  // isTest:false for /store/[slug] and /products/[slug] to resolve publicly.
  // Checkout derives Order.isTest from the vendor being bought FROM
  // (orders.service.ts), so a delivery fixture needs its own isTest:true
  // vendor, separate from any public-facing one.
  dispatchVendor: { email: 'uat-dispatch-vendor@bzemarketplace.com', firstName: 'Uat', lastName: 'DispatchVendor' },
};

const OPS_FULL_PERMISSIONS = ['logistics.read', 'logistics.manage', 'logistics.operate', 'logistics.verify'];
const OPS_LIMITED_PERMISSIONS = ['logistics.read', 'logistics.operate'];

/* ------------------------------------------------------------------- steps */

async function ensureUser(admin: Client, who: { email: string; firstName: string; lastName: string }): Promise<string> {
  const anon = new Client(who.email);
  try {
    await anon.post('/auth/register', {
      email: who.email,
      password: PASSWORD,
      firstName: who.firstName,
      lastName: who.lastName,
      acceptedTerms: true,
    });
    console.info(`  ✓ registered ${who.email}`);
  } catch (e) {
    if (!isFailure(e) || e.status >= 500) throw e;
    console.info(`  • ${who.email} already registered (${e.message})`);
  }
  // The id comes from the admin user directory rather than a direct query —
  // same source the admin console uses.
  const found = await admin.get<{ items: Array<{ id: string; email: string }> }>(
    `/admin/users?query=${encodeURIComponent(who.email)}`,
  );
  const row = found.items.find((r) => r.email === who.email);
  if (!row) throw new Error(`Could not find ${who.email} in /admin/users after registering.`);
  return row.id;
}

/**
 * Verifies the signed-in client's own email through the REAL flow — never a
 * direct write, never a bypass on the gate itself
 * (apps/api/src/roles/roles.service.ts requireVerifiedEmail). Fetches the
 * captured verification email from the dev-only mailbox
 * (apps/api/src/notifications/dev-mailbox.service.ts, exposed at
 * GET /dev/emails/latest — never registered when NODE_ENV=production) and
 * consumes its token through POST /auth/verify-email, the same sequence
 * apps/api/test/email-verification-gate.integration.spec.ts already uses.
 *
 * Checks current state first and treats already-verified as success: on any
 * database where this account's role application predates the gate, or a
 * prior run of this script already verified it, this returns immediately
 * without touching the mailbox — so there is no stale-token risk on a
 * re-run, and a long-lived local API process is never asked to re-verify an
 * account that already passed.
 */
async function ensureEmailVerified(client: Client, email: string): Promise<void> {
  const me = await client.get<{ emailVerified: boolean }>('/me');
  if (me.emailVerified) {
    console.info(`  • ${email} already verified`);
    return;
  }
  type CapturedEmail = { to: string; subject: string; body: string; createdAt: string };
  let captured: CapturedEmail;
  try {
    captured = await client.get<CapturedEmail>(`/dev/emails/latest?email=${encodeURIComponent(email)}`);
  } catch (e) {
    throw new Error(
      `${email} is not verified and no verification email was captured at /dev/emails/latest — cannot proceed. ` +
        `(${isFailure(e) ? e.message : String(e)})`,
    );
  }
  const token = /token=([A-Za-z0-9_-]+)/.exec(captured.body)?.[1];
  if (!token) throw new Error(`Captured email for ${email} had no verification token in its body.`);
  await client.post('/auth/verify-email', { token });
  console.info(`  ✓ ${email} verified via the dev mailbox, through the real /auth/verify-email flow`);
}

async function main(): Promise<void> {
  assertDevelopmentEnvironment();

  // FLOOR-SEEDTARGET: this script writes to TWO different targets in one
  // run — almost everything goes over HTTP to the API below, but granting
  // the ADMIN staff role (no endpoint exists for that) writes directly to
  // the database below via Prisma, a different coupling than the API one.
  // State both before anything is touched, rather than leaving the reader
  // to find the split by reading the whole file.
  console.info(`Target API (HTTP):                                    ${API_BASE}`);
  console.info(`Target database (Prisma, ADMIN-role fallback only):   ${describeDatabaseTarget()}`);

  // Preflight: the API must be running, because this seed IS an API client.
  try {
    await new Client('preflight').get('/health');
  } catch {
    console.error(`✗ The API is not reachable at ${API_BASE}. Start it first: pnpm --filter @bmpl/api dev`);
    process.exit(1);
  }

  console.info('Seeding the UAT logistics walkthrough…');

  // ---- super admin session (created by the base seed) ----------------------
  const superAdmin = new Client('super admin');
  try {
    await superAdmin.login(
      process.env.SEED_SUPER_ADMIN_EMAIL ?? 'admin@bzemarketplace.com',
      process.env.SEED_SUPER_ADMIN_PASSWORD ?? 'ChangeMe!Admin123',
    );
  } catch (e) {
    console.error('✗ Could not sign in as the seeded super admin. Run `pnpm db:seed` first.');
    throw e;
  }

  // ---- people --------------------------------------------------------------
  console.info('• People');
  const opsFullId = await ensureUser(superAdmin, USERS.opsFull);
  const opsLimitedId = await ensureUser(superAdmin, USERS.opsLimited);
  const customerId = await ensureUser(superAdmin, USERS.customer);
  const driverId = await ensureUser(superAdmin, USERS.driver);

  // Permission SETS (replace semantics → idempotent). The limited admin
  // deliberately lacks logistics.verify: demonstrating that refusal is part
  // of the walkthrough, not an accident.
  await superAdmin.post('/admin/permissions', { userId: opsFullId, permissions: OPS_FULL_PERMISSIONS });
  await superAdmin.post('/admin/permissions', { userId: opsLimitedId, permissions: OPS_LIMITED_PERMISSIONS });
  console.info('  ✓ ops permissions set (full: +verify; limited: operate only)');

  // FALLBACK — the one direct write left: no endpoint grants admin staff
  // roles; the base seed writes SUPER_ADMIN's the same way. The ADMIN role
  // is what lets the admin app treat these two as staff at all.
  for (const userId of [opsFullId, opsLimitedId]) {
    await prisma.userRole.upsert({
      where: { userId_roleCode: { userId, roleCode: 'ADMIN' } },
      update: { status: 'APPROVED' },
      create: { userId, roleCode: 'ADMIN', status: 'APPROVED', approvedAt: new Date() },
    });
  }
  console.info('  ✓ ADMIN staff role granted to both ops accounts (direct write — no endpoint exists)');

  // Simulation people are marked through the real admin endpoint.
  await superAdmin.post('/admin/users/test-flag', { userId: customerId, isTest: true, reason: 'UAT logistics walkthrough seed' });
  await superAdmin.post('/admin/users/test-flag', { userId: driverId, isTest: true, reason: 'UAT logistics walkthrough seed' });
  console.info('  ✓ customer + driver flagged isTest');

  // ---- the network ---------------------------------------------------------
  console.info('• Network');
  const opsFull = new Client('ops (full)');
  await opsFull.login(USERS.opsFull.email, PASSWORD);

  type HubRow = {
    id: string;
    code: string;
    courierFeeMinor: number;
    isActive: boolean;
    isTest: boolean;
    latitude: number | null;
    longitude: number | null;
  };
  const hubs = await opsFull.get<HubRow[]>('/admin/logistics/hubs');
  async function ensureHub(spec: typeof HUB_A | typeof HUB_B): Promise<string> {
    const existing = hubs.find((h) => h.code === spec.code);
    if (existing) {
      console.info(`  • hub ${spec.code} already exists`);
      if (!existing.isTest) {
        await opsFull.patch(`/admin/logistics/hubs/${existing.id}`, { isTest: true });
        console.info(`  ✓ hub ${spec.code} flagged isTest via PATCH (#19)`);
      }
      // CLOSE-3: a hub created by an earlier run of this same fixture, before
      // this script carried coordinates, has them permanently null until
      // something patches them in — ensureHub already reconciles isTest the
      // same way, for the same reason (idempotent against a fixture whose
      // own shape changed since the row was first created).
      if ('latitude' in spec && existing.latitude == null) {
        await opsFull.patch(`/admin/logistics/hubs/${existing.id}`, { latitude: spec.latitude, longitude: spec.longitude });
        console.info(`  ✓ hub ${spec.code} given coordinates via PATCH (CLOSE-3)`);
      }
      return existing.id;
    }
    const made = await opsFull.post<HubRow>('/admin/logistics/hubs', spec);
    console.info(`  ✓ hub ${spec.code} created via POST admin/logistics/hubs (isTest inline, #19)`);
    return made.id;
  }
  const hubAId = await ensureHub(HUB_A);
  const hubBId = await ensureHub(HUB_B);

  // The rate goes through the SAME PATCH the Terminals screen sends — the
  // path that was defective until #19 added courierFeeMinor to the schema.
  // This is a live check of that fix: if this call fails, #19 is broken.
  for (const id of [hubAId, hubBId]) {
    await opsFull.patch(`/admin/logistics/hubs/${id}`, { courierFeeMinor: HUB_COURIER_FEE_MINOR });
  }
  console.info(`  ✓ courier rate BZ$${(HUB_COURIER_FEE_MINOR / 100).toFixed(2)} set via PATCH admin/logistics/hubs/:id (#19 fix, exercised)`);

  type RouteRow = { id: string; originHubId: string; destinationHubId: string; mode: string; isTest: boolean };
  const routes = await opsFull.get<RouteRow[]>('/admin/logistics/routes');
  const wantRoute = (o: string, d: string) =>
    routes.find((r) => r.originHubId === o && r.destinationHubId === d && r.mode === ROUTE.mode);
  for (const [o, d] of [
    [hubAId, hubBId],
    [hubBId, hubAId],
  ] as const) {
    const existing = wantRoute(o, d);
    if (existing) {
      console.info('  • route already exists');
      if (!existing.isTest) {
        await opsFull.patch(`/admin/logistics/routes/${existing.id}`, { isTest: true });
        console.info('  ✓ route flagged isTest via PATCH (#19)');
      }
      continue;
    }
    await opsFull.post<RouteRow>('/admin/logistics/routes', {
      originHubId: o,
      destinationHubId: d,
      ...ROUTE,
    });
    console.info('  ✓ route created via POST admin/logistics/routes (isTest inline, #19)');
  }

  type LaneRow = { id: string; originCity: string; destinationCity: string };
  const lanes = await opsFull.get<LaneRow[]>('/admin/logistics/courier-lanes');
  if (!lanes.some((l) => l.originCity === LANE.originCity && l.destinationCity === LANE.destinationCity)) {
    await opsFull.post('/admin/logistics/courier-lanes', LANE);
    console.info('  ✓ courier lane created via POST admin/logistics/courier-lanes (isTest via the API — the one network piece that supports it)');
  } else {
    console.info('  • courier lane already exists');
  }

  // ---- the driver ----------------------------------------------------------
  console.info('• Driver');
  const driver = new Client('driver');
  await driver.login(USERS.driver.email, PASSWORD);

  const inAYear = new Date();
  inAYear.setFullYear(inAYear.getFullYear() + 1);

  await driver.put('/driver/profile', {
    legalName: 'UAT Walkthrough Driver',
    displayName: 'UAT Driver',
    phone: '+501-600-0000',
    homeDistrict: 'BELIZE',
    licenceNumber: 'UAT-000001',
    licenceExpiry: inAYear.toISOString(),
    vehicleOwnership: 'OWNED',
    termsAccepted: true,
  });
  console.info('  ✓ driver profile upserted via PUT driver/profile');

  type VehicleRow = { id: string; licencePlate: string; approvalStatus: string };
  let vehicles = await driver.get<VehicleRow[]>('/driver/vehicles');
  if (!vehicles.some((v) => v.licencePlate === 'UAT-0001')) {
    await driver.post('/driver/vehicles', {
      type: 'VAN',
      make: 'UAT',
      model: 'Walkthrough Van',
      licencePlate: 'UAT-0001',
      registrationExpiry: inAYear.toISOString(),
      insuranceExpiry: inAYear.toISOString(),
      isPrimary: true,
    });
    vehicles = await driver.get<VehicleRow[]>('/driver/vehicles');
    console.info('  ✓ vehicle added (registration + insurance valid a year out — the pool drops expired-or-missing)');
  }
  const vehicle = vehicles.find((v) => v.licencePlate === 'UAT-0001');
  if (!vehicle) throw new Error('The UAT vehicle disappeared between POST and GET.');

  await driver.put('/driver/service-areas', { districts: ['BELIZE'] });
  console.info('  ✓ service area: BELIZE');

  // The DELIVERY_DRIVER role, through the real application + review flow.
  type MyApplication = { id: string; roleCode: string; status: string };
  const myApps = await driver.get<MyApplication[]>('/roles/applications');
  let application = myApps.find((a) => a.roleCode === 'DELIVERY_DRIVER');
  if (!application) {
    // Required before applying — DELIVERY_DRIVER cannot be applied for with
    // an unverified email. Inside this guard on purpose: on any database
    // where an application already exists (including one that predates the
    // verification gate entirely), this block — and this call — never runs.
    await ensureEmailVerified(driver, USERS.driver.email);
    // The role requires supporting documents, so one goes through the real
    // upload path: raw bytes to the API, storage key back, key on the form.
    const pdf = new TextEncoder().encode(
      '%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n' +
        '3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]>>endobj\nxref\n0 4\ntrailer<</Size 4/Root 1 0 R>>\n%%EOF\n',
    );
    const uploaded = await driver.upload<{ key?: string; storageKey?: string }>(
      '/roles/applications/DELIVERY_DRIVER/documents/upload?filename=uat-licence.pdf',
      pdf,
      'application/pdf',
    );
    const documentKey = uploaded.key ?? uploaded.storageKey;
    if (!documentKey) throw new Error(`Document upload returned no key: ${JSON.stringify(uploaded)}`);
    console.info('  ✓ supporting document uploaded via POST roles/applications/:roleCode/documents/upload');
    await driver.post('/roles/applications', {
      roleCode: 'DELIVERY_DRIVER',
      message: 'UAT logistics walkthrough seed',
      documentKeys: [documentKey],
    });
    console.info('  ✓ DELIVERY_DRIVER application submitted');
    // Re-read rather than trusting the submit response shape: the listing is
    // the contract the applicant's own screen uses.
    const refreshed = await driver.get<MyApplication[]>('/roles/applications');
    application = refreshed.find((a) => a.roleCode === 'DELIVERY_DRIVER');
    if (!application) throw new Error('The DELIVERY_DRIVER application did not appear in /roles/applications.');
  }
  if (application.status !== 'APPROVED') {
    await superAdmin.post('/admin/applications/approve', { applicationId: application.id, note: 'UAT walkthrough seed' });
    console.info('  ✓ application approved via POST admin/applications/approve');
  } else {
    console.info('  • DELIVERY_DRIVER already approved');
  }

  if (vehicle.approvalStatus !== 'APPROVED') {
    await superAdmin.post(`/admin/drivers/vehicles/${vehicle.id}/approve`, {});
    console.info('  ✓ vehicle approved via POST admin/drivers/vehicles/:id/approve');
  }

  // Simulation driver — through the real admin endpoint built for exactly this.
  type DriverDirectoryRow = { id: string; email: string };
  const directory = await superAdmin.get<DriverDirectoryRow[]>('/admin/drivers');
  const driverProfileRow = directory.find((d) => d.email === USERS.driver.email);
  if (!driverProfileRow) throw new Error('Driver profile not found in /admin/drivers.');
  await superAdmin.patch(`/admin/drivers/${driverProfileRow.id}/test-mode`, { isTest: true, reason: 'UAT walkthrough seed' });
  console.info('  ✓ driver profile flagged isTest via PATCH admin/drivers/:id/test-mode');

  await driver.patch('/driver/availability', { availability: 'ONLINE' });
  console.info('  ✓ driver ONLINE');

  // ---- the customer, funded and shipping ----------------------------------
  console.info('• Customer');
  const customer = new Client('customer');
  await customer.login(USERS.customer.email, PASSWORD);

  // Funding through the admin test-credit endpoint (the self-service flag is
  // not set in this environment, and turning env flags on is not this
  // script's business). Two grants cover the shipment comfortably.
  const CREDIT = { amountMinor: 100_000, reason: 'UAT logistics walkthrough funding' };
  await superAdmin.post('/admin/wallet/test-credit', { userId: customerId, ...CREDIT });
  console.info(`  ✓ BZ${(CREDIT.amountMinor / 100).toFixed(2)} test credit granted via POST admin/wallet/test-credit`);
  // ---- one saved address (MDF-1894) ---------------------------------------
  // Without this the account has NO saved address on a clean database, and two
  // of apps/web's local-only specs cannot run at all -- the last person to run
  // them added one by hand through this same endpoint in a private copy, which
  // means the next person hits the identical wall and rediscovers the identical
  // fix. That is how a check stops being a check.
  //
  // Nothing invented: these are the SAME sender details this script's own
  // walkthrough booking below already uses ('12 UAT Walkthrough Street',
  // Belize City, BELIZE, +501-600-0001). Idempotent BY LABEL rather than by
  // "create if the list is empty" -- a seed that adds a second "Home" on every
  // run is its own defect, and this script is run repeatedly by design.
  type SavedAddressRow = { id: string; label: string };
  const SAVED_ADDRESS_LABEL = 'Home';
  const savedAddresses = await customer.get<SavedAddressRow[]>('/addresses');
  const existingAddress = savedAddresses.find((a) => a.label === SAVED_ADDRESS_LABEL);
  if (existingAddress) {
    console.info(`  • saved address already present: "${SAVED_ADDRESS_LABEL}" (${existingAddress.id})`);
  } else {
    const created = await customer.post<SavedAddressRow>('/addresses', {
      label: SAVED_ADDRESS_LABEL,
      fullName: 'Uat Sender',
      phone: '+501-600-0001',
      addressLine1: '12 UAT Walkthrough Street',
      city: 'Belize City',
      district: 'BELIZE',
      isDefault: true,
    });
    console.info(`  ✓ saved address created via POST /addresses (${created.id})`);
  }


  // Two DISTINCT fixtures live on this account, told apart by `description`
  // rather than by status alone — a lesson from MDF-410: the walkthrough
  // lookup used to match ANY `AWAITING_PICKUP` shipment, which would have
  // silently adopted the /track fixture below as "the" walkthrough parcel
  // (or the reverse, depending on creation order) the moment both existed.
  // Both lookups are now specific on purpose; a narrow new check beside a
  // broad old one still collides.
  const WALKTHROUGH_DESCRIPTION = 'UAT walkthrough parcel';
  const TRACK_FIXTURE_DESCRIPTION = 'UAT /track fixture parcel (MDF-410, DOOR_TO_DOOR, unpaid)';

  type MineRow = {
    reference: string;
    status: string;
    description: string | null;
    recipientTrackingToken: string | null;
  };
  const mine = await customer.get<MineRow[]>('/shipping');

  // One WALKABLE parcel per run: reuse only a shipment still waiting for its
  // first-mile assignment — anything further along has been walked already,
  // so a fresh one is booked through the real quote → create(payWithWallet)
  // flow and each run leaves exactly one parcel ready to assign.
  const active = mine.find((s) => s.status === 'AWAITING_PICKUP' && s.description === WALKTHROUGH_DESCRIPTION);
  if (active) {
    console.info(`  • walkable shipment already waiting: ${active.reference} (${active.status})`);
  } else {
    const booking = {
      service: 'DOOR_TO_HUB',
      origin: {
        name: 'Uat Sender',
        phone: '+501-600-0001',
        address: '12 UAT Walkthrough Street',
        city: 'Belize City',
        district: 'BELIZE',
      },
      destination: {
        hubId: hubBId,
        name: 'Uat Recipient',
        phone: '+501-600-0002',
      },
      pieces: 1,
      description: WALKTHROUGH_DESCRIPTION,
      payWithWallet: true,
    };
    await customer.post('/shipping/quote', booking);
    const created = await customer.post<{ reference?: string }>('/shipping', booking);
    console.info(`  ✓ shipment booked and PAID via POST shipping (payWithWallet): ${created.reference ?? '(no reference returned)'}`);
  }

  // The /track/[token] public-route fixture (MDF-410): a SECOND, permanent
  // shipment on the same account, created through the same real quote →
  // create flow, never reused for and never confused with the walkthrough
  // parcel above. DOOR_TO_DOOR with both ends in the same district AND city
  // (Belize City/Belize City) hits isLocalDoorToDoor() in
  // packages/shared/src/route-planner.ts, which prices from
  // PlatformSetting.localCourierFeeTestMinor — no hub, lane or rate is
  // invented to make this fixture exist. Left UNPAID (payWithWallet
  // omitted/false) so it is never dispatched and never becomes work for a
  // real driver; isTest is derived server-side from this account (flagged
  // isTest above), never requested.
  const trackFixture = mine.find((s) => s.description === TRACK_FIXTURE_DESCRIPTION);
  if (trackFixture) {
    console.info(
      `  • /track fixture already exists: ${trackFixture.reference} (${trackFixture.status}) token=${trackFixture.recipientTrackingToken}`,
    );
  } else {
    // Establish the pricing precondition itself, through the same approved
    // admin flow the BZ$7.00 courier rate above already uses (PATCH, not a
    // direct Prisma write), rather than assuming some earlier environment
    // already configured it. Unconditional and idempotent: this is the TEST
    // rate field specifically, never read by a real (isTest:false) booking,
    // so setting it carries no risk to real pricing on any environment this
    // guarded script is allowed to touch.
    await superAdmin.patch('/admin/ops/settings', { localCourierFeeTestMinor: LOCAL_COURIER_TEST_FEE_MINOR });
    console.info(
      `  ✓ local door-to-door TEST rate set to BZ$${(LOCAL_COURIER_TEST_FEE_MINOR / 100).toFixed(2)} via PATCH admin/ops/settings ` +
        `(precondition for the /track fixture — defaults to 0 on a fresh database, which is what failed in CI)`,
    );
    const trackBooking = {
      service: 'DOOR_TO_DOOR',
      origin: {
        name: 'Uat Track Sender',
        phone: '+501-600-0003',
        address: '12 MDF-410 QA Fixture Street',
        city: 'Belize City',
        district: 'BELIZE',
      },
      destination: {
        name: 'Uat Track Recipient',
        phone: '+501-600-0004',
        address: '34 MDF-410 QA Fixture Avenue',
        city: 'Belize City',
        district: 'BELIZE',
      },
      pieces: 1,
      description: TRACK_FIXTURE_DESCRIPTION,
    };
    await customer.post('/shipping/quote', trackBooking);
    const createdTrack = await customer.post<{ reference?: string; recipientTrackingToken?: string }>(
      '/shipping',
      trackBooking,
    );
    console.info(
      `  ✓ /track fixture booked UNPAID via POST shipping (DOOR_TO_DOOR, local same-city rate): ` +
        `${createdTrack.reference ?? '(no reference returned)'} token=${createdTrack.recipientTrackingToken ?? '(no token returned)'}`,
    );
  }

  // ---- the dispatch delivery fixture (MDF-410: admin console, /dashboard/dispatch) ----
  //
  // The admin dispatch console (OrderDelivery, marketplace-delivery domain)
  // is deliberately distinct from shipping (root CLAUDE.md §6) — nothing
  // above this point touches it. Jim's contrast spec for admin dispatch
  // (#508) found its LIST route measurable but its DETAIL route
  // (/dashboard/dispatch/[id]) skipping at every width: the seeded
  // environment has zero OrderDelivery rows, because no seed script —
  // seed.ts, this file, or seed-uat-roles.ts — has ever placed a real
  // checkout order. That is the finding: this was never a missing-fixture
  // bug in an EXISTING fixture, it is a domain with no UAT coverage at all.
  //
  // Self-contained in THIS file rather than reusing seed-uat-roles.ts's
  // uat-vendor@ (also isTest:true, also VENDOR-approved): CI runs this
  // script BEFORE seed-uat-roles.ts (.github/workflows/ci.yml), so that
  // account does not exist yet when this would run. A separate, dedicated
  // vendor avoids a cross-script ordering dependency.
  console.info('• Dispatch delivery fixture');
  await ensureUser(superAdmin, USERS.dispatchVendor);
  const dispatchVendor = new Client('dispatch vendor');
  await dispatchVendor.login(USERS.dispatchVendor.email, PASSWORD);

  const vendorApps = await dispatchVendor.get<MyApplication[]>('/roles/applications');
  let vendorApplication = vendorApps.find((a) => a.roleCode === 'VENDOR');
  if (!vendorApplication) {
    // Inside the guard on purpose — same reasoning as every other
    // role-application call site in this file and in seed-uat-roles.ts.
    await ensureEmailVerified(dispatchVendor, USERS.dispatchVendor.email);
    const pdf = new TextEncoder().encode(
      '%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n' +
        '3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]>>endobj\nxref\n0 4\ntrailer<</Size 4/Root 1 0 R>>\n%%EOF\n',
    );
    const idUpload = await dispatchVendor.upload<{ key?: string; storageKey?: string }>(
      '/roles/applications/VENDOR/documents/upload?filename=uat-dispatch-vendor-id.pdf',
      pdf,
      'application/pdf',
    );
    const regUpload = await dispatchVendor.upload<{ key?: string; storageKey?: string }>(
      '/roles/applications/VENDOR/documents/upload?filename=uat-dispatch-vendor-business-registration.pdf',
      pdf,
      'application/pdf',
    );
    const idKey = idUpload.key ?? idUpload.storageKey;
    const regKey = regUpload.key ?? regUpload.storageKey;
    if (!idKey || !regKey) throw new Error(`Document upload returned no key: ${JSON.stringify({ idUpload, regUpload })}`);
    await dispatchVendor.post('/roles/applications', {
      roleCode: 'VENDOR',
      message: 'UAT dispatch delivery fixture seed (MDF-410)',
      documentKeys: [idKey, regKey],
    });
    const refreshed = await dispatchVendor.get<MyApplication[]>('/roles/applications');
    vendorApplication = refreshed.find((a) => a.roleCode === 'VENDOR');
    if (!vendorApplication) throw new Error('The dispatch vendor VENDOR application did not appear in /roles/applications.');
    console.info('  ✓ VENDOR application submitted for the dispatch fixture vendor');
  } else {
    console.info('  • dispatch fixture vendor VENDOR application already exists');
  }
  if (vendorApplication.status !== 'APPROVED') {
    await superAdmin.post('/admin/applications/approve', { applicationId: vendorApplication.id, note: 'UAT dispatch fixture seed (MDF-410)' });
    console.info('  ✓ dispatch fixture vendor VENDOR role approved');
  }

  type VendorProfileRow = { id: string; businessName: string; approvalStatus: string };
  type OwnProfileResponse = { profile: VendorProfileRow | null };
  const DISPATCH_VENDOR_NAME = 'UAT Dispatch Fixture Vendor (simulation)';
  let dispatchProfile = (await dispatchVendor.get<OwnProfileResponse>('/vendor/profile')).profile;
  if (!dispatchProfile) {
    dispatchProfile = (
      await dispatchVendor.post<OwnProfileResponse>('/vendor/profile', {
        businessName: DISPATCH_VENDOR_NAME,
        contactEmail: USERS.dispatchVendor.email,
        description: 'SYNTHETIC QA TEST DATA — exists solely to give the admin dispatch console (/dashboard/dispatch) a real delivery row to measure, per MDF-410. Never a real storefront.',
      })
    ).profile;
    console.info('  ✓ dispatch fixture storefront profile created');
  } else {
    console.info('  • dispatch fixture storefront profile already exists');
  }
  if (!dispatchProfile) throw new Error('Dispatch fixture storefront profile is still null after create.');
  if (dispatchProfile.approvalStatus === 'DRAFT' || dispatchProfile.approvalStatus === 'REJECTED') {
    await dispatchVendor.post('/vendor/profile/submit');
    dispatchProfile = (await dispatchVendor.get<OwnProfileResponse>('/vendor/profile')).profile;
    if (!dispatchProfile) throw new Error('Dispatch fixture storefront profile disappeared after submit.');
    console.info('  ✓ dispatch fixture storefront submitted for review');
  }
  if (dispatchProfile.approvalStatus === 'PENDING') {
    await superAdmin.post(`/admin/vendors/${dispatchProfile.id}/approve`, { note: 'UAT dispatch fixture seed (MDF-410)' });
    console.info('  ✓ dispatch fixture storefront approved');
  } else if (dispatchProfile.approvalStatus !== 'APPROVED') {
    throw new Error(`Unexpected dispatch fixture storefront approvalStatus "${dispatchProfile.approvalStatus}".`);
  }

  // Flagged isTest through the approved admin endpoint — idempotent on the
  // server (vendor.service.ts short-circuits when already set), the same
  // propagation point orders.service.ts reads at checkout to derive
  // Order.isTest from "the vendor being bought from".
  await superAdmin.patch(`/admin/vendors/${dispatchProfile.id}/test-mode`, { isTest: true, reason: 'UAT dispatch fixture seed (MDF-410)' });
  console.info('  ✓ dispatch fixture storefront flagged isTest (idempotent)');

  // deliveryEnabled + a flat base fee is sufficient for DeliveryPricingService
  // .quote() to resolve DELIVERY as deliverable with no district zone
  // configured (apps/api/src/delivery/delivery.pricing.ts) — no delivery zone
  // or courier lane fabricated to make this exist.
  await dispatchVendor.patch('/vendor/settings', { deliveryEnabled: true, baseDeliveryFeeMinor: 500 });
  console.info('  ✓ dispatch fixture vendor settings: deliveryEnabled, BZ$5.00 base fee');

  // A new storefront defaults to CLOSED (vendor.service.ts create()) —
  // correct for a real vendor who has not opened yet, but checkout refuses
  // "currently closed" for any store in that state regardless of isTest.
  // Opened through the same approved PATCH /vendor/profile an owner uses.
  await dispatchVendor.patch('/vendor/profile', { storeStatus: 'OPEN' });
  console.info('  ✓ dispatch fixture storefront set to OPEN (idempotent)');

  type CategoryNode = { id: string; slug: string; children: CategoryNode[] };
  function findCategoryBySlug(nodes: CategoryNode[], slug: string): CategoryNode | null {
    for (const n of nodes) {
      if (n.slug === slug) return n;
      const found = findCategoryBySlug(n.children, slug);
      if (found) return found;
    }
    return null;
  }
  const categoryTree = await new Client('preflight').get<CategoryNode[]>('/marketplace/categories');
  const electronicsCategory = findCategoryBySlug(categoryTree, 'electronics');

  type ProductRow = { id: string; sku: string };
  let dispatchProductId: string | null = null;
  if (!electronicsCategory) {
    console.info('  ⚠ MDF-410: no "electronics" category found — skipping the dispatch fixture product (and the order that depends on it).');
  } else {
    const DISPATCH_PRODUCT_SKU = 'UATDISPATCH-1';
    const existingProducts = await dispatchVendor.get<ProductRow[]>('/vendor/products');
    const existingProduct = existingProducts.find((p) => p.sku === DISPATCH_PRODUCT_SKU);
    if (existingProduct) {
      dispatchProductId = existingProduct.id;
      console.info('  • dispatch fixture product already exists');
    } else {
      const created = await dispatchVendor.post<ProductRow>('/vendor/products', {
        title: 'UAT Dispatch Fixture Widget (simulation)',
        sku: DISPATCH_PRODUCT_SKU,
        categoryId: electronicsCategory.id,
        priceMinor: 1000,
        description: 'SYNTHETIC QA TEST DATA — exists solely so a real checkout order can be placed for the admin dispatch fixture (MDF-410). Not for sale.',
      });
      dispatchProductId = created.id;
      console.info('  ✓ dispatch fixture product created via POST vendor/products');
    }
  }

  if (dispatchProductId) {
    // One order per environment, never re-placed: checking for an existing
    // order against this vendor (by its distinctive businessName) rather
    // than re-running checkout, which would otherwise create a fresh
    // OrderDelivery on every seed run.
    type MyOrderRow = { id: string; vendors: string[] };
    type OrderDetail = { vendorOrders: Array<{ delivery: { id: string } | null }> };
    const myOrders = await customer.get<MyOrderRow[]>('/orders');
    const existingOrder = myOrders.find((o) => o.vendors.includes(DISPATCH_VENDOR_NAME));
    if (existingOrder) {
      const detail = await customer.get<OrderDetail>(`/orders/${existingOrder.id}`);
      const deliveryId = detail.vendorOrders.find((vo) => vo.delivery)?.delivery?.id;
      console.info(
        `  • dispatch fixture delivery order already exists: order=${existingOrder.id} delivery=${deliveryId ?? '(not found)'}`,
      );
    } else {
      await customer.post('/cart/items', { productId: dispatchProductId, quantity: 1 });
      const placed = await customer.post<{ orderNumber?: string } & OrderDetail>('/checkout', {
        vendors: [{ vendorProfileId: dispatchProfile.id, deliveryMethod: 'DELIVERY' }],
        deliveryAddress: {
          fullName: 'Uat Dispatch Recipient',
          phone: '+501-600-0005',
          addressLine1: '56 MDF-410 QA Fixture Road',
          city: 'Belize City',
          district: 'BELIZE',
        },
        // Unpaid, same reasoning as the /track shipment fixture above: this
        // never has to become settled, real work. isTest:true (derived from
        // the vendor, never requested) already keeps it off any real
        // driver's pool regardless — see driver.service.ts's two-way
        // isTest/isTestDelivery check.
        payWithWallet: false,
      });
      const deliveryId = placed.vendorOrders.find((vo) => vo.delivery)?.delivery?.id;
      console.info(
        `  ✓ dispatch fixture delivery order placed UNPAID via POST checkout: ${placed.orderNumber ?? '(no order number returned)'} ` +
          `delivery=${deliveryId ?? '(not found)'} (reachable from /dashboard/dispatch as an OrderDelivery row)`,
      );
    }
  }

  console.info('\nUAT walkthrough environment ready.');
  console.info(`  admin (full):    ${USERS.opsFull.email}`);
  console.info(`  admin (limited): ${USERS.opsLimited.email}  ← no logistics.verify, on purpose`);
  console.info(`  customer:        ${USERS.customer.email}`);
  console.info(`  driver:          ${USERS.driver.email}`);
  console.info('  (all passwords: the UAT_SEED_PASSWORD env var, or the script default)');
}

main()
  .catch((err) => {
    console.error('UAT seed failed:', isFailure(err) ? `${err.status} ${err.message} ${JSON.stringify(err.body)}` : err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
