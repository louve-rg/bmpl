/**
 * MDF-1709: Edward's repeated report, re-investigated after WS-F2-TERMINAL-
 * HOURS (PR #1168) was closed on an isolated regression test that never
 * reproduced the actual end-to-end symptom.
 *
 * Edward's own hypothesis — the destination terminal was CLOSED at the time
 * — is tested directly in shipment-dispatch-deferred-visibility.integration.
 * spec.ts and found NOT to be the cause of this gap: hub operating hours are
 * read in exactly one place, ShipmentDispatchService.dispatchLeg, and
 * dispatchLeg is never even CALLED for the window this file exercises.
 *
 * ROOT CAUSE (confirmed here, not guessed): a LINE_HAUL leg's physical
 * arrival at the destination terminal (`arriveLeg`, the exact moment the
 * sender's arrival notification fires — SHIPMENT_LEG_ARRIVED) is a SEPARATE
 * event from the custody handoff that actually releases the next leg
 * (`completeLeg`, staff-verified with a PIN — shipment.service.ts:2585
 * `releaseNext`, called only from inside `completeLeg`'s transaction).
 * Between those two events:
 *   - the LAST_MILE leg's own `status` stays PENDING, so
 *     `isLegActionable` (packages/shared/src/shipping.ts:335) returns
 *     false for it;
 *   - `ShipmentDispatchService.dispatchLeg` is never invoked for it (no
 *     caller reaches a PENDING leg), so NONE of dispatchExhaustedAt /
 *     dispatchUnavailableAt / dispatchDeferredAt is ever set;
 *   - `UnclaimedJobsService`'s pool query requires `status: 'READY'`
 *     (unclaimed-jobs.service.ts:305), so no driver — however eligible —
 *     can ever see it (correctly: the parcel has not been scanned in, so
 *     nobody should be dispatched to fetch it yet — this half is NOT a bug);
 *   - `ShipmentDispatchService.assignManual`'s own isLegActionable guard
 *     (shipment-dispatch.service.ts:736) — the SAME authority
 *     `legAssignMode` in apps/admin/lib/leg-assign.ts consults before even
 *     rendering an Assign button — refuses with "The parcel has not
 *     reached this leg yet; it cannot be assigned.", so an administrator
 *     who already knows the shipment reference still cannot act on it
 *     either (also correctly: the same safety invariant).
 *
 * CORRECTION to this file's own first pass: the SHIPMENT-level status is
 * NOT silently wrong — `deriveShipmentStatus` (MDF-926) already computes
 * `AT_DESTINATION_HUB` ("Arrived at the destination terminal") for exactly
 * this state, and `listForOps`/the ops board already show it on the row.
 * The actual, narrower gap, verified below: (1) admin's `needsDriver`/
 * `needsDriverReason`/`awaitingReopening` all read as if this were an
 * ordinarily-queued shipment — there is no "needs attention" alarm or
 * staleness signal for a parcel that has sat AT_DESTINATION_HUB for an hour
 * or a week, they look identical; and (2) the PER-LEG label on that same
 * ops-board row (apps/admin/lib/leg-state.ts:86, driven by the raw leg
 * `status` alone, which `listForOps` did not even select `arrivedAt` for)
 * disagreed with the correct shipment-level badge on the very same page —
 * reading "Moving" for a leg that has not moved since it landed. That
 * per-leg/shipment-level disagreement, not a total blackout, is the
 * concrete, fixed defect below.
 *
 * Terminal hours remain irrelevant at the code level to either half of
 * this: hours gate automatic driver dispatch only, never the physical
 * handoff-recording step, which has no hours gate, no staleness timer and
 * (before this fix) no leg-level visibility marker of its own.
 *
 * Fix in this PR: no existing visibility filter, assignability guard or
 * business rule is widened — isLegActionable/assignManual continue to
 * refuse exactly as before (a parcel that has not been scanned in must
 * never be handed to a driver). What is added is a new, additive
 * `awaitingHandoff` signal, surfaced the same way `awaitingReopening`
 * already is, so operations can tell "ordinarily queued" apart from
 * "sitting at the terminal, nobody has scanned it in yet" without a
 * database query — and the admin ops-board badge stops saying "Moving"
 * for a leg that has not moved since it arrived.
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

let ctx: TestContext;
let admin: string[];
let hub: Record<string, string> = {};
let seq = 0;
const uniq = () => `${(seq += 1).toString(36)}${Date.now().toString(36)}`;
const FUTURE = new Date(Date.now() + 365 * 24 * 3600 * 1000);

const post = (c: string[], p: string, b: object = {}) => request(ctx.server).post(`/api/${p}`).set('Cookie', c).send(b);
const get = (c: string[], p: string) => request(ctx.server).get(`/api/${p}`).set('Cookie', c);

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
  await post(admin, 'admin/wallet/test-credit', { userId, amountMinor: 100_000, reason: 'MDF-1709 test fixture.' });
  return { cookies, userId };
}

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

/** Two airstrips, one AIR line-haul: PLA -> SPA — same shape as the
 *  WS-F2-TERMINAL-HOURS fixture, named for this file. */
async function seedNetwork() {
  hub = {};
  for (const h of [
    { code: 'SPB', name: 'San Pedro Airstrip (handoff-pending test)', district: 'BELIZE', city: 'San Pedro' },
    { code: 'PLB', name: 'Placencia Airstrip (handoff-pending test)', district: 'STANN_CREEK', city: 'Placencia' },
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
        originHubId: hub.PLB, destinationHubId: hub.SPB, mode: 'AIR',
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
 * Books and runs a real shipment through the real HTTP endpoints up to the
 * EXACT moment Edward describes: the LINE_HAUL leg has arrived at the
 * destination terminal (the sender's arrival notification has fired) but
 * nobody has yet scanned it in — `completeLeg`/handoff has deliberately NOT
 * been called. This is the dead end: everything downstream of handoff
 * (dispatch, hours, driver offer, admin assign) never even gets a chance to
 * run, because nothing has released the LAST_MILE leg yet.
 */
async function arrivedNotHandedOff() {
  const sender = await fundedSender();
  const firstCourier = await makeCourier('STANN_CREEK');
  const r = await post(sender.cookies, 'shipping', { ...doorToDoor(), payWithWallet: true });
  expect(r.status).toBe(201);
  const rows = await legsOf(r.body.id);
  expect(rows.map((l) => l.kind)).toEqual(['FIRST_MILE', 'LINE_HAUL', 'LAST_MILE']);
  const [firstMile, lineHaul, lastMile] = rows as [(typeof rows)[number], (typeof rows)[number], (typeof rows)[number]];

  expect((await post(firstCourier.cookies, `driver/shipping-jobs/${firstMile.id}/accept`)).status).toBe(201);
  const pickupPin = (await legRow(firstMile.id)).pickupPin!;
  expect((await post(firstCourier.cookies, `driver/shipping-jobs/${firstMile.id}/pickup`, { pin: pickupPin })).status).toBe(201);
  expect((await post(firstCourier.cookies, `driver/shipping-jobs/${firstMile.id}/in-transit`)).status).toBe(201);
  expect((await post(firstCourier.cookies, `driver/shipping-jobs/${firstMile.id}/arriving`)).status).toBe(201);
  const firstMileHandoffPin = (await legRow(firstMile.id)).handoffPin!;
  expect((await adminHandoff(firstMile.id, firstMileHandoffPin, 'Placencia desk', firstCourier.userId)).status).toBe(201);

  expect((await depart(lineHaul.id, { carrierName: 'Tropic Air', carrierBookingRef: `TA-${uniq()}` })).status).toBe(201);
  // THE moment: the carrier lands, the sender's SHIPMENT_LEG_ARRIVED
  // notification fires — and nothing else happens. No handoff call follows.
  expect((await arrive(lineHaul.id)).status).toBe(201);

  const lineHaulAfterArrival = await legRow(lineHaul.id);
  expect(lineHaulAfterArrival.arrivedAt).not.toBeNull();
  expect(lineHaulAfterArrival.status).toBe('IN_PROGRESS'); // arriveLeg never advances status
  const lastMileBeforeHandoff = await legRow(lastMile.id);
  expect(lastMileBeforeHandoff.status).toBe('PENDING'); // releaseNext has not run

  return { shipmentId: r.body.id as string, reference: r.body.reference as string, lineHaulId: lineHaul.id, lastMileId: lastMile.id as string };
}

beforeAll(async () => {
  ctx = await bootApp();
  await resetDb(ctx.prisma);
  await seedRoles(ctx.prisma);
  const a = await seedSuperAdmin(ctx.prisma);
  admin = cookiesOf(await request(ctx.server).post('/api/auth/login').send({ email: a.email, password: a.password }));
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

describe('MDF-1709: a shipment arrived at its terminal but not yet handed off to staff is a genuine dead end', () => {
  it('an eligible, online driver does not see it in Unclaimed Jobs — status never reached READY', async () => {
    const lastCourier = await makeCourier('BELIZE'); // eligible for San Pedro, if the leg ever became visible
    await arrivedNotHandedOff();

    const claimable = await get(lastCourier.cookies, 'driver/jobs/claimable');
    expect(claimable.status).toBe(200);
    const ids = (claimable.body as Array<{ id: string }>).map((j) => j.id);
    expect(ids).toEqual([]);
  });

  it('the shipment-level status already correctly reads "Arrived at the destination terminal" (deriveShipmentStatus/MDF-926) — the gap is narrower than total invisibility', async () => {
    const { reference } = await arrivedNotHandedOff();

    const board = await get(admin, 'admin/logistics/shipments?page=1&pageSize=50');
    expect(board.status).toBe(200);
    const row = (board.body.rows as Array<{ reference: string; status: string; statusLabel: string }>).find(
      (s) => s.reference === reference,
    )!;
    expect(row).toBeDefined();
    expect(row.status).toBe('AT_DESTINATION_HUB');
    expect(row.statusLabel).toBe('Arrived at the destination terminal');
  });

  it('but needsDriver/needsDriverReason/awaitingReopening all read as if this were an ordinarily-queued shipment, and — before the fix — so did the per-leg label', async () => {
    const { reference, lineHaulId, lastMileId } = await arrivedNotHandedOff();

    const board = await get(admin, 'admin/logistics/shipments?page=1&pageSize=50');
    const row = (
      board.body.rows as Array<{
        reference: string;
        needsDriver: boolean;
        legs: Array<{ id: string; status: string; needsDriverReason: string | null; awaitingReopening: boolean; awaitingHandoff: boolean }>;
      }>
    ).find((s) => s.reference === reference)!;
    expect(row.needsDriver).toBe(false);
    const lastMile = row.legs.find((l) => l.id === lastMileId)!;
    expect(lastMile.status).toBe('PENDING');
    expect(lastMile.needsDriverReason).toBeNull();
    expect(lastMile.awaitingReopening).toBe(false);

    // THE fix: the LINE_HAUL leg itself — not the blocked LAST_MILE leg — is
    // the one that carries the new signal, because it is the leg that is
    // actually sitting, arrived, unprocessed.
    const lineHaul = row.legs.find((l) => l.id === lineHaulId)!;
    expect(lineHaul.status).toBe('IN_PROGRESS');
    expect(lineHaul.awaitingHandoff).toBe(true);
  });

  it('the single-shipment detail page (serialize, STAFF audience) carries the same awaitingHandoff signal for the same leg — P2-PARITY-API', async () => {
    const { reference, lineHaulId } = await arrivedNotHandedOff();

    const detail = await get(admin, `admin/logistics/shipments/${reference}`);
    expect(detail.status).toBe(200);
    const leg = (detail.body.legs as Array<{ id: string; awaitingHandoff: boolean }>).find((l) => l.id === lineHaulId)!;
    expect(leg.awaitingHandoff).toBe(true);
  });

  it('an administrator who already has the shipment reference still cannot manually assign the next leg', async () => {
    const lastCourier = await makeCourier('BELIZE');
    const { lastMileId } = await arrivedNotHandedOff();

    const r = await post(admin, `admin/logistics/legs/${lastMileId}/assign`, {
      driverProfileId: lastCourier.driverProfileId, vehicleId: lastCourier.vehicleId,
    });
    expect(r.status).toBe(400);
    expect(r.body.message).toMatch(/has not reached this leg yet/);
  });

  it('dispatchLeg is never even attempted — none of the three dispatch markers is ever set on the stuck leg', async () => {
    const { lastMileId } = await arrivedNotHandedOff();
    const leg = await legRow(lastMileId);
    expect(leg.dispatchExhaustedAt).toBeNull();
    expect(leg.dispatchUnavailableAt).toBeNull();
    expect(leg.dispatchDeferredAt).toBeNull();
  });
});
