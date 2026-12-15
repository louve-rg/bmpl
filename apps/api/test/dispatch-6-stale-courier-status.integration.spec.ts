/**
 * DISPATCH-6 — a staff/terminal handoff permanently burns driver capacity.
 *
 * `ShipmentService.completeLeg()`'s conditional `updateMany` set `status`,
 * `completedAt`, `handoffVerifiedAt`/`handoffVerificationStatus` and
 * `handoffReceivedByName` — and never touched `courierStatus` or
 * `driverQueuePosition`. The DRIVER path compensated: `completeHandoff()`
 * (`shipment-driver.service.ts`) called `completeLeg()` and then did a SECOND,
 * unconditional write setting `courierStatus: 'DELIVERED'` and
 * `driverQueuePosition: null`. Only the driver path did that. A courier-kind
 * leg (FIRST_MILE/LAST_MILE/DIRECT) completed through
 * `admin/logistics/legs/:id/handoff` or `terminal/legs/:id/handoff` — staff
 * receiving the parcel at a counter, not the driver tapping "done" in the app
 * — kept whatever `courierStatus` it held a moment before completion
 * (typically `ARRIVING`) forever.
 *
 * `ShipmentDispatchService.rankFor`, `DriverService.activeJobCount` and
 * `DriverService.eligibleDriversForDistrict` all grouped/counted on
 * `courierStatus` with no filter on the leg's own `status` — so a COMPLETED
 * leg with a stale `ARRIVING` counted as live load indefinitely. Default
 * `dispatchMaxConcurrentPerDriver` is 3: three staff/terminal handoffs and a
 * real driver was never offered work again, silently, with no way back
 * through the API either (`flagException`/`resolveException` both refuse a
 * COMPLETED leg).
 *
 * Two independent invariants, matching the two changes that fix this:
 *  (1) a COMPLETED leg carrying a stale ARRIVING courierStatus must not
 *      consume capacity — proven directly against the load queries,
 *      independent of how the staleness arose.
 *  (2) a staff/terminal handoff must leave the driver immediately offerable
 *      again — proven end-to-end through the real admin handoff route.
 *
 * (3), folded into the same PR rather than a follow-up card: the same
 * unguarded `courierStatus` grouping, one layer up, in
 * `DriverJobFeedService.counts()` — the driver app's own tab badges. Not a
 * dispatch/eligibility gate, but the same half-fix the owner's "no partial
 * features" rule exists for: after (1) and (2), the driver's own app would
 * still have told them they had a job they could never find.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { bootApp, cookiesOf, resetDb, seedRoles, seedSuperAdmin, type TestContext } from './helpers';
import { ShipmentDispatchService } from '../src/shipping/shipment-dispatch.service';
import { DriverService } from '../src/driver/driver.service';

let ctx: TestContext;
let dispatch: ShipmentDispatchService;
let drivers: DriverService;
let admin: string[];
let seq = 0;
const uniq = () => `${(seq += 1).toString(36)}${Date.now().toString(36)}`;
const FUTURE = new Date(Date.now() + 365 * 24 * 3600 * 1000);

const post = (c: string[], p: string, b: object = {}) => request(ctx.server).post(`/api/${p}`).set('Cookie', c).send(b);
const patch = (c: string[], p: string, b: object = {}) => request(ctx.server).patch(`/api/${p}`).set('Cookie', c).send(b);
const get = (c: string[], p: string) => request(ctx.server).get(`/api/${p}`).set('Cookie', c);

/** Logs in as the user behind a driver profile — every registration here uses the same fixed password. */
async function cookiesForDriver(driverProfileId: string): Promise<string[]> {
  const { userId } = await ctx.prisma.driverProfile.findUniqueOrThrow({ where: { id: driverProfileId }, select: { userId: true } });
  const { email } = await ctx.prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { email: true } });
  return cookiesOf(await request(ctx.server).post('/api/auth/login').send({ email, password: 'CustomerPass123' }));
}

async function registerCustomer(email: string) {
  const reg = await request(ctx.server)
    .post('/api/auth/register')
    .send({ email, password: 'CustomerPass123', firstName: 'C', lastName: 'U', acceptedTerms: true });
  expect(reg.status).toBe(201);
  const user = await ctx.prisma.user.findUniqueOrThrow({ where: { email } });
  return { cookies: cookiesOf(reg), userId: user.id };
}

async function fund(userId: string, amountMinor: number) {
  const r = await post(admin, 'admin/wallet/test-credit', { userId, amountMinor, reason: 'DISPATCH-6 fixture' });
  expect(r.status).toBe(201);
}

async function fundedCustomer() {
  const { cookies, userId } = await registerCustomer(`cust_${uniq()}@example.com`);
  await fund(userId, 100_000);
  return { cookies, userId };
}

/** Matches shipment-dispatch-starvation.integration.spec.ts's own helper. */
async function makeDriver(district: string) {
  const { userId } = await registerCustomer(`drv_${uniq()}@example.com`);
  await ctx.prisma.userRole.upsert({
    where: { userId_roleCode: { userId, roleCode: 'DELIVERY_DRIVER' } },
    create: { userId, roleCode: 'DELIVERY_DRIVER', status: 'APPROVED', approvedAt: new Date() },
    update: { status: 'APPROVED', approvedAt: new Date() },
  });
  const s = uniq();
  const profile = await ctx.prisma.driverProfile.create({
    data: {
      userId, legalName: 'On Line', displayName: `Drv${s}`, phone: '+5016000099',
      homeDistrict: district as never, licenceNumber: `DL-${s}`, licenceExpiry: FUTURE,
      vehicleOwnership: 'OWNED', availability: 'ONLINE', isActive: true,
    },
  });
  await ctx.prisma.driverVehicle.create({
    data: {
      driverProfileId: profile.id, type: 'CAR', make: 'Toyota', model: 'Corolla',
      licencePlate: `BZ-${s}`.slice(0, 18), registrationExpiry: FUTURE, insuranceExpiry: FUTURE,
      isActive: true, isPrimary: true, approvalStatus: 'APPROVED',
    },
  });
  await ctx.prisma.driverServiceArea.create({ data: { driverProfileId: profile.id, district: district as never, isActive: true } });
  return { driverProfileId: profile.id };
}

async function setDispatch(maxConcurrentPerDriver: number) {
  const row = await ctx.prisma.platformSetting.findFirst();
  const data = { dispatchAutomatic: true, dispatchOfferTimeoutSeconds: 90, dispatchMaxOffers: 3, dispatchMaxConcurrentPerDriver: maxConcurrentPerDriver };
  if (row) await ctx.prisma.platformSetting.update({ where: { id: row.id }, data });
  else await ctx.prisma.platformSetting.create({ data });
}

/** DIRECT leg, door-to-door, both ends in the same district/city — no hub network needed. */
async function bookDirect(cookies: string[], district: string, city: string): Promise<string> {
  const r = await post(cookies, 'shipping', {
    service: 'DOOR_TO_DOOR',
    origin: { district, city, address: '1 Front St', name: 'S', phone: '501-222-3333' },
    destination: { district, city, address: '2 Front St', name: 'R', phone: '501-444-5555' },
    description: 'Documents', pieces: 1, payWithWallet: true,
  });
  expect(r.status).toBe(201);
  return r.body.id as string;
}

/**
 * A completed leg carrying exactly the stale shape a buggy staff/terminal
 * handoff used to leave: shipment-side `status` COMPLETED, but
 * `courierStatus` still whatever it held a moment before (ARRIVING).
 * Written directly — this invariant must hold regardless of which code path
 * produced the staleness.
 */
async function makeStaleCompletedLeg(driverProfileId: string) {
  const s = uniq();
  const shipment = await ctx.prisma.shipment.create({
    data: { reference: `S6-${s}`, service: 'DOOR_TO_DOOR', status: 'DELIVERED', description: 'One box', pieces: 1 },
  });
  return ctx.prisma.shipmentLeg.create({
    data: {
      shipmentId: shipment.id, sequence: 1, kind: 'DIRECT', mode: 'LAND', status: 'COMPLETED',
      assignedDriverProfileId: driverProfileId, courierStatus: 'ARRIVING', completedAt: new Date(),
      handoffVerificationStatus: 'VERIFIED',
    },
  });
}

async function pickupPinFor(legId: string) {
  return (await ctx.prisma.shipmentLeg.findUniqueOrThrow({ where: { id: legId }, select: { pickupPin: true } })).pickupPin;
}

/** Drives a courier leg up to the moment a staff/terminal counter would receive it — short of
 *  the driver's own handoff, which the test calls through the admin route instead. */
async function driveToArriving(cookies: string[], legId: string) {
  expect((await post(cookies, `driver/shipping-jobs/${legId}/accept`)).status).toBe(201);
  const pin = await pickupPinFor(legId);
  expect((await post(cookies, `driver/shipping-jobs/${legId}/pickup`, pin ? { pin } : {})).status).toBe(201);
  expect((await post(cookies, `driver/shipping-jobs/${legId}/in-transit`)).status).toBe(201);
  expect((await post(cookies, `driver/shipping-jobs/${legId}/arriving`)).status).toBe(201);
}

beforeAll(async () => {
  ctx = await bootApp();
  await resetDb(ctx.prisma);
  await seedRoles(ctx.prisma);
  const a = await seedSuperAdmin(ctx.prisma);
  admin = cookiesOf(await request(ctx.server).post('/api/auth/login').send({ email: a.email, password: a.password }));
  await patch(admin, 'admin/ops/settings', { localCourierFeeMinor: 1500, localCourierFeeTestMinor: 1500, localCourierMinutes: 60 });
  dispatch = ctx.app.get(ShipmentDispatchService);
  drivers = ctx.app.get(DriverService);
});

afterAll(async () => {
  await ctx.app.close();
});

describe('DISPATCH-6 (1): a COMPLETED leg with a stale courierStatus must not count as load', () => {
  it('DriverService.activeJobCount ignores legs whose own status already reached COMPLETED', async () => {
    const { driverProfileId } = await makeDriver('ORANGE_WALK');
    // Three — more than the default dispatchMaxConcurrentPerDriver (3) would
    // ever let a real driver carry — so this can only read 0 if the
    // terminal-status guard is doing the excluding, not a coincidence of count.
    await makeStaleCompletedLeg(driverProfileId);
    await makeStaleCompletedLeg(driverProfileId);
    await makeStaleCompletedLeg(driverProfileId);

    expect(await drivers.activeJobCount(driverProfileId)).toBe(0);
  });

  it('DriverService.eligibleDriversForDistrict reports activeJobs: 0 for the same driver', async () => {
    const district = 'TOLEDO';
    const { driverProfileId } = await makeDriver(district);
    await makeStaleCompletedLeg(driverProfileId);
    await makeStaleCompletedLeg(driverProfileId);

    const pool = await drivers.eligibleDriversForDistrict(district, {});
    const found = pool.find((d) => d.driverProfileId === driverProfileId);
    expect(found).toBeDefined();
    expect(found!.activeJobs).toBe(0);
  });

  it('ShipmentDispatchService offers a new leg to a driver whose only history is stale COMPLETED legs', async () => {
    await setDispatch(1); // the strictest possible cap — one miscounted stale leg would already block this
    const district = 'STANN_CREEK';
    const { driverProfileId } = await makeDriver(district);
    await makeStaleCompletedLeg(driverProfileId);
    await makeStaleCompletedLeg(driverProfileId);
    await makeStaleCompletedLeg(driverProfileId);

    const { cookies } = await fundedCustomer();
    const shipmentId = await bookDirect(cookies, district, 'Orange Walk Town');
    const leg = await ctx.prisma.shipmentLeg.findFirstOrThrow({ where: { shipmentId } });
    await dispatch.dispatchLeg(leg.id);

    const after = await ctx.prisma.shipmentLeg.findUniqueOrThrow({ where: { id: leg.id } });
    expect(after.assignedDriverProfileId).toBe(driverProfileId);
  });
});

describe('DISPATCH-6 (2): a staff/terminal handoff leaves the driver immediately offerable again', () => {
  it('admin/logistics/legs/:id/handoff clears courierStatus and driverQueuePosition, not just status', async () => {
    await setDispatch(3);
    const district = 'CAYO';
    const { driverProfileId } = await makeDriver(district);
    const { cookies: customerCookies } = await fundedCustomer();
    const shipmentId = await bookDirect(customerCookies, district, 'San Ignacio');
    const leg = await ctx.prisma.shipmentLeg.findFirstOrThrow({ where: { shipmentId } });

    await dispatch.dispatchLeg(leg.id);
    const offered = await ctx.prisma.shipmentLeg.findUniqueOrThrow({ where: { id: leg.id } });
    expect(offered.assignedDriverProfileId).toBe(driverProfileId);

    const driverUserId = await ctx.prisma.driverProfile
      .findUniqueOrThrow({ where: { id: driverProfileId }, select: { userId: true } })
      .then((p) => p.userId);
    const driverLogin = await ctx.prisma.user.findUniqueOrThrow({ where: { id: driverUserId }, select: { email: true } });
    const driverCookies = cookiesOf(
      await request(ctx.server).post('/api/auth/login').send({ email: driverLogin.email, password: 'CustomerPass123' }),
    );
    await driveToArriving(driverCookies, leg.id);

    // Still live load right up to the handoff — otherwise this test would
    // pass for a reason that has nothing to do with the fix under test.
    expect(await drivers.activeJobCount(driverProfileId)).toBeGreaterThanOrEqual(1);
    const arriving = await ctx.prisma.shipmentLeg.findUniqueOrThrow({ where: { id: leg.id } });
    expect(arriving.courierStatus).toBe('ARRIVING');

    const pin = (await ctx.prisma.shipmentLeg.findUniqueOrThrow({ where: { id: leg.id }, select: { handoffPin: true } })).handoffPin!;
    // `presentedByAssignedCourier: true` — Oscar's handoff-desk UI shape
    // (TERM-7): staff never learn the driver's user id, so the identity the
    // PIN check verifies against is DERIVED server-side from the leg's own
    // `assignedDriverProfileId`, not from the submitting admin's own id.
    const handoff = await post(admin, `admin/logistics/legs/${leg.id}/handoff`, {
      pin, receivedByName: 'Counter staff', presentedByAssignedCourier: true,
    });
    expect(handoff.status).toBe(201);

    const after = await ctx.prisma.shipmentLeg.findUniqueOrThrow({ where: { id: leg.id } });
    expect(after.status).toBe('COMPLETED');
    expect(after.courierStatus).toBe('DELIVERED');
    expect(after.driverQueuePosition).toBeNull();
    expect(await drivers.activeJobCount(driverProfileId)).toBe(0);
  });
});

describe('DISPATCH-6 (3): the driver\'s own tab badge must not show a phantom job either', () => {
  /**
   * MDF-1718: `makeStaleCompletedLeg` above leaves the shipment's
   * `customerUserId` null. `DriverJobFeedService.counts()`'s own
   * `notOwnLeg()` filter (`{ shipment: { customerUserId: { not: userId } } }`)
   * already excludes a row with a null `customerUserId` on ordinary SQL
   * NULL semantics (`NULL <> 'x'` is never true), regardless of what the
   * terminal-status guard this test exists to prove does. Proved by
   * deletion: stubbing out the `status: notIn TERMINAL_LEG_STATUSES` guard
   * in `counts()` left this exact test passing — it was never exercising
   * the guard at all. A real shipment always carries a `customerUserId`
   * (nulled only by an account deletion, via `onDelete: SetNull`), so this
   * local fixture sets one — the shared `makeStaleCompletedLeg` helper is
   * untouched; DISPATCH-6 (1)/(2) above use it against different services
   * with no such filter, and stay exactly as they were.
   */
  async function makeStaleCompletedLegForRealCustomer(driverProfileId: string, customerUserId: string) {
    const s = uniq();
    const shipment = await ctx.prisma.shipment.create({
      data: {
        reference: `S6R-${s}`, service: 'DOOR_TO_DOOR', status: 'DELIVERED',
        description: 'One box', pieces: 1, customerUserId,
      },
    });
    return ctx.prisma.shipmentLeg.create({
      data: {
        shipmentId: shipment.id, sequence: 1, kind: 'DIRECT', mode: 'LAND', status: 'COMPLETED',
        assignedDriverProfileId: driverProfileId, courierStatus: 'ARRIVING', completedAt: new Date(),
        handoffVerificationStatus: 'VERIFIED',
      },
    });
  }

  it('GET driver/jobs/counts ignores a COMPLETED leg with a stale courierStatus (same root cause, one layer up in the UI)', async () => {
    const { driverProfileId } = await makeDriver('BELIZE');
    const { userId: customerUserId } = await fundedCustomer();
    await makeStaleCompletedLegForRealCustomer(driverProfileId, customerUserId);
    await makeStaleCompletedLegForRealCustomer(driverProfileId, customerUserId);
    await makeStaleCompletedLegForRealCustomer(driverProfileId, customerUserId);
    const driverCookies = await cookiesForDriver(driverProfileId);

    const res = await get(driverCookies, 'driver/jobs/counts');
    expect(res.status).toBe(200);
    // ARRIVING maps to the 'active' tab (driverViewForStatus) — a stale
    // ARRIVING on a leg whose own status is already COMPLETED must not
    // land there, or the driver's app tells them they still have a job
    // they can never find.
    expect(res.body.active).toBe(0);
  });
});

describe('MDF-1721: the Active list must agree with the Active count, not just the reverse', () => {
  /**
   * `makeStaleCompletedLeg` above leaves the shipment's `customerUserId`
   * null, so every query through `notOwnLeg()` (`{ shipment: { customerUserId:
   * { not: userId } } }`) already excludes that row on its own — SQL's
   * `<> value` is never true against NULL, so the row never reaches the
   * terminal-status guard this card is actually about. That made DISPATCH-6
   * (3)'s `counts().active === 0` assertion pass for the wrong reason: a
   * real shipment always carries a `customerUserId` (nulled only by an
   * account deletion, via `onDelete: SetNull`), so this fixture needs one
   * to mean what its test claims. Reported separately rather than changed
   * here — `makeStaleCompletedLeg` is shared by DISPATCH-6 (1)/(2), which
   * query different services with no such filter, and are unaffected.
   */
  async function makeStaleCompletedLegForRealCustomer(driverProfileId: string, customerUserId: string) {
    const s = uniq();
    const shipment = await ctx.prisma.shipment.create({
      data: {
        reference: `S1721-${s}`, service: 'DOOR_TO_DOOR', status: 'DELIVERED',
        description: 'One box', pieces: 1, customerUserId,
      },
    });
    return ctx.prisma.shipmentLeg.create({
      data: {
        shipmentId: shipment.id, sequence: 1, kind: 'DIRECT', mode: 'LAND', status: 'COMPLETED',
        assignedDriverProfileId: driverProfileId, courierStatus: 'ARRIVING', completedAt: new Date(),
        handoffVerificationStatus: 'VERIFIED',
      },
    });
  }

  it('GET driver/jobs?scope=active excludes a COMPLETED leg with a stale ARRIVING courierStatus, matching driver/jobs/counts', async () => {
    const { driverProfileId } = await makeDriver('BELIZE');
    const { userId: customerUserId } = await fundedCustomer();
    await makeStaleCompletedLegForRealCustomer(driverProfileId, customerUserId);
    const driverCookies = await cookiesForDriver(driverProfileId);

    const counts = await get(driverCookies, 'driver/jobs/counts');
    expect(counts.status).toBe(200);
    expect(counts.body.active).toBe(0);

    // DISPATCH-6 (3) above already proved the count side (with a fixture that,
    // as the comment above explains, happened to pass for an unrelated
    // reason). This is the side nobody ever checked with a row the
    // terminal-status guard actually sees: the badge says 0, but the list
    // itself has no equivalent guard (`legScope`'s 'active' case filters on
    // courierStatus alone) — so the same stale row shows up under the Active
    // tab the driver actually opens. A finished leg with a stale
    // courierStatus is not "active work"; the list must refuse it exactly
    // like the count does.
    const activeTab = await get(driverCookies, 'driver/jobs?scope=active');
    expect(activeTab.status).toBe(200);
    expect(activeTab.body).toHaveLength(0);
  });
});

describe('MDF-1722: the completed badge must be able to read above zero for a real completion', () => {
  /**
   * `makeStaleCompletedLeg` above leaves the shipment's `customerUserId`
   * null, so `notOwnLeg()` (`{ shipment: { customerUserId: { not: userId } } }`)
   * already excludes the row via plain SQL NULL semantics, whatever
   * `counts()`'s own courierStatus/status guard does. A real shipment
   * always carries a `customerUserId` (nulled only by an account deletion,
   * via `onDelete: SetNull`), so this fixture needs one to actually reach
   * the guard under test here.
   */
  async function makeCleanlyCompletedLegForRealCustomer(driverProfileId: string, customerUserId: string) {
    const s = uniq();
    const shipment = await ctx.prisma.shipment.create({
      data: {
        reference: `S1722-${s}`, service: 'DOOR_TO_DOOR', status: 'DELIVERED',
        description: 'One box', pieces: 1, customerUserId,
      },
    });
    // The shape `ShipmentService.completeLeg` always writes together for a
    // non-LINE_HAUL leg: `status: COMPLETED` and `courierStatus: DELIVERED`
    // land in the SAME conditional update, so a genuinely finished leg
    // never has one without the other.
    return ctx.prisma.shipmentLeg.create({
      data: {
        shipmentId: shipment.id, sequence: 1, kind: 'DIRECT', mode: 'LAND', status: 'COMPLETED',
        assignedDriverProfileId: driverProfileId, courierStatus: 'DELIVERED', completedAt: new Date(),
        handoffVerificationStatus: 'VERIFIED',
      },
    });
  }

  it('GET driver/jobs/counts reports a genuinely completed leg under completed, not silently as zero', async () => {
    const { driverProfileId } = await makeDriver('CAYO');
    const { userId: customerUserId } = await fundedCustomer();
    await makeCleanlyCompletedLegForRealCustomer(driverProfileId, customerUserId);
    const driverCookies = await cookiesForDriver(driverProfileId);

    const res = await get(driverCookies, 'driver/jobs/counts');
    expect(res.status).toBe(200);
    // Before the fix: the single `status: notIn TERMINAL` guard sat outside
    // the courierStatus split and excluded this row too, so `completed`
    // read 0 for a leg that had, in fact, completed.
    expect(res.body.completed).toBe(1);
    // The DISPATCH-6 (3) guard must still hold: this is not a reversion of
    // that fix, just a narrowing of which rows it actually applies to.
    expect(res.body.active).toBe(0);
  });
});

describe('MDF-1074 (feed classification): a flagged shipment leg must actually appear in the tab its own count badge says it is in', () => {
  it('GET driver/jobs?scope=active includes a flagged courier leg, matching driver/jobs/counts\' own active figure — legScope had drifted from deliveryScope (MDF-927), which already includes EXCEPTION', async () => {
    await setDispatch(3);
    const district = 'COROZAL';
    const { driverProfileId } = await makeDriver(district);
    const { cookies: customerCookies } = await fundedCustomer();
    const shipmentId = await bookDirect(customerCookies, district, 'Corozal Town');
    const leg = await ctx.prisma.shipmentLeg.findFirstOrThrow({ where: { shipmentId } });
    await dispatch.dispatchLeg(leg.id);

    const driverCookies = await cookiesForDriver(driverProfileId);
    expect((await post(driverCookies, `driver/shipping-jobs/${leg.id}/accept`)).status).toBe(201);

    const flagged = await post(admin, `admin/logistics/legs/${leg.id}/exception`, { reason: 'Road washed out; vehicle cannot pass.' });
    expect(flagged.status).toBe(201);
    const row = await ctx.prisma.shipmentLeg.findUniqueOrThrow({ where: { id: leg.id } });
    expect(row.courierStatus).toBe('EXCEPTION');

    const counts = await get(driverCookies, 'driver/jobs/counts');
    expect(counts.status).toBe(200);
    expect(counts.body.active).toBe(1);

    // Before the fix, this returned zero rows while the count above still
    // said 1 — the exact "a job I'm told I have but cannot find" shape the
    // owner's complaint describes.
    const activeTab = await get(driverCookies, 'driver/jobs?scope=active');
    expect(activeTab.status).toBe(200);
    expect(activeTab.body).toHaveLength(1);
    expect(activeTab.body[0].id).toBe(leg.id);
    expect(activeTab.body[0].status).toBe('EXCEPTION');
    expect(activeTab.body[0].view).toBe('active');

    // And it must not ALSO double-count into `open`, which already included
    // EXCEPTION before this fix and is unaffected by it.
    const openTab = await get(driverCookies, 'driver/jobs?scope=open');
    expect(openTab.body).toHaveLength(1);
  });
});

describe('MDF-1721/MDF-1722: counts and the list agree by construction, across every bucket at once', () => {
  /**
   * `DriverJobFeedService.counts()`'s leg query used to carry its own,
   * textually separate copy of the terminal-status guard `legScope()`
   * applies to the list — identical today, but two independent places that
   * happened to agree, which is exactly the shape that let MDF-1721 drift
   * (the count excluded a stale-completed leg the list still returned).
   * The fix calls `legScope('open')` / `legScope('completed')` directly
   * from `counts()`, so there is one guard, not two, and this test is not
   * "prove the two numbers match today" — it is "build one of every real
   * bucket plus the stale-completed trap, and show the count for each
   * bucket and the list under that bucket's own scope always report the
   * same rows," the thing that can no longer fail to hold once there is
   * only one function deciding both.
   */
  async function makeLeg(
    driverProfileId: string,
    customerUserId: string,
    opts: { status: 'PENDING' | 'READY' | 'IN_PROGRESS' | 'COMPLETED'; courierStatus: string; acceptedAt?: Date | null },
  ) {
    const s = uniq();
    const shipment = await ctx.prisma.shipment.create({
      data: { reference: `S17X-${s}`, service: 'DOOR_TO_DOOR', status: 'DELIVERED', description: 'One box', pieces: 1, customerUserId },
    });
    return ctx.prisma.shipmentLeg.create({
      data: {
        shipmentId: shipment.id, sequence: 1, kind: 'DIRECT', mode: 'LAND',
        status: opts.status as never,
        assignedDriverProfileId: driverProfileId,
        courierStatus: opts.courierStatus as never,
        acceptedAt: opts.acceptedAt ?? null,
        completedAt: opts.status === 'COMPLETED' ? new Date() : null,
        handoffVerificationStatus: 'VERIFIED',
      },
    });
  }

  it('GET driver/jobs/counts and GET driver/jobs?scope=X report the exact same set of legs, bucket by bucket, including the stale-completed trap that must stay invisible to both', async () => {
    const { driverProfileId } = await makeDriver('BELIZE');
    const { userId: customerUserId } = await fundedCustomer();

    // One real leg per bucket a driver can actually be in...
    await makeLeg(driverProfileId, customerUserId, { status: 'READY', courierStatus: 'ASSIGNED', acceptedAt: null }); // available
    await makeLeg(driverProfileId, customerUserId, { status: 'IN_PROGRESS', courierStatus: 'DRIVER_ACCEPTED', acceptedAt: new Date() }); // assigned
    await makeLeg(driverProfileId, customerUserId, { status: 'IN_PROGRESS', courierStatus: 'IN_TRANSIT', acceptedAt: new Date() }); // active
    await makeLeg(driverProfileId, customerUserId, { status: 'COMPLETED', courierStatus: 'DELIVERED', acceptedAt: new Date() }); // completed, real
    // ...plus the one row that must be invisible on BOTH sides: a leg whose
    // own status already reached COMPLETED but whose courierStatus is stuck
    // at a pre-completion value (the DISPATCH-6/MDF-1721 trap).
    await makeLeg(driverProfileId, customerUserId, { status: 'COMPLETED', courierStatus: 'ARRIVING', acceptedAt: new Date() });

    const driverCookies = await cookiesForDriver(driverProfileId);
    const counts = await get(driverCookies, 'driver/jobs/counts');
    expect(counts.status).toBe(200);

    for (const scope of ['available', 'assigned', 'active', 'completed'] as const) {
      const list = await get(driverCookies, `driver/jobs?scope=${scope}`);
      expect(list.status).toBe(200);
      // The point of this test: not that each number happens to be right
      // today, but that the count and the list it labels can never
      // disagree — counts() now calls the exact same legScope(scope) the
      // list itself is built from, so there is one guard deciding both,
      // not two that must be kept in step by hand.
      expect(list.body).toHaveLength(counts.body[scope]);
    }
    expect(counts.body.available).toBe(1);
    expect(counts.body.assigned).toBe(1);
    expect(counts.body.active).toBe(1);
    // Not 2 — the stale-completed trap stays invisible on both sides.
    expect(counts.body.completed).toBe(1);
  });
});
