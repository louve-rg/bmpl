/**
 * WS-F2-TERMINAL-HOURS: root cause and fix for Edward's repeated report —
 * after a shipment arrives at its destination terminal, the sender gets the
 * arrival notification, but the delivery driver cannot see the next leg in
 * Unclaimed Jobs and an administrator cannot find it to assign by hand.
 *
 * ROOT CAUSE (confirmed by code audit, not reproduced from a guess): the
 * only hub-hours dispatch gate anywhere in apps/api was
 * ShipmentDispatchService.dispatchLeg's FIRST_MILE branch
 * (shipment-hub-hours-dispatch.integration.spec.ts, BMPL-273), which defers
 * a FIRST_MILE leg whose DESTINATION hub is closed at projected arrival.
 * When it defers, `recordDeferralIfNew` wrote ONLY an AuditLog row — unlike
 * the EXHAUSTED/UNAVAILABLE cases, it never persisted anything on the leg
 * itself. Every admin-facing "needs a driver" surface
 * (ShipmentService.listForOps's needsDriver/needsDriverReason) and the
 * shipment detail page read ONLY dispatchExhaustedAt/dispatchUnavailableAt —
 * a deferred leg set neither, so it was invisible everywhere a human looks,
 * even though the 20s sweeper was already correctly re-evaluating and would
 * dispatch it the instant the terminal reopened. The defect was pure
 * VISIBILITY, not the dispatch rule — constraint 1 below is what keeps that
 * true.
 *
 * SECOND, independent gap: the hub-hours check only ever asked about the
 * hub a FIRST_MILE leg is heading TOWARDS. A LAST_MILE leg STARTS by a
 * driver walking into the SAME KIND of terminal to collect the parcel
 * (route-planner.ts sets a LAST_MILE leg's originHubId to that terminal) —
 * the identical question, never asked for that direction. This file adds
 * the symmetric check and the dispatchDeferredAt column/fields that make
 * either direction's deferral visible.
 *
 * THIS FILE DOES NOT MODIFY shipment-hub-hours-dispatch.integration.spec.ts
 * (god's constraint 1) — that spec proves the FIRST_MILE deferral decision
 * and its self-correction are unchanged, and it is run verbatim alongside
 * this one as part of verifying this change.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import {
  bootApp,
  cookiesOf,
  resetDb,
  seedRoles,
  seedBaselineCourierCoverage,
  seedSuperAdmin,
  type TestContext,
} from './helpers';
import { ShipmentDispatchService } from '../src/shipping/shipment-dispatch.service';

let ctx: TestContext;
let dispatch: ShipmentDispatchService;
let admin: string[];
let hub: Record<string, string> = {};
let seq = 0;
const uniq = () => `${(seq += 1).toString(36)}${Date.now().toString(36)}`;
const FUTURE = new Date(Date.now() + 365 * 24 * 3600 * 1000);

/** Belize is a fixed UTC-6, no DST (belize-time.ts). 2026-11-02 is a Monday. */
const belizeInstant = (year: number, month: number, day: number, hour = 12, minute = 0) =>
  new Date(Date.UTC(year, month - 1, day, hour + 6, minute, 0));

const post = (c: string[], p: string, b: object = {}) => request(ctx.server).post(`/api/${p}`).set('Cookie', c).send(b);
const get = (c: string[], p: string) => request(ctx.server).get(`/api/${p}`).set('Cookie', c);
const put = (c: string[], p: string, b: object = {}) => request(ctx.server).put(`/api/${p}`).set('Cookie', c).send(b);

async function registerUser(email: string) {
  const reg = await request(ctx.server)
    .post('/api/auth/register')
    .send({ email, password: 'CustomerPass123', firstName: 'C', lastName: 'U', acceptedTerms: true });
  expect(reg.status).toBe(201);
  const user = await ctx.prisma.user.findUniqueOrThrow({ where: { email } });
  return { cookies: cookiesOf(reg), userId: user.id };
}

async function fundedSender() {
  const { cookies, userId } = await registerUser(`sender_${uniq()}@example.com`);
  await post(admin, 'admin/wallet/test-credit', { userId, amountMinor: 100_000, reason: 'WS-F2-TERMINAL-HOURS test fixture.' });
  return { cookies, userId };
}

/** An approved, online driver serving one district — matching the existing multi-leg dispatch spec's own helper. */
async function makeCourier(district: string) {
  const s = uniq();
  const { cookies, userId } = await registerUser(`courier_${s}@example.com`);
  await ctx.prisma.userRole.upsert({
    where: { userId_roleCode: { userId, roleCode: 'DELIVERY_DRIVER' } },
    create: { userId, roleCode: 'DELIVERY_DRIVER', status: 'APPROVED', approvedAt: new Date() },
    update: { status: 'APPROVED', approvedAt: new Date() },
  });
  const profile = await ctx.prisma.driverProfile.create({
    data: {
      userId, isTest: false, legalName: 'D River', displayName: `Drv${s}`, phone: '+5016000000',
      homeDistrict: district as never, licenceNumber: `HDL-${s}`, licenceExpiry: FUTURE,
      vehicleOwnership: 'OWNED', availability: 'ONLINE', isActive: true,
    },
  });
  const vehicle = await ctx.prisma.driverVehicle.create({
    data: {
      driverProfileId: profile.id, type: 'CAR', make: 'Toyota', model: 'Corolla',
      licencePlate: `HV-${s}`.slice(0, 18), registrationExpiry: FUTURE, insuranceExpiry: FUTURE,
      isActive: true, isPrimary: true, approvalStatus: 'APPROVED',
    },
  });
  await ctx.prisma.driverServiceArea.create({ data: { driverProfileId: profile.id, district: district as never, isActive: true } });
  return { cookies, userId, driverProfileId: profile.id, vehicleId: vehicle.id };
}

/** Two airstrips, one AIR line-haul: PLA -> SPA. The LAST_MILE leg this file
 *  cares about starts (originHubId) at SPA — the destination-side terminal
 *  a driver must walk into to collect the parcel, same as BMPL-273's own
 *  fixture but named for what this file tests. */
async function seedNetwork() {
  hub = {};
  for (const h of [
    { code: 'SPA', name: 'San Pedro Airstrip (deferred-visibility test)', district: 'BELIZE', city: 'San Pedro' },
    { code: 'PLA', name: 'Placencia Airstrip (deferred-visibility test)', district: 'STANN_CREEK', city: 'Placencia' },
  ]) {
    const r = await post(admin, 'admin/logistics/hubs', {
      code: `${h.code}${uniq()}`.slice(0, 12), name: h.name, type: 'AIRSTRIP', district: h.district, city: h.city, modes: ['LAND', 'AIR'],
    });
    expect(r.status).toBe(201);
    hub[h.code] = r.body.id;
  }
  expect(
    (
      await post(admin, 'admin/logistics/routes', {
        originHubId: hub.PLA, destinationHubId: hub.SPA, mode: 'AIR',
        durationMinutes: 20, priceMinor: 6000, carrierName: 'Tropic Air',
      })
    ).status,
  ).toBe(201);
}

async function enableDispatch() {
  const row = await ctx.prisma.platformSetting.findFirst();
  const data = { dispatchAutomatic: true, dispatchOfferTimeoutSeconds: 90, dispatchMaxOffers: 3, dispatchMaxConcurrentPerDriver: 3 };
  if (row) await ctx.prisma.platformSetting.update({ where: { id: row.id }, data });
  else await ctx.prisma.platformSetting.create({ data });
}

/** All 7 days, the same window — only the time-of-day boundary matters here. */
async function setHubHours(hubId: string, openTime: string, closeTime: string) {
  const days = [0, 1, 2, 3, 4, 5, 6].map((dayOfWeek) => ({ dayOfWeek, isClosed: false, openTime, closeTime }));
  expect((await put(admin, `admin/logistics/hubs/${hubId}/hours`, { days })).status).toBe(200);
}

/** Closed every day, regardless of wall-clock time — used to make a leg
 *  defer deterministically at whatever real `now` a real-time auto-dispatch
 *  attempt happens to fire at, rather than depending on when the test suite
 *  itself happens to run. */
async function setHubAlwaysClosed(hubId: string) {
  const days = [0, 1, 2, 3, 4, 5, 6].map((dayOfWeek) => ({ dayOfWeek, isClosed: true }));
  expect((await put(admin, `admin/logistics/hubs/${hubId}/hours`, { days })).status).toBe(200);
}

const doorToDoor = () => ({
  service: 'DOOR_TO_DOOR',
  origin: { district: 'STANN_CREEK', city: 'Placencia', address: '1 Sidewalk', name: 'Sender', phone: '501-2223333', latitude: 16.5122, longitude: -88.3661 },
  destination: { district: 'BELIZE', city: 'San Pedro', address: '5 Barrier Reef Drive', name: 'Recipient', phone: '501-4445555', latitude: 17.9214, longitude: -87.9611 },
  preferredMode: 'AIR',
  description: 'One box',
});

const legsOf = (shipmentId: string) => ctx.prisma.shipmentLeg.findMany({ where: { shipmentId }, orderBy: { sequence: 'asc' } });
const legRow = (legId: string) => ctx.prisma.shipmentLeg.findUniqueOrThrow({ where: { id: legId } });
const depart = (legId: string, body: object = {}) => post(admin, `admin/logistics/legs/${legId}/depart`, body);
const arrive = (legId: string) => post(admin, `admin/logistics/legs/${legId}/arrive`);
const adminHandoff = (legId: string, pin: string, receivedByName = 'Counter staff', presentedCourierUserId?: string) =>
  post(admin, `admin/logistics/legs/${legId}/handoff`, { pin, receivedByName, presentedCourierUserId });

/**
 * Books and runs the shipment, through the real HTTP endpoints, all the way
 * to "LAST_MILE is READY and unassigned" — exactly the moment Edward reports
 * the shipment arriving at its destination terminal (the sender's arrival
 * notification fires from the LINE_HAUL `arrive` call below; the LAST_MILE
 * leg releases the instant the LINE_HAUL handoff — the real custody
 * transfer, EDW-P4 staff-only — commits).
 *
 * Deliberately NO 'BELIZE'-district driver exists yet when this runs, so the
 * real-wall-clock auto-dispatch attempt `offerNewlyReadyCourierLeg` fires at
 * that moment finds zero eligible drivers and SKIPS (not DEFERRED, not
 * EXHAUSTED) — leaving the leg genuinely, honestly undispatched so each
 * test can then drive `dispatch.dispatchLeg` itself with a controlled
 * `now`, the same idiom shipment-hub-hours-dispatch.integration.spec.ts uses
 * for FIRST_MILE.
 */
async function arriveAtLastMile(beforeLineHaulHandoff?: () => Promise<void>) {
  const sender = await fundedSender();
  const firstCourier = await makeCourier('STANN_CREEK');
  const r = await post(sender.cookies, 'shipping', { ...doorToDoor(), payWithWallet: true });
  expect(r.status).toBe(201);
  const rows = await legsOf(r.body.id);
  expect(rows.map((l) => l.kind)).toEqual(['FIRST_MILE', 'LINE_HAUL', 'LAST_MILE']);
  const [firstMile, lineHaul, lastMile] = rows as [(typeof rows)[number], (typeof rows)[number], (typeof rows)[number]];

  expect((await legRow(firstMile.id)).assignedDriverProfileId).toBe(firstCourier.driverProfileId);
  expect((await post(firstCourier.cookies, `driver/shipping-jobs/${firstMile.id}/accept`)).status).toBe(201);
  const pickupPin = (await legRow(firstMile.id)).pickupPin!;
  expect((await post(firstCourier.cookies, `driver/shipping-jobs/${firstMile.id}/pickup`, { pin: pickupPin })).status).toBe(201);
  expect((await post(firstCourier.cookies, `driver/shipping-jobs/${firstMile.id}/in-transit`)).status).toBe(201);
  expect((await post(firstCourier.cookies, `driver/shipping-jobs/${firstMile.id}/arriving`)).status).toBe(201);
  const firstMileHandoffPin = (await legRow(firstMile.id)).handoffPin!;
  expect((await adminHandoff(firstMile.id, firstMileHandoffPin, 'Placencia desk', firstCourier.userId)).status).toBe(201);

  expect((await depart(lineHaul.id, { carrierName: 'Tropic Air', carrierBookingRef: `TA-${uniq()}` })).status).toBe(201);
  // The sender's arrival notification fires here — the exact moment Edward
  // describes, and the moment after which the shipment "silently disappeared".
  expect((await arrive(lineHaul.id)).status).toBe(201);
  // A caller that needs the LAST_MILE leg's real-time auto-dispatch attempt
  // (fired the instant the handoff below commits) to land on a SPECIFIC
  // outcome — e.g. a visibility test that cares only about the hub-hours
  // DEFERRED state, not the separate "nobody is online in this district at
  // all" UNAVAILABLE signal `rankFor`'s own eligiblePoolSize===0 branch
  // would otherwise also set at this exact real wall-clock instant — sets
  // that up here, before the handoff.
  if (beforeLineHaulHandoff) await beforeLineHaulHandoff();
  expect((await adminHandoff(lineHaul.id, (await legRow(lineHaul.id)).handoffPin!)).status).toBe(201);
  expect((await legRow(lineHaul.id)).status).toBe('COMPLETED');

  const released = await legRow(lastMile.id);
  expect(released.status).toBe('READY');
  if (!beforeLineHaulHandoff) {
    // Confirms the premise the rest of this file builds on: with nobody
    // eligible and the hub's hours unconfigured (fails open), the real
    // auto-dispatch attempt at booking-time `now` left this leg genuinely
    // unassigned, not offered and not deferred — a plain SKIPPED each test
    // below can build its own controlled-clock call on.
    expect(released.assignedDriverProfileId).toBeNull();
    expect(released.dispatchDeferredAt).toBeNull();
  }
  return { shipmentId: r.body.id as string, reference: r.body.reference as string, lastMileId: lastMile.id as string };
}

beforeAll(async () => {
  ctx = await bootApp();
  await resetDb(ctx.prisma);
  await seedRoles(ctx.prisma);
  const a = await seedSuperAdmin(ctx.prisma);
  admin = cookiesOf(await request(ctx.server).post('/api/auth/login').send({ email: a.email, password: a.password }));
  dispatch = ctx.app.get(ShipmentDispatchService);
});
afterAll(async () => { await ctx.app.close(); });

beforeEach(async () => {
  await enableDispatch();
  await ctx.prisma.shipmentLegOffer.deleteMany();
  await ctx.prisma.custodyEvent.deleteMany();
  await ctx.prisma.driverEarning.deleteMany();
  await ctx.prisma.walletHold.deleteMany();
  await ctx.prisma.walletLedgerEntry.deleteMany();
  await ctx.prisma.walletTransaction.deleteMany();
  await ctx.prisma.ledgerReference.deleteMany();
  await ctx.prisma.paymentEvent.deleteMany();
  await ctx.prisma.payment.deleteMany();
  await ctx.prisma.shipmentLeg.deleteMany();
  await ctx.prisma.shipment.deleteMany();
  await ctx.prisma.logisticsRoute.deleteMany();
  await ctx.prisma.hubHoursException.deleteMany();
  await ctx.prisma.hubOpeningDay.deleteMany();
  await ctx.prisma.logisticsHub.deleteMany();
  await ctx.prisma.driverServiceArea.deleteMany();
  await ctx.prisma.driverVehicle.deleteMany();
  await ctx.prisma.driverProfile.deleteMany();
  await seedNetwork();
  await seedBaselineCourierCoverage(ctx.prisma);
});

describe('LAST_MILE collection-hub hours (the symmetric half of BMPL-273)', () => {
  it('defers (never offers) a LAST_MILE leg when its COLLECTION terminal is currently closed — scenario 2/6', async () => {
    const { lastMileId } = await arriveAtLastMile();
    const lastCourier = await makeCourier('BELIZE'); // eligible but for the closed hub

    await setHubHours(hub.SPA!, '08:00', '17:00');
    // Monday 19:00 Belize local — two hours after the terminal locks up. A
    // LAST_MILE driver collects immediately on accepting, so this checks
    // `now` directly (not a projected arrival the way FIRST_MILE does).
    const outsideHours = belizeInstant(2026, 11, 2, 19, 0);
    const deferred = await dispatch.dispatchLeg(lastMileId, outsideHours);
    expect(deferred.result).toBe('DEFERRED');
    expect((deferred as { reason: string }).reason).toMatch(/outside its configured hours/);
    expect((deferred as { reason: string }).reason).toMatch(/right now/);

    const leg = await legRow(lastMileId);
    expect(leg.assignedDriverProfileId).toBeNull();
    expect(leg.offerCount).toBe(0);
    expect(leg.dispatchDeferredAt).not.toBeNull();
    void lastCourier;
  });

  it('self-corrects automatically once a later `now` lands inside the next open window — scenario 4/5, no admin re-creating anything', async () => {
    const { lastMileId } = await arriveAtLastMile();
    const lastCourier = await makeCourier('BELIZE');
    await setHubHours(hub.SPA!, '08:00', '17:00');

    const outsideHours = belizeInstant(2026, 11, 2, 19, 0); // Monday evening: closed
    expect((await dispatch.dispatchLeg(lastMileId, outsideHours)).result).toBe('DEFERRED');
    expect((await legRow(lastMileId)).dispatchDeferredAt).not.toBeNull();

    // Overnight (scenario 4): a second sweep tick at the SAME closed instant
    // must not churn a second deferral episode.
    expect((await dispatch.dispatchLeg(lastMileId, outsideHours)).result).toBe('DEFERRED');

    // Tuesday 09:00 Belize local — the terminal has reopened (scenario 5).
    // Same leg, same call, only `now` has moved forward — exactly what the
    // real 20s sweeper does tick after tick. No admin action anywhere here.
    const insideHours = belizeInstant(2026, 11, 3, 9, 0);
    const offered = await dispatch.dispatchLeg(lastMileId, insideHours);
    expect(offered.result).toBe('OFFERED');
    expect((offered as { driverProfileId: string }).driverProfileId).toBe(lastCourier.driverProfileId);

    // THE CLEAR, which god's review named as the half that actually has to
    // work: a leg that was deferred must not go on reading as deferred once
    // it dispatches, or the ops board would show every ever-deferred leg as
    // permanently stuck — worse than showing nothing.
    const cleared = await legRow(lastMileId);
    expect(cleared.dispatchDeferredAt).toBeNull();
    expect(cleared.assignedDriverProfileId).toBe(lastCourier.driverProfileId);
  });

  it('an administrator CAN still manually assign a deferred leg by hand — scenario 7 — and that assignment also clears dispatchDeferredAt', async () => {
    const { lastMileId } = await arriveAtLastMile();
    const lastCourier = await makeCourier('BELIZE');
    await setHubHours(hub.SPA!, '08:00', '17:00');

    const outsideHours = belizeInstant(2026, 11, 2, 19, 0);
    expect((await dispatch.dispatchLeg(lastMileId, outsideHours)).result).toBe('DEFERRED');
    expect((await legRow(lastMileId)).dispatchDeferredAt).not.toBeNull();

    // The owner's existing ruling for FIRST_MILE already holds here: an
    // administrator is not blocked by the hours check at all — only
    // automatic dispatch waits. assignManual has no hub-hours gate, by
    // design, for either leg kind.
    const r = await post(admin, `admin/logistics/legs/${lastMileId}/assign`, {
      driverProfileId: lastCourier.driverProfileId, vehicleId: lastCourier.vehicleId,
    });
    expect(r.status).toBe(201);

    const assigned = await legRow(lastMileId);
    expect(assigned.assignedDriverProfileId).toBe(lastCourier.driverProfileId);
    // Second clear-path proof: the manual-assignment transaction clears the
    // marker exactly as the automatic OFFERED transaction does above.
    expect(assigned.dispatchDeferredAt).toBeNull();
  });

  it('an origin hub with NO configured hours dispatches a LAST_MILE leg exactly as before this change — fails open, the same behaviour FIRST_MILE already has for missing hours', async () => {
    const { lastMileId } = await arriveAtLastMile();
    const lastCourier = await makeCourier('BELIZE');
    // Deliberately no setHubHours call — SPA stays unconfigured, which
    // hubHoursStatus's own resolver already reports isOpen:true for. This
    // proves no new terminal-operating policy was invented for missing
    // data: the SAME resolver, the SAME unconstrained default, just asked
    // for a second hub kind.
    const outcome = await dispatch.dispatchLeg(lastMileId, belizeInstant(2026, 11, 2, 19, 0));
    expect(outcome.result).toBe('OFFERED');
    expect((outcome as { driverProfileId: string }).driverProfileId).toBe(lastCourier.driverProfileId);
    expect((await legRow(lastMileId)).dispatchDeferredAt).toBeNull();
  });

  it('projects nothing for LAST_MILE — the collection instant is `now`, not now + durationMinutes (unlike FIRST_MILE\'s arrival projection)', async () => {
    const { lastMileId } = await arriveAtLastMile();
    await makeCourier('BELIZE');
    await setHubHours(hub.SPA!, '08:00', '17:00');
    await ctx.prisma.shipmentLeg.update({ where: { id: lastMileId }, data: { durationMinutes: 180 } });

    // 16:30 is itself inside the window; +180 minutes would land at 19:30,
    // well outside it — but LAST_MILE must evaluate `now` (16:30, open), not
    // a projected collection time, because the driver collects immediately
    // on accepting, not after this leg's own door-to-door travel time.
    const result = await dispatch.dispatchLeg(lastMileId, belizeInstant(2026, 11, 2, 16, 30));
    expect(result.result).toBe('OFFERED');
  });
});

describe('visibility: dispatchDeferredAt surfaces on the admin ops board and the shipment detail page, separately from needsDriver', () => {
  it('a deferred leg shows awaitingReopening=true and needsDriver=false on the ops board; needsDriver stays reserved for EXHAUSTED/UNAVAILABLE', async () => {
    // A driver already exists and the hub is already closed BEFORE the
    // real-time auto-dispatch attempt fires (inside arriveAtLastMile, at the
    // LINE_HAUL handoff) — deterministically DEFERRED, never the separate
    // "nobody is online at all" UNAVAILABLE signal rankFor's own
    // eligiblePoolSize===0 branch would otherwise set at that same instant,
    // which would confound this test's needsDriver=false assertion below.
    await makeCourier('BELIZE');
    const { reference, lastMileId } = await arriveAtLastMile(() => setHubAlwaysClosed(hub.SPA!));
    await setHubHours(hub.SPA!, '08:00', '17:00');
    expect((await dispatch.dispatchLeg(lastMileId, belizeInstant(2026, 11, 2, 19, 0))).result).toBe('DEFERRED');

    const board = await get(admin, 'admin/logistics/shipments?page=1&pageSize=50');
    expect(board.status).toBe(200);
    const row = (board.body.rows as Array<{ reference: string; needsDriver: boolean; legs: Array<{ id: string; needsDriverReason: string | null; awaitingReopening: boolean }> }>)
      .find((s) => s.reference === reference)!;
    expect(row).toBeDefined();
    // The defect this file exists to fix: before dispatchDeferredAt existed,
    // this leg was indistinguishable from one simply waiting its turn — not
    // flagged here, not findable, not actionable.
    expect(row.needsDriver).toBe(false);
    const leg = row.legs.find((l) => l.id === lastMileId)!;
    expect(leg.needsDriverReason).toBeNull();
    expect(leg.awaitingReopening).toBe(true);
  });

  it('the single-shipment detail page (staff) shows dispatchDeferredAt and a customer-safe awaitingReopening with no internal identifiers', async () => {
    const lastCourier = await makeCourier('BELIZE');
    const { reference, lastMileId } = await arriveAtLastMile(() => setHubAlwaysClosed(hub.SPA!));
    await setHubHours(hub.SPA!, '08:00', '17:00');
    expect((await dispatch.dispatchLeg(lastMileId, belizeInstant(2026, 11, 2, 19, 0))).result).toBe('DEFERRED');

    const detail = await get(admin, `admin/logistics/shipments/${reference}`);
    expect(detail.status).toBe(200);
    const leg = (detail.body.legs as Array<{ id: string; dispatchDeferredAt: string | null; awaitingReopening: { nextOpenDate: string | null; nextOpenTime: string | null } | null }>)
      .find((l) => l.id === lastMileId)!;
    expect(leg.dispatchDeferredAt).not.toBeNull();
    expect(leg.awaitingReopening).not.toBeNull();
    // Owner's constraint: the customer-facing state names no internal
    // identifiers (no hub id, no hub name, no address) — only structured
    // date/time data, which this asserts by SHAPE (exactly these two keys)
    // rather than merely checking the hub's own name string is absent
    // (string absence alone would not catch a differently-worded leak).
    expect(Object.keys(leg.awaitingReopening!).sort()).toEqual(['nextOpenDate', 'nextOpenTime']);
    expect(typeof leg.awaitingReopening!.nextOpenDate === 'string' || leg.awaitingReopening!.nextOpenDate === null).toBe(true);

    // Once it clears, both visibility fields clear with it.
    const insideHours = belizeInstant(2026, 11, 3, 9, 0);
    const offered = await dispatch.dispatchLeg(lastMileId, insideHours);
    expect(offered.result).toBe('OFFERED');
    expect((offered as { driverProfileId: string }).driverProfileId).toBe(lastCourier.driverProfileId);
    const after = await get(admin, `admin/logistics/shipments/${reference}`);
    const legAfter = (after.body.legs as Array<{ id: string; dispatchDeferredAt: string | null; awaitingReopening: unknown }>)
      .find((l) => l.id === lastMileId)!;
    expect(legAfter.dispatchDeferredAt).toBeNull();
    expect(legAfter.awaitingReopening).toBeNull();
  });
});
