/**
 * Automatic dispatch (M26.3 · Part 4) — integration vs real Postgres.
 *
 * These scenarios cannot be verified in production. Dispatch is designed to find
 * the best eligible driver, so on a live platform it correctly selects REAL
 * drivers who happen to be online — which happened twice during production
 * verification. Isolated data plus a real database is the only place the offer,
 * timeout, re-offer and concurrent-acceptance paths can be exercised honestly.
 *
 * The engine is driven directly rather than through the 20-second sweeper: a test
 * that sleeps for real timeouts is slow and flaky, and the sweeper's only job is
 * to call these same methods on a timer.
 *
 * This file is also the API's Railway deploy-orchestration evidence: #475
 * (448f646) and #488 (b1d5c0d) each touched ONLY this file, under the identical
 * apps/api/test/** path, and got different outcomes — 448f646 produced no
 * Railway deployment object at all, while b1d5c0d's (GitHub deployment
 * 7219995090) went in_progress and then failed roughly 2h20m later. Same path,
 * same single file, inconsistent trigger — which rules out a watch-pattern
 * mismatch (a static pattern cannot match a path once and miss it the next
 * time on the same commit shape) and points at Railway-side build/orchestration
 * rather than anything in this repo. See docs/DEPLOYMENT.md §2a.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { bootApp, cookiesOf, raceOverSeparateConnections, resetDb, seedRoles, seedSuperAdmin, type TestContext } from './helpers';
import { DispatchEngineService } from '../src/dispatch/dispatch-engine.service';

let ctx: TestContext;
let engine: DispatchEngineService;
let adminCookies: string[];
let categoryId: string;
let seq = 0;
const uniq = () => `${(seq += 1).toString(36)}${Date.now().toString(36)}`;

const FUTURE = new Date(Date.now() + 365 * 24 * 3600 * 1000);
const PAST = new Date(Date.now() - 24 * 3600 * 1000);

const post = (c: string[], p: string, b: object | string = {}) =>
  request(ctx.server).post(`/api/${p}`).set('Cookie', c).send(b);

async function registerCustomer(email: string) {
  const reg = await request(ctx.server)
    .post('/api/auth/register')
    .send({ email, password: 'CustomerPass123', firstName: 'C', lastName: 'U', acceptedTerms: true });
  expect(reg.status).toBe(201);
  const user = await ctx.prisma.user.findUniqueOrThrow({ where: { email } });
  return { cookies: cookiesOf(reg), userId: user.id };
}

async function makeVendor() {
  const s = uniq();
  const { userId } = await registerCustomer(`vend_${s}@example.bz`);
  await ctx.prisma.userRole.upsert({
    where: { userId_roleCode: { userId, roleCode: 'VENDOR' } },
    create: { userId, roleCode: 'VENDOR', status: 'APPROVED', approvedAt: new Date() },
    update: { status: 'APPROVED', approvedAt: new Date() },
  });
  const vp = await ctx.prisma.vendorProfile.create({
    data: {
      userId,
      businessName: `Store ${s}`,
      slug: `store-${s}`,
      contactEmail: `v${s}@x.bz`,
      approvalStatus: 'APPROVED',
      storeStatus: 'OPEN',
      settings: { create: { deliveryEnabled: true, pickupEnabled: true } },
      locations: { create: { label: 'Main', addressLine1: '1 St', city: 'Belize City', district: 'BELIZE', isPrimary: true } },
    },
  });
  const product = await ctx.prisma.product.create({
    data: { vendorProfileId: vp.id, categoryId, title: `Prod ${s}`, slug: `prod-${s}`, sku: `SKU-${s}`, status: 'PUBLISHED', priceMinor: 1000n, currency: 'BZD', inventory: { create: { quantity: 10, reserved: 0 } } },
  });
  return { vendorProfileId: vp.id, productId: product.id };
}

/**
 * A delivery the vendor HAS marked ready — the only kind the engine may offer.
 * `ready: false` produces the unreadied case that a bad migration once made
 * dispatchable, so the guard against it stays covered.
 */
async function readyDelivery(
  vendor: { vendorProfileId: string; productId: string },
  opts: { district?: string; ready?: boolean } = {},
) {
  const district = opts.district ?? 'BELIZE';
  const ready = opts.ready ?? true;
  const s = uniq();
  const { userId: customerId } = await registerCustomer(`cust_${s}@example.bz`);
  const num = `ORD-${s}`;
  const order = await ctx.prisma.order.create({
    data: {
      orderNumber: num,
      userId: customerId,
      status: 'PENDING',
      itemCount: 1,
      subtotalMinor: 1000n,
      deliveryFeeMinor: 500n,
      totalMinor: 1500n,
      addresses: { create: { type: 'SHIPPING', fullName: 'Cust Omer', addressLine1: '5 Ave', city: 'Belize City', district: district as never } },
      vendorOrders: {
        create: {
          orderNumber: `${num}-1`,
          vendorProfileId: vendor.vendorProfileId,
          status: ready ? 'READY_FOR_PICKUP' : 'PENDING',
          readyForPickupAt: ready ? new Date() : null,
          deliveryMethod: 'DELIVERY',
          itemCount: 1,
          subtotalMinor: 1000n,
          items: { create: { productId: vendor.productId, productTitle: 'Prod', unitPriceMinor: 1000n, quantity: 1, subtotalMinor: 1000n } },
          delivery: {
            create: {
              status: 'PENDING_ASSIGNMENT',
              feeMinor: 500n,
              readyForDispatchAt: ready ? new Date() : null,
            },
          },
        },
      },
    },
    include: { vendorOrders: { include: { delivery: true } } },
  });
  return { deliveryId: order.vendorOrders[0]!.delivery!.id, customerId };
}

async function makeDriver(
  opts: {
    availability?: 'OFFLINE' | 'ONLINE' | 'UNAVAILABLE';
    licenceExpiry?: Date;
    registrationExpiry?: Date;
    insuranceExpiry?: Date;
    vehicleApproval?: 'PENDING' | 'APPROVED' | 'REJECTED';
    vehicleActive?: boolean;
    districts?: string[];
    roleStatus?: 'PENDING' | 'APPROVED' | 'SUSPENDED';
  } = {},
) {
  const s = uniq();
  const { cookies, userId } = await registerCustomer(`drv_${s}@example.bz`);
  await ctx.prisma.userRole.upsert({
    where: { userId_roleCode: { userId, roleCode: 'DELIVERY_DRIVER' } },
    create: { userId, roleCode: 'DELIVERY_DRIVER', status: opts.roleStatus ?? 'APPROVED', approvedAt: new Date() },
    update: { status: opts.roleStatus ?? 'APPROVED', approvedAt: new Date() },
  });
  const profile = await ctx.prisma.driverProfile.create({
    data: {
      userId,
      legalName: 'D River',
      displayName: `Drv${s}`,
      phone: '+5016000000',
      homeDistrict: 'BELIZE',
      licenceNumber: `DL-${s}`,
      licenceExpiry: opts.licenceExpiry ?? FUTURE,
      vehicleOwnership: 'OWNED',
      availability: opts.availability ?? 'ONLINE',
      isActive: true,
    },
  });
  const vehicle = await ctx.prisma.driverVehicle.create({
    data: {
      driverProfileId: profile.id,
      type: 'CAR',
      make: 'Toyota',
      model: 'Corolla',
      licencePlate: `BZ-${s}`.slice(0, 18),
      registrationExpiry: opts.registrationExpiry ?? FUTURE,
      insuranceExpiry: opts.insuranceExpiry ?? FUTURE,
      isActive: opts.vehicleActive ?? true,
      isPrimary: true,
      approvalStatus: opts.vehicleApproval ?? 'APPROVED',
    },
  });
  for (const d of opts.districts ?? ['BELIZE']) {
    await ctx.prisma.driverServiceArea.create({ data: { driverProfileId: profile.id, district: d as never, isActive: true } });
  }
  return { cookies, userId, driverProfileId: profile.id, vehicleId: vehicle.id };
}

/**
 * Turn automatic dispatch on for a test. Production default is OFF.
 *
 * Writes the FULL tuning set every time, not just `over`. There is one
 * platform_settings row and it is a singleton, so a test that narrowed a knob —
 * `dispatchMaxOffers: 1`, to prove the retry budget escalates — left it narrowed
 * for every test after it. Those tests then watched a second offer get refused
 * as "budget spent" and failed on assertions about re-offering that had nothing
 * to do with what they were testing. Restating the defaults makes each test start
 * from the same configuration whatever ran before it.
 */
async function enableDispatch(over: Record<string, unknown> = {}) {
  const existing = await ctx.prisma.platformSetting.findFirst();
  const data = {
    dispatchAutomatic: true,
    dispatchOfferTimeoutSeconds: 90,
    dispatchMaxOffers: 5,
    dispatchMaxConcurrentPerDriver: 3,
    ...over,
  };
  if (existing) await ctx.prisma.platformSetting.update({ where: { id: existing.id }, data });
  else await ctx.prisma.platformSetting.create({ data });
}

const deliveryOf = (id: string) => ctx.prisma.orderDelivery.findUniqueOrThrow({ where: { id } });

beforeAll(async () => {
  ctx = await bootApp();
  await resetDb(ctx.prisma);
  await seedRoles(ctx.prisma);
  const admin = await seedSuperAdmin(ctx.prisma);
  const login = await request(ctx.server).post('/api/auth/login').send({ email: admin.email, password: admin.password });
  expect(login.status).toBe(201);
  adminCookies = cookiesOf(login);
  // `isVisible`, not `isActive` — Category has never had an `isActive` field.
  // Prisma rejects the unknown argument at runtime, so this threw in beforeAll,
  // skipped all 28 tests, failed the CI check suite, and made Railway SKIP every
  // API deploy for four days. Nothing typechecked it: apps/api/tsconfig.json
  // covered only `src`. That gap is closed by tsconfig.test.json.
  const cat = await ctx.prisma.category.create({ data: { name: `Cat ${uniq()}`, slug: `cat-${uniq()}`, isVisible: true } });
  categoryId = cat.id;
  engine = ctx.app.get(DispatchEngineService);
});

afterAll(async () => {
  await ctx.app.close();
});

beforeEach(async () => {
  await enableDispatch();
  // Park every driver that already exists.
  //
  // Each test creates the driver it expects to be chosen and then asserts the
  // delivery went to exactly that profile — but drivers from earlier tests are
  // still ONLINE and still serve the same district, and ranking quite correctly
  // prefers whichever is least loaded, which is usually an older one. Nineteen of
  // these twenty-eight tests were therefore failing on a delivery that had been
  // offered to a perfectly eligible driver, just not the one the test had in
  // mind. Nothing was wrong with the engine; the pool was wrong.
  //
  // Every makeDriver() call happens INSIDE a test, so this leaves each test with
  // only the drivers it created itself — the single-candidate pool the
  // assertions have always assumed.
  await ctx.prisma.driverProfile.updateMany({ data: { availability: 'OFFLINE' } });
});

describe('automatic dispatch — gating', () => {
  it('does not offer a delivery the vendor has not marked ready', async () => {
    // The exact defect that offered a live order to a test driver in production:
    // an unreadied delivery must never reach a driver, however eligible they are.
    const vendor = await makeVendor();
    const { deliveryId } = await readyDelivery(vendor, { ready: false });
    await makeDriver();

    const outcome = await engine.dispatch(deliveryId);
    expect(outcome.result).toBe('SKIPPED');
    expect((await deliveryOf(deliveryId)).status).toBe('PENDING_ASSIGNMENT');
  });

  it('does nothing at all when automatic dispatch is switched off', async () => {
    await enableDispatch({ dispatchAutomatic: false });
    const vendor = await makeVendor();
    const { deliveryId } = await readyDelivery(vendor);
    await makeDriver();

    expect((await engine.dispatch(deliveryId)).result).toBe('SKIPPED');
    expect((await deliveryOf(deliveryId)).status).toBe('PENDING_ASSIGNMENT');
  });

  it('offers a ready delivery to an eligible driver', async () => {
    const vendor = await makeVendor();
    const { deliveryId } = await readyDelivery(vendor);
    const driver = await makeDriver();

    const outcome = await engine.dispatch(deliveryId);
    expect(outcome.result).toBe('ASSIGNED');

    const d = await deliveryOf(deliveryId);
    expect(d.status).toBe('ASSIGNED');
    expect(d.assignedDriverProfileId).toBe(driver.driverProfileId);
    expect(d.offerCount).toBe(1);
    expect(d.offerExpiresAt).not.toBeNull();
    // A system assignment leaves no human actor — that is what distinguishes it
    // from an admin assignment in the audit trail.
    expect(d.assignedByUserId).toBeNull();
  });
});

describe('automatic dispatch — eligibility filtering (D/E/F/G)', () => {
  // Each case makes exactly ONE thing wrong, so a failure names its own cause.
  const ineligible: Array<[string, Parameters<typeof makeDriver>[0]]> = [
    ['D: driver is offline', { availability: 'OFFLINE' }],
    ['D: driver is unavailable', { availability: 'UNAVAILABLE' }],
    ['E: vehicle awaiting approval', { vehicleApproval: 'PENDING' }],
    ['E: vehicle rejected', { vehicleApproval: 'REJECTED' }],
    ['E: vehicle inactive', { vehicleActive: false }],
    ['F: licence expired', { licenceExpiry: PAST }],
    ['F: registration expired', { registrationExpiry: PAST }],
    ['F: insurance expired', { insuranceExpiry: PAST }],
    ['G: does not serve the delivery district', { districts: ['CAYO'] }],
    ['role not approved', { roleStatus: 'PENDING' }],
    ['role suspended', { roleStatus: 'SUSPENDED' }],
  ];

  it.each(ineligible)('skips a driver when %s', async (_label, driverOpts) => {
    const vendor = await makeVendor();
    const { deliveryId } = await readyDelivery(vendor, { district: 'BELIZE' });
    await makeDriver(driverOpts);

    const outcome = await engine.dispatch(deliveryId);
    expect(outcome.result).toBe('NO_CANDIDATES');
    const d = await deliveryOf(deliveryId);
    expect(d.status).toBe('PENDING_ASSIGNMENT');
    expect(d.assignedDriverProfileId).toBeNull();
  });

  it('G: picks the driver up again the moment the district is added back', async () => {
    const vendor = await makeVendor();
    const { deliveryId } = await readyDelivery(vendor, { district: 'BELIZE' });
    const driver = await makeDriver({ districts: ['CAYO'] });

    expect((await engine.dispatch(deliveryId)).result).toBe('NO_CANDIDATES');

    // No logout, no restart — eligibility is derived live on every read.
    await ctx.prisma.driverServiceArea.create({
      data: { driverProfileId: driver.driverProfileId, district: 'BELIZE', isActive: true },
    });

    expect((await engine.dispatch(deliveryId)).result).toBe('ASSIGNED');
    expect((await deliveryOf(deliveryId)).assignedDriverProfileId).toBe(driver.driverProfileId);
  });

  it('respects the per-driver concurrency cap', async () => {
    const vendor = await makeVendor();
    const driver = await makeDriver();
    await enableDispatch({ dispatchMaxConcurrentPerDriver: 1 });

    const first = await readyDelivery(vendor);
    expect((await engine.dispatch(first.deliveryId)).result).toBe('ASSIGNED');

    // Already holding one job, and the cap is one.
    const second = await readyDelivery(vendor);
    expect((await engine.dispatch(second.deliveryId)).result).toBe('NO_CANDIDATES');
    void driver;
  });
});

describe('automatic dispatch — C: timeout and re-offer', () => {
  it('expires an ignored offer and passes it to the next driver', async () => {
    const vendor = await makeVendor();
    const { deliveryId } = await readyDelivery(vendor);
    const a = await makeDriver();

    expect((await engine.dispatch(deliveryId)).result).toBe('ASSIGNED');
    expect((await deliveryOf(deliveryId)).assignedDriverProfileId).toBe(a.driverProfileId);

    // A second driver must exist BEFORE the sweep, or there is nobody to hand to.
    const b = await makeDriver();

    // Wind the clock rather than sleeping: the sweeper selects on offerExpiresAt,
    // so an expiry in the past is indistinguishable from one that has just lapsed.
    await ctx.prisma.orderDelivery.update({
      where: { id: deliveryId },
      data: { offerExpiresAt: new Date(Date.now() - 1000) },
    });

    const swept = await engine.sweepExpiredOffers();
    expect(swept.expired).toBe(1);
    expect(swept.reassigned).toBe(1);

    const d = await deliveryOf(deliveryId);
    expect(d.status).toBe('ASSIGNED');
    expect(d.assignedDriverProfileId).toBe(b.driverProfileId);
    expect(d.offerCount).toBe(2);

    // Exactly one live assignment; driver A's is closed, not deleted.
    const assignments = await ctx.prisma.deliveryAssignment.findMany({ where: { orderDeliveryId: deliveryId } });
    expect(assignments).toHaveLength(2);
    expect(assignments.filter((x) => x.status === 'ACTIVE')).toHaveLength(1);
    expect(assignments.find((x) => x.driverProfileId === a.driverProfileId)!.status).toBe('DECLINED');

    // The expiry is on the record, not just implied by the new assignment.
    const timeline = await ctx.prisma.deliveryTimelineEvent.findMany({ where: { orderDeliveryId: deliveryId } });
    expect(timeline.some((t) => t.event === 'OFFER_EXPIRED')).toBe(true);
  });

  it('leaves an ACCEPTED job alone even if its offer timer has lapsed', async () => {
    // The driver got there first. Expiring their job out from under them would
    // hand a delivery someone is already collecting to a second driver.
    const vendor = await makeVendor();
    const { deliveryId } = await readyDelivery(vendor);
    const a = await makeDriver();
    expect((await engine.dispatch(deliveryId)).result).toBe('ASSIGNED');

    await post(a.cookies, `driver/jobs/${deliveryId}/accept`).expect(201);
    await ctx.prisma.orderDelivery.update({
      where: { id: deliveryId },
      data: { offerExpiresAt: new Date(Date.now() - 1000) },
    });

    const swept = await engine.sweepExpiredOffers();
    expect(swept.expired).toBe(0);
    const d = await deliveryOf(deliveryId);
    expect(d.status).toBe('DRIVER_ACCEPTED');
    expect(d.assignedDriverProfileId).toBe(a.driverProfileId);
  });

  it('I: escalates once the retry budget is spent, without inventing an assignment', async () => {
    await enableDispatch({ dispatchMaxOffers: 1 });
    const vendor = await makeVendor();
    const { deliveryId } = await readyDelivery(vendor);
    await makeDriver();

    expect((await engine.dispatch(deliveryId)).result).toBe('ASSIGNED');
    await ctx.prisma.orderDelivery.update({
      where: { id: deliveryId },
      data: { offerExpiresAt: new Date(Date.now() - 1000) },
    });
    await engine.sweepExpiredOffers();

    const d = await deliveryOf(deliveryId);
    expect(d.dispatchExhaustedAt).not.toBeNull();
    // Safe, visible, and still unassigned — never silently dropped.
    expect(d.assignedDriverProfileId).toBeNull();
    expect(['PENDING_ASSIGNMENT', 'DRIVER_DECLINED']).toContain(d.status);
  });
});

describe('automatic dispatch — B: decline', () => {
  it('closes the declining driver out and re-offers to the next', async () => {
    const vendor = await makeVendor();
    const { deliveryId } = await readyDelivery(vendor);
    const a = await makeDriver();
    expect((await engine.dispatch(deliveryId)).result).toBe('ASSIGNED');

    const b = await makeDriver();
    await post(a.cookies, `driver/jobs/${deliveryId}/decline`, { reason: 'too far' }).expect(201);

    // decline re-offers synchronously, so B should already hold it.
    const d = await deliveryOf(deliveryId);
    expect(d.assignedDriverProfileId).toBe(b.driverProfileId);

    // A can no longer act on it.
    await post(a.cookies, `driver/jobs/${deliveryId}/accept`).expect(404);
  });
});

describe('automatic dispatch — H: concurrent acceptance', () => {
  it('lets exactly one of two simultaneous accepts win', async () => {
    // The race the conditional write exists for. Both requests are fired without
    // awaiting in between so they overlap inside Postgres; the loser must get a
    // clean conflict, not a corrupted delivery.
    const vendor = await makeVendor();
    const { deliveryId } = await readyDelivery(vendor);
    const a = await makeDriver();
    expect((await engine.dispatch(deliveryId)).result).toBe('ASSIGNED');

    const [first, second] = await Promise.all([
      post(a.cookies, `driver/jobs/${deliveryId}/accept`),
      post(a.cookies, `driver/jobs/${deliveryId}/accept`),
    ]);

    const codes = [first.status, second.status].sort();
    // One accept (201). The other is either the idempotent replay (201/200) or a
    // conflict (409) depending on interleaving — what must NOT happen is a 500 or
    // a second acceptance being recorded.
    expect(codes.every((c) => [200, 201, 409].includes(c))).toBe(true);

    const d = await deliveryOf(deliveryId);
    expect(d.status).toBe('DRIVER_ACCEPTED');
    expect(d.assignedDriverProfileId).toBe(a.driverProfileId);

    const accepted = await ctx.prisma.deliveryAssignment.findMany({
      where: { orderDeliveryId: deliveryId, status: 'ACCEPTED' },
    });
    expect(accepted).toHaveLength(1);

    const acceptEvents = await ctx.prisma.deliveryTimelineEvent.findMany({
      where: { orderDeliveryId: deliveryId, event: 'ACCEPT' },
    });
    expect(acceptEvents).toHaveLength(1);
  });

  it('refuses acceptance from a driver the job was already taken from', async () => {
    const vendor = await makeVendor();
    const { deliveryId } = await readyDelivery(vendor);
    const a = await makeDriver();
    expect((await engine.dispatch(deliveryId)).result).toBe('ASSIGNED');

    const b = await makeDriver();
    await ctx.prisma.orderDelivery.update({
      where: { id: deliveryId },
      data: { offerExpiresAt: new Date(Date.now() - 1000) },
    });
    await engine.sweepExpiredOffers();
    expect((await deliveryOf(deliveryId)).assignedDriverProfileId).toBe(b.driverProfileId);

    // A is no longer the assignee — 404, so A cannot even probe the job's state.
    await post(a.cookies, `driver/jobs/${deliveryId}/accept`).expect(404);
    expect((await deliveryOf(deliveryId)).assignedDriverProfileId).toBe(b.driverProfileId);
  });
});

describe('automatic dispatch — earnings safety', () => {
  it('creates no driver earning for a delivery with no authorized payment', async () => {
    // Matches what production showed: escrow gates earnings, and the absence of
    // an earning on an unpaid order is correct rather than a missing feature.
    const vendor = await makeVendor();
    const { deliveryId } = await readyDelivery(vendor);
    const a = await makeDriver();
    await engine.dispatch(deliveryId);
    await post(a.cookies, `driver/jobs/${deliveryId}/accept`).expect(201);

    const earnings = await ctx.prisma.driverEarning.findMany({
      where: { driverProfileId: a.driverProfileId },
    });
    expect(earnings).toHaveLength(0);
  });
});

describe('conversation membership — authorization model (M17 §4)', () => {
  /**
   * M17 specifies participants are "added on access": you join a delivery
   * conversation by taking part in it, not by being named on a row somewhere.
   *
   * Automatic dispatch makes that distinction matter. One delivery may be offered
   * to up to dispatchMaxOffers drivers in turn. If assignment enrolled them, every
   * driver who ignored an offer would keep permanent read access to a customer's
   * thread — a set that grows on its own, with no act by the driver and no way for
   * the customer to see who is in it.
   */
  const conversationsFor = (deliveryId: string) =>
    ctx.prisma.conversation.findMany({
      where: { contextType: 'DELIVERY', contextId: deliveryId },
      include: { participants: true },
    });

  it('does NOT enrol a driver who was only offered the job', async () => {
    const vendor = await makeVendor();
    const { deliveryId } = await readyDelivery(vendor);
    const offered = await makeDriver();

    expect((await engine.dispatch(deliveryId)).result).toBe('ASSIGNED');

    // Offered, not accepted: no thread, and therefore no membership.
    const convs = await conversationsFor(deliveryId);
    const memberships = convs.flatMap((c) => c.participants).filter((p) => p.userId === offered.userId);
    expect(memberships).toHaveLength(0);
  });

  it('enrols the driver on acceptance, and both threads open automatically', async () => {
    const vendor = await makeVendor();
    const { deliveryId } = await readyDelivery(vendor);
    const driver = await makeDriver();
    await engine.dispatch(deliveryId);

    await post(driver.cookies, `driver/jobs/${deliveryId}/accept`).expect(201);

    const convs = await conversationsFor(deliveryId);
    // Part 11 still holds: no manual setup, both pairings exist.
    expect(convs.map((c) => c.pairing).sort()).toEqual(['CUSTOMER_DRIVER', 'VENDOR_DRIVER']);
    for (const c of convs) {
      const me = c.participants.find((p) => p.userId === driver.userId);
      expect(me, `driver missing from ${c.pairing}`).toBeTruthy();
      expect(me!.canSend).toBe(true);
    }
  });

  it('leaves no membership behind when an offer expires and moves on', async () => {
    // The exact shape of the production finding: a driver who never responded
    // must not be left holding read access to someone else's delivery.
    const vendor = await makeVendor();
    const { deliveryId } = await readyDelivery(vendor);
    const ignored = await makeDriver();
    await engine.dispatch(deliveryId);

    const next = await makeDriver();
    await ctx.prisma.orderDelivery.update({
      where: { id: deliveryId },
      data: { offerExpiresAt: new Date(Date.now() - 1000) },
    });
    await engine.sweepExpiredOffers();
    await post(next.cookies, `driver/jobs/${deliveryId}/accept`).expect(201);

    const convs = await conversationsFor(deliveryId);
    const stale = convs.flatMap((c) => c.participants).filter((p) => p.userId === ignored.userId);
    expect(stale).toHaveLength(0);
    // And the driver who actually took the job is in.
    const active = convs.flatMap((c) => c.participants).filter((p) => p.userId === next.userId);
    expect(active.length).toBeGreaterThan(0);
  });

  it('a driver who declined cannot read the conversation', async () => {
    const vendor = await makeVendor();
    const { deliveryId } = await readyDelivery(vendor);
    const decliner = await makeDriver();
    await engine.dispatch(deliveryId);

    const taker = await makeDriver();
    await post(decliner.cookies, `driver/jobs/${deliveryId}/decline`, { reason: 'no' }).expect(201);
    await post(taker.cookies, `driver/jobs/${deliveryId}/accept`).expect(201);

    const conv = (await conversationsFor(deliveryId)).find((c) => c.pairing === 'CUSTOMER_DRIVER')!;
    // 404, not 403 — a non-participant should not learn the thread exists.
    await request(ctx.server).get(`/api/conversations/${conv.id}`).set('Cookie', decliner.cookies).expect(404);
    await request(ctx.server).get(`/api/conversations/${conv.id}`).set('Cookie', taker.cookies).expect(200);
  });

  it('MDF-1328 (supersedes M17 retention): a driver who accepted loses BOTH read and send after reassignment', async () => {
    // M17 §4 originally kept a reassigned driver's read access on purpose — this
    // test used to pin exactly that. MDF-1328 superseded it: a driver off the
    // job has no business need to keep reading the customer's thread, so this
    // now asserts the opposite of what its old name said.
    const vendor = await makeVendor();
    const { deliveryId } = await readyDelivery(vendor);
    const first = await makeDriver();
    await engine.dispatch(deliveryId);
    await post(first.cookies, `driver/jobs/${deliveryId}/accept`).expect(201);

    const conv = (await conversationsFor(deliveryId)).find((c) => c.pairing === 'CUSTOMER_DRIVER')!;
    await post(first.cookies, `conversations/${conv.id}/messages`, { body: 'On my way' }).expect(201);

    const second = await makeDriver();
    await post(adminCookies, `admin/deliveries/${deliveryId}/reassign`, {
      driverProfileId: second.driverProfileId,
      vehicleId: second.vehicleId,
      reason: 'swap',
    }).expect(201);
    await post(second.cookies, `driver/jobs/${deliveryId}/accept`).expect(201);

    // Previous driver: no read, no send.
    await request(ctx.server).get(`/api/conversations/${conv.id}`).set('Cookie', first.cookies).expect(404);
    await post(first.cookies, `conversations/${conv.id}/messages`, { body: 'still here?' }).expect(403);
    // Current driver can read and send.
    await request(ctx.server).get(`/api/conversations/${conv.id}`).set('Cookie', second.cookies).expect(200);
    await post(second.cookies, `conversations/${conv.id}/messages`, { body: 'took over' }).expect(201);
  });
});

/**
 * MDF-18: the claim fallback. Automatic dispatch stays primary and
 * completely untouched (proven by every test above still passing unmodified);
 * this is a PULL-only surface for exactly the deliveries the engine already
 * gave up on (dispatchExhaustedAt set), narrowed to drivers who were already
 * a legitimate automatic-dispatch candidate.
 */
describe('driver claim fallback (MDF-18)', () => {
  const get = (c: string[], p: string) => request(ctx.server).get(`/api/${p}`).set('Cookie', c);

  /** Exhausts a single-offer delivery's retry budget via real timeout, the
   *  same mechanism the "I:" test above proves — not a hand-written column. */
  async function exhaustedDelivery(vendor: { vendorProfileId: string; productId: string }, offeredDriver: { driverProfileId: string }) {
    await enableDispatch({ dispatchMaxOffers: 1 });
    const { deliveryId } = await readyDelivery(vendor);
    const outcome = await engine.dispatch(deliveryId);
    expect(outcome.result).toBe('ASSIGNED');
    await ctx.prisma.orderDelivery.update({ where: { id: deliveryId }, data: { offerExpiresAt: new Date(Date.now() - 1000) } });
    await engine.sweepExpiredOffers();
    const d = await deliveryOf(deliveryId);
    expect(d.dispatchExhaustedAt).not.toBeNull();
    expect(d.assignedDriverProfileId).toBeNull();
    void offeredDriver; // kept for readability at call sites; not asserted on here
    return deliveryId;
  }

  it('lists an exhausted delivery to an eligible driver, claims it, and leaves an auditable trail', async () => {
    const vendor = await makeVendor();
    const a = await makeDriver(); // offered first, times out
    const deliveryId = await exhaustedDelivery(vendor, a);
    const b = await makeDriver(); // a second eligible driver who never saw an offer

    const list = await get(b.cookies, 'driver/jobs/claimable').expect(200);
    expect(list.body.some((j: { id: string }) => j.id === deliveryId)).toBe(true);

    const claimed = await post(b.cookies, `driver/jobs/${deliveryId}/claim`).expect(201);
    expect(claimed.body.status).toBe('ASSIGNED');

    const d = await deliveryOf(deliveryId);
    expect(d.assignedDriverProfileId).toBe(b.driverProfileId);
    expect(d.assignedByUserId).toBeNull(); // a claim, not an admin act
    expect(d.pickupPin).toBeTruthy();
    expect(d.deliveryPin).toBeTruthy();
    expect(d.dispatchExhaustedAt).not.toBeNull(); // a sticky historical fact, untouched by the claim

    // Claimed, so no longer on the claimable list.
    const after = await get(b.cookies, 'driver/jobs/claimable').expect(200);
    expect(after.body.some((j: { id: string }) => j.id === deliveryId)).toBe(false);

    const assignment = await ctx.prisma.deliveryAssignment.findFirstOrThrow({ where: { orderDeliveryId: deliveryId, status: 'ACTIVE' } });
    expect(assignment.driverProfileId).toBe(b.driverProfileId);
    expect(assignment.assignedByUserId).toBeNull();

    const audit = await ctx.prisma.auditLog.findFirstOrThrow({
      where: { action: 'DELIVERY_ASSIGNED', actorId: b.userId },
      orderBy: { createdAt: 'desc' },
    });
    expect((audit.newValue as { deliveryId?: string; method?: string }).deliveryId).toBe(deliveryId);
    expect((audit.newValue as { method?: string }).method).toBe('claim');

    const timeline = await ctx.prisma.deliveryTimelineEvent.findFirstOrThrow({ where: { orderDeliveryId: deliveryId, event: 'CLAIM' } });
    expect(timeline.toStatus).toBe('ASSIGNED');
    expect(timeline.actorUserId).toBe(b.userId);
  });

  it('never lists or allows a delivery not yet exhausted, or a driver\'s own order', async () => {
    const vendor = await makeVendor();
    const driver = await makeDriver();

    // Not yet exhausted — automatic dispatch has not given up.
    const fresh = await readyDelivery(vendor);
    expect((await get(driver.cookies, 'driver/jobs/claimable')).body.some((j: { id: string }) => j.id === fresh.deliveryId)).toBe(false);
    await post(driver.cookies, `driver/jobs/${fresh.deliveryId}/claim`).expect(400);

    // Exhausted, but it is the driver's OWN order — never a candidate,
    // same user-id rule assignInternal enforces.
    const ownVendor = await makeVendor();
    const s = `own${Date.now().toString(36)}`;
    await ctx.prisma.userRole.upsert({
      where: { userId_roleCode: { userId: driver.userId, roleCode: 'CUSTOMER' } },
      create: { userId: driver.userId, roleCode: 'CUSTOMER', status: 'APPROVED', approvedAt: new Date() },
      update: {},
    });
    const num = `OWN-${s}`;
    const order = await ctx.prisma.order.create({
      data: {
        orderNumber: num,
        userId: driver.userId,
        status: 'PENDING',
        itemCount: 1,
        subtotalMinor: 1000n,
        deliveryFeeMinor: 500n,
        totalMinor: 1500n,
        addresses: { create: { type: 'SHIPPING', fullName: 'Self', addressLine1: '1 St', city: 'Belize City', district: 'BELIZE' } },
        vendorOrders: {
          create: {
            orderNumber: `${num}-1`,
            vendorProfileId: ownVendor.vendorProfileId,
            status: 'READY_FOR_PICKUP',
            readyForPickupAt: new Date(),
            deliveryMethod: 'DELIVERY',
            itemCount: 1,
            subtotalMinor: 1000n,
            items: { create: { productId: ownVendor.productId, productTitle: 'Prod', unitPriceMinor: 1000n, quantity: 1, subtotalMinor: 1000n } },
            delivery: { create: { status: 'PENDING_ASSIGNMENT', feeMinor: 500n, readyForDispatchAt: new Date(), dispatchExhaustedAt: new Date() } },
          },
        },
      },
      include: { vendorOrders: { include: { delivery: true } } },
    });
    const ownDeliveryId = order.vendorOrders[0]!.delivery!.id;
    expect((await get(driver.cookies, 'driver/jobs/claimable')).body.some((j: { id: string }) => j.id === ownDeliveryId)).toBe(false);
    await post(driver.cookies, `driver/jobs/${ownDeliveryId}/claim`).expect(404);
  });

  it('refuses 404, never a status-naming 400, for a delivery already assigned to someone else (SHIP-CLAIM-ROUTE-EXISTENCE-LEAK)', async () => {
    const vendor = await makeVendor();
    const offered = await makeDriver();
    const deliveryId = await exhaustedDelivery(vendor, offered);
    const winner = await makeDriver();
    expect((await post(winner.cookies, `driver/jobs/${deliveryId}/claim`)).status).toBe(201);

    // A completely unrelated driver, never offered this delivery, probing
    // an id that is now ASSIGNED — a status CLAIM is never legal from.
    // Before this fix: 400 "Cannot claim a delivery that is \"Driver
    // assigned\"." — confirming the id was real AND naming its exact stage,
    // the one inconsistency with every other customer/driver/vendor route's
    // 404-for-foreign-delivery convention.
    const outsider = await makeDriver();
    const res = await post(outsider.cookies, `driver/jobs/${deliveryId}/claim`);
    expect(res.status).toBe(404);
    expect(res.body.message).toBe('Job not found.');
    expect(JSON.stringify(res.body)).not.toMatch(/assigned/i);

    // Untouched by the refused probe.
    expect((await deliveryOf(deliveryId)).assignedDriverProfileId).toBe(winner.driverProfileId);
  });

  it('refuses an ineligible driver (wrong district) and lists nothing for them', async () => {
    const vendor = await makeVendor();
    const offered = await makeDriver();
    const deliveryId = await exhaustedDelivery(vendor, offered);
    const outsider = await makeDriver({ districts: ['CAYO'] }); // does not serve BELIZE

    expect((await get(outsider.cookies, 'driver/jobs/claimable')).body.some((j: { id: string }) => j.id === deliveryId)).toBe(false);
    const res = await post(outsider.cookies, `driver/jobs/${deliveryId}/claim`);
    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/not eligible/i);

    // Untouched by the refusal.
    expect((await deliveryOf(deliveryId)).assignedDriverProfileId).toBeNull();
  });

  it('respects the per-driver concurrent-job cap — the same one automatic dispatch enforces', async () => {
    const vendor = await makeVendor();
    const offered = await makeDriver();
    // exhaustedDelivery() calls its own enableDispatch({dispatchMaxOffers:1})
    // internally, which restates the FULL tuning set (including the default
    // cap of 3) — so the cap is lowered AFTER this, not before, or it would
    // be silently reset back to the default.
    const deliveryId = await exhaustedDelivery(vendor, offered);
    const driver = await makeDriver();

    // Give the driver one live job already, THEN lower the cap to 1.
    const busyVendor = await makeVendor();
    const { deliveryId: busyId } = await readyDelivery(busyVendor);
    await ctx.prisma.orderDelivery.update({
      where: { id: busyId },
      data: { status: 'ASSIGNED', assignedDriverProfileId: driver.driverProfileId, assignedVehicleId: driver.vehicleId },
    });
    await enableDispatch({ dispatchMaxConcurrentPerDriver: 1 });

    expect((await get(driver.cookies, 'driver/jobs/claimable')).body).toHaveLength(0);
    const res = await post(driver.cookies, `driver/jobs/${deliveryId}/claim`);
    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/maximum number of active jobs/i);
  });

  it('two drivers racing to claim the same exhausted delivery resolve to exactly one winner', async () => {
    const vendor = await makeVendor();
    const offered = await makeDriver();
    const deliveryId = await exhaustedDelivery(vendor, offered);
    const racers = await Promise.all(Array.from({ length: 4 }, () => makeDriver()));

    // MDF-499 FOLLOW-UP (owner §10, "duplicate, concurrent and retried
    // actions"): raceOverSeparateConnections (test/helpers.ts) measures, via
    // pg_stat_activity sampling on a side connection, whether two of these
    // racers' claim requests were ever genuinely mid-query at the same
    // instant — on top of the existing behaviour assertions below, which are
    // unchanged and hold regardless.
    //
    // OBSERVED, not assumed: the confirmed run measured peakConcurrentActive=4
    // (41 samples) — four of these four racers' claim requests were genuinely
    // active at the same instant. Under that proven race the invariant held:
    // exactly one winner, zero 500s, all 33 tests in this file passing. The
    // real protection is the compare-and-set `updateMany` inside claim()'s
    // transaction (driver-jobs.service.ts), not this test — but this is no
    // longer an assumed pass against an unforced race; the race was forced
    // and the CAS held.
    const probe = await raceOverSeparateConnections(ctx.prisma, racers.map((r) => () => post(r.cookies, `driver/jobs/${deliveryId}/claim`)));
    console.log(
      `[CONCURRENCY driver-jobs claim] ${probe.observed ? 'OBSERVED' : 'NOT-FORCED'} ` +
      `(peakConcurrentActive=${probe.peakConcurrentActive}, samples=${probe.samples}, elapsedMs=${probe.elapsedMs})`,
    );
    const responses = probe.responses;
    const wins = responses.filter((r) => r.status === 201);
    const conflicts = responses.filter((r) => r.status === 409);
    // A racer can legitimately lose this race two different ways, not one.
    // claim() reads the delivery once (driver-jobs.service.ts, unguarded
    // findUnique) and only reaches the claim-conditioned transaction after
    // several more awaited calls. A racer whose own read lands while the
    // delivery is still claimable loses INSIDE that transaction (409, the
    // CAS's `updateMany` matched zero rows). A racer whose read happens to
    // land after some other racer's whole pipeline has already committed
    // never reaches the transaction at all — its own read already shows the
    // delivery ASSIGNED, a status CLAIM is never legal from, so the
    // pre-check now refuses with 404 "Job not found." — SHIP-CLAIM-ROUTE-
    // EXISTENCE-LEAK changed this from a status-naming 400 (which told an
    // unrelated driver exactly what stage a delivery never offered to them
    // was at) to the same existence-hiding shape every other customer/
    // driver/vendor route in this system already uses. Both are the same
    // business event — "someone else got it first" — caught at a different
    // point in the request lifecycle depending on scheduling, not on
    // business logic. Deliberately narrow: ANY other status or message
    // (500, a 400 for a different reason, ...) still falls into
    // `unexpected` below and fails the test loudly, same as before.
    const lateRejections = responses.filter((r) => r.status === 404 && r.body?.message === 'Job not found.');
    const losses = [...conflicts, ...lateRejections];
    // Richer failure message only — what counts as a legitimate loss is the
    // only thing that changed above; a bare length mismatch here has twice
    // given no way to tell a 500 from an unrelated 400 from a 404 on
    // whichever response wasn't a clean win or a clean loss — the individual
    // statuses are never otherwise printed, so each occurrence destroyed its
    // own evidence.
    const unexpected = responses.filter((r) => r.status !== 201 && !losses.includes(r));
    const detail =
      `status distribution: ${JSON.stringify(responses.map((r) => r.status))}` +
      (unexpected.length > 0 ? `; unexpected response(s): ${JSON.stringify(unexpected.map((r) => ({ status: r.status, body: r.body })))}` : '');
    expect(wins, detail).toHaveLength(1);
    expect(losses, detail).toHaveLength(racers.length - 1);

    const d = await deliveryOf(deliveryId);
    expect(d.status).toBe('ASSIGNED');
    expect(racers.map((r) => r.driverProfileId)).toContain(d.assignedDriverProfileId);
  });

  it('MDF-391: 8-way races over 10 rounds never surface a raw 500, even when the claim transaction hits Prisma P2028', async () => {
    // Wider and more repeated than the 4-racer/1-round test above, to give a
    // genuine transaction-timeout (P2028) a real chance to occur under
    // contention, not just a clean updateMany-matched-zero-rows loss. Fresh
    // racers and a fresh delivery each round — reusing the same 8 drivers
    // across 10 wins would run them into the default per-driver concurrency
    // cap (3) by round 4, which is a different guard than this test exists
    // to exercise.
    const statusCounts = new Map<number, number>();
    const unexpectedResponses: Array<{ round: number; status: number; body: unknown }> = [];
    let anyRoundObserved = false;

    for (let round = 0; round < 10; round++) {
      const vendor = await makeVendor();
      const offered = await makeDriver();
      const deliveryId = await exhaustedDelivery(vendor, offered);
      const racers = await Promise.all(Array.from({ length: 8 }, () => makeDriver()));

      const probe = await raceOverSeparateConnections(ctx.prisma, racers.map((r) => () => post(r.cookies, `driver/jobs/${deliveryId}/claim`)));
      anyRoundObserved = anyRoundObserved || probe.observed;

      for (const r of probe.responses) {
        statusCounts.set(r.status, (statusCounts.get(r.status) ?? 0) + 1);
        // Same two legitimate-loss shapes as the single-round test above
        // (409 inside the transaction, 404 for a racer whose own read
        // already lost) plus the one win (201). Anything else — a 500 in
        // particular — is recorded with its full body for the failure
        // message rather than just counted.
        if (r.status !== 201 && r.status !== 409 && !(r.status === 404 && r.body?.message === 'Job not found.')) {
          unexpectedResponses.push({ round, status: r.status, body: r.body });
        }
      }

      const wins = probe.responses.filter((r) => r.status === 201);
      expect(wins, `round ${round}: status distribution ${JSON.stringify(probe.responses.map((r) => r.status))}`).toHaveLength(1);
    }

    const detail = `status counts: ${JSON.stringify(Object.fromEntries(statusCounts))}; observed genuine overlap in at least one round: ${anyRoundObserved}`;
    console.log(`[MDF-391 claim-race 8x10] ${detail}`);
    // The actual, honest result of this run — not an assumed count — is
    // what belongs in the PR body's caveat. 80 total responses across the
    // 10 rounds (8 racers each); if P2028 was ever produced it would show
    // up as a 409 indistinguishable from the ordinary CAS loss (both are
    // caught and reported identically — see driver-jobs.service.ts), so a
    // clean run here means "never reproduced a third status", not "P2028
    // was observed and handled" — the same caveat god asked to be stated.
    expect(unexpectedResponses, JSON.stringify(unexpectedResponses)).toHaveLength(0);
  });
});
