/**
 * The way back out of a leg EXCEPTION, against real Postgres.
 *
 * The claim this suite exists to defend: AN EXCEPTION IS RECOVERABLE WITHOUT
 * LYING. Resuming restores exactly the state the leg was flagged from and
 * touches nothing else — not the driver, not the custody chain. Releasing a
 * driver is only possible while the parcel has not moved, because once it has,
 * "release" is not a state edit but a policy decision nobody has written, and
 * the endpoint must refuse rather than invent one.
 *
 * The second claim: cancellation and exception now compose. A shipment
 * cancelled while a leg sits in exception closes the driver's half of that leg
 * too — the phantom-job hole this branch fixes — and a customer cannot
 * self-cancel (and self-refund) a journey whose parcel is in a driver's hands
 * just because the flag renamed the leg's status.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { bootApp, cookiesOf, resetDb, seedLimitedAdmin, seedRoles, seedBaselineCourierCoverage, seedSuperAdmin, type TestContext } from './helpers';

let ctx: TestContext;
let admin: string[];
let customer: string[];
let seq = 0;
const uniq = () => `${(seq += 1).toString(36)}${Date.now().toString(36)}`;
const FUTURE = new Date(Date.now() + 365 * 24 * 3600 * 1000);

const post = (c: string[], p: string, b: object = {}) => request(ctx.server).post(`/api/${p}`).set('Cookie', c).send(b);

let hub: Record<string, string> = {};

async function registerUser(email: string) {
  const reg = await request(ctx.server)
    .post('/api/auth/register')
    .send({ email, password: 'CustomerPass123', firstName: 'C', lastName: 'U', acceptedTerms: true });
  expect(reg.status).toBe(201);
  const user = await ctx.prisma.user.findUniqueOrThrow({ where: { email } });
  return { cookies: cookiesOf(reg), userId: user.id };
}

/** An approved, online driver with a vehicle, serving both fixture districts. */
async function makeDriver() {
  const s = uniq();
  const { cookies, userId } = await registerUser(`xdrv_${s}@example.com`);
  await ctx.prisma.userRole.upsert({
    where: { userId_roleCode: { userId, roleCode: 'DELIVERY_DRIVER' } },
    create: { userId, roleCode: 'DELIVERY_DRIVER', status: 'APPROVED', approvedAt: new Date() },
    update: { status: 'APPROVED', approvedAt: new Date() },
  });
  const profile = await ctx.prisma.driverProfile.create({
    data: {
      userId,
      legalName: 'D River',
      displayName: `Xrv${s}`,
      phone: '+5016000000',
      homeDistrict: 'BELIZE',
      licenceNumber: `XDL-${s}`,
      licenceExpiry: FUTURE,
      vehicleOwnership: 'OWNED',
      availability: 'ONLINE',
      isActive: true,
    },
  });
  const vehicle = await ctx.prisma.driverVehicle.create({
    data: {
      driverProfileId: profile.id,
      type: 'CAR', make: 'Toyota', model: 'Corolla',
      licencePlate: `XZ-${s}`.slice(0, 18),
      registrationExpiry: FUTURE, insuranceExpiry: FUTURE,
      isActive: true, isPrimary: true, approvalStatus: 'APPROVED',
    },
  });
  for (const district of ['BELIZE', 'STANN_CREEK']) {
    await ctx.prisma.driverServiceArea.create({ data: { driverProfileId: profile.id, district: district as never, isActive: true } });
  }
  return { cookies, userId, driverProfileId: profile.id, vehicleId: vehicle.id };
}

async function seedNetwork() {
  hub = {};
  for (const h of [
    { code: 'MUN', name: 'Belize City Municipal Airstrip', district: 'BELIZE', city: 'Belize City', fee: 1000 },
    { code: 'SPA', name: 'San Pedro Airstrip', district: 'BELIZE', city: 'San Pedro', fee: 1500 },
    { code: 'PLA', name: 'Placencia Airstrip', district: 'STANN_CREEK', city: 'Placencia', fee: 1200 },
  ]) {
    const r = await post(admin, 'admin/logistics/hubs', {
      code: h.code, name: h.name, type: 'AIRSTRIP', district: h.district, city: h.city, modes: ['LAND', 'AIR'],
      courierFeeMinor: h.fee,
    });
    expect(r.status).toBe(201);
    hub[h.code] = r.body.id;
  }
  for (const r of [
    { from: 'PLA', to: 'MUN', minutes: 45, price: 8000 },
    { from: 'MUN', to: 'SPA', minutes: 20, price: 6000 },
  ]) {
    expect((await post(admin, 'admin/logistics/routes', {
      originHubId: hub[r.from], destinationHubId: hub[r.to], mode: 'AIR',
      durationMinutes: r.minutes, priceMinor: r.price, carrierName: 'Tropic Air',
    })).status).toBe(201);
  }
}

/**
 * Automatic dispatch stays OFF in this suite, matching production: recovery's
 * re-queue is proven through the manual assignment path an operator actually
 * has, not through a sweeper production does not run.
 */
async function disableDispatch() {
  const row = await ctx.prisma.platformSetting.findFirst();
  const data = { dispatchAutomatic: false };
  if (row) await ctx.prisma.platformSetting.update({ where: { id: row.id }, data });
  else await ctx.prisma.platformSetting.create({ data });
}

const doorToDoor = () => ({
  service: 'DOOR_TO_DOOR',
  origin: { district: 'STANN_CREEK', city: 'Placencia', address: '1 Sidewalk', name: 'Sender', phone: '501-2223333' },
  destination: { district: 'BELIZE', city: 'San Pedro', address: '5 Barrier Reef Drive', name: 'Recipient', phone: '501-4445555' },
  preferredMode: 'AIR',
  description: 'One box',
});

async function book() {
  const r = await post(customer, 'shipping', { ...doorToDoor(), payWithWallet: true });
  expect(r.status).toBe(201);
  return r.body;
}

const legs = (shipmentId: string) =>
  ctx.prisma.shipmentLeg.findMany({ where: { shipmentId }, orderBy: { sequence: 'asc' } });

async function pinOf(legId: string) {
  const leg = await ctx.prisma.shipmentLeg.findUniqueOrThrow({ where: { id: legId }, select: { handoffPin: true } });
  return leg.handoffPin!;
}

const assign = (legId: string, d: { driverProfileId: string; vehicleId: string }) =>
  post(admin, `admin/logistics/legs/${legId}/assign`, { driverProfileId: d.driverProfileId, vehicleId: d.vehicleId });

const flag = (legId: string, reason = 'Vehicle broke down at the pickup.') =>
  post(admin, `admin/logistics/legs/${legId}/exception`, { reason });

const resolve = (legId: string, body: object) => post(admin, `admin/logistics/legs/${legId}/resolve-exception`, body);

/** A driver walks a courier leg through every transition to the handoff. The
 *  leg always ends at a hub here, so the final handoff (EDW-P4) must come
 *  from staff, naming the courier as who presented the code — not the
 *  courier's own direct submission. */
async function driveCourierLeg(driver: { cookies: string[]; userId: string }, legId: string) {
  expect((await post(driver.cookies, `driver/shipping-jobs/${legId}/accept`)).status).toBe(201);
  expect((await post(driver.cookies, `driver/shipping-jobs/${legId}/pickup`, { pin: await pickupPinFor(legId) })).status).toBe(201);
  expect((await post(driver.cookies, `driver/shipping-jobs/${legId}/in-transit`)).status).toBe(201);
  expect((await post(driver.cookies, `driver/shipping-jobs/${legId}/arriving`)).status).toBe(201);
  expect((await post(admin, `admin/logistics/legs/${legId}/handoff`, {
    pin: await pinOf(legId), receivedByName: 'Counter staff', presentedCourierUserId: driver.userId,
  })).status).toBe(201);
}

/**
 * Drives a leg all the way to ARRIVING, then burns through five wrong codes —
 * the fifth is the one that locks the leg (MDF-96's PIN-lockout auto-flag)
 * and leaves it EXCEPTION with handoffPinAttempts at MAX_PIN_ATTEMPTS.
 */
async function driveToPinLockout(driver: { cookies: string[]; userId: string }, legId: string) {
  expect((await post(driver.cookies, `driver/shipping-jobs/${legId}/accept`)).status).toBe(201);
  expect((await post(driver.cookies, `driver/shipping-jobs/${legId}/pickup`, { pin: await pickupPinFor(legId) })).status).toBe(201);
  expect((await post(driver.cookies, `driver/shipping-jobs/${legId}/in-transit`)).status).toBe(201);
  expect((await post(driver.cookies, `driver/shipping-jobs/${legId}/arriving`)).status).toBe(201);
  // EDW-P4: wrong-code attempts go through staff (naming the real assigned
  // courier) so they actually reach the pin/lockout counter instead of being
  // refused upfront for self-submission at a hub-destined leg.
  for (let i = 0; i < 5; i++) {
    const r = await post(admin, `admin/logistics/legs/${legId}/handoff`, { pin: '000000', receivedByName: 'Wrong', presentedCourierUserId: driver.userId });
    expect(r.status).toBe(400);
  }
}

/**
 * Drives a leg to ACCEPTED, then burns through five wrong PICKUP codes — the
 * fifth locks it out (MDF-96's auto-flag), leaving it EXCEPTION with
 * pickupPinAttempts at MAX_PIN_ATTEMPTS. Unlike driveToPinLockout's handoff
 * version, this never sets pickedUpAt/startedAt — pickup is what's being
 * gated — which is exactly why RELEASE_DRIVER's guard lets it through (MDF-1895).
 */
async function driveToPickupPinLockout(driver: { cookies: string[]; userId: string }, legId: string) {
  expect((await post(driver.cookies, `driver/shipping-jobs/${legId}/accept`)).status).toBe(201);
  for (let i = 0; i < 5; i++) {
    const r = await post(driver.cookies, `driver/shipping-jobs/${legId}/pickup`, { pin: '000000' });
    expect(r.status).toBe(400);
  }
}

/** Book, manually assign the first mile, and return shipment + that leg. */
async function bookedWithAssignedFirstMile(driver: { driverProfileId: string; vehicleId: string }) {
  const s = await book();
  const first = (await legs(s.id)).find((l) => l.kind === 'FIRST_MILE')!;
  expect((await assign(first.id, driver)).status).toBe(201);
  return { shipment: s, legId: first.id };
}

/** SHIPPING-E2E: a FIRST_MILE/DIRECT leg on a needsFirstMile service now
 *  enforces the sender's pickup code. Harmless to send on a leg that does
 *  not enforce one (LAST_MILE, etc.) — it is simply ignored there, same
 *  contract Oscar builds against. */
async function pickupPinFor(legId: string) {
  return (await ctx.prisma.shipmentLeg.findUniqueOrThrow({ where: { id: legId }, select: { pickupPin: true } })).pickupPin!;
}

beforeAll(async () => {
  ctx = await bootApp();
  await resetDb(ctx.prisma);
  await seedRoles(ctx.prisma);
  const a = await seedSuperAdmin(ctx.prisma);
  admin = cookiesOf(await request(ctx.server).post('/api/auth/login').send({ email: a.email, password: a.password }));
});

afterAll(async () => {
  await ctx.app.close();
});

beforeEach(async () => {
  await ctx.prisma.shipmentLegOffer.deleteMany();
  await ctx.prisma.custodyEvent.deleteMany();
  await ctx.prisma.driverEarning.deleteMany();
  await ctx.prisma.shipmentLeg.deleteMany();
  await ctx.prisma.shipment.deleteMany();
  await ctx.prisma.logisticsRoute.deleteMany();
  await ctx.prisma.logisticsHub.deleteMany();
  await ctx.prisma.driverServiceArea.deleteMany();
  await ctx.prisma.driverVehicle.deleteMany();
  await ctx.prisma.driverProfile.deleteMany();
  const c = await registerUser(`xcust_${uniq()}@example.com`);
  customer = c.cookies;
  await post(admin, 'admin/wallet/test-credit', { userId: c.userId, amountMinor: 100_000, reason: 'Exception recovery fixture.' });
  await disableDispatch();
  await seedNetwork();
  await seedBaselineCourierCoverage(ctx.prisma);
});

/* ------------------------------------------------------------------------- */

describe('resume', () => {
  it('a not-yet-started leg resumes to READY with its driver intact', async () => {
    const driver = await makeDriver();
    const { shipment, legId } = await bookedWithAssignedFirstMile(driver);

    expect((await flag(legId)).status).toBe(201);
    let leg = await ctx.prisma.shipmentLeg.findUniqueOrThrow({ where: { id: legId } });
    expect(leg.status).toBe('EXCEPTION');
    let ship = await ctx.prisma.shipment.findUniqueOrThrow({ where: { id: shipment.id } });
    expect(ship.status).toBe('EXCEPTION');
    expect(ship.exceptionAt).not.toBeNull();

    const r = await resolve(legId, { resolution: 'RESUME', note: 'Replacement vehicle found; driver continuing.' });
    expect(r.status).toBe(201);

    leg = await ctx.prisma.shipmentLeg.findUniqueOrThrow({ where: { id: legId } });
    expect(leg.status).toBe('READY');
    expect(leg.exceptionAt).toBeNull();
    expect(leg.exceptionReason).toBeNull();
    // The same driver still holds the job — resuming is not a reassignment.
    expect(leg.assignedDriverProfileId).toBe(driver.driverProfileId);
    expect(leg.courierStatus).toBe('ASSIGNED');

    ship = await ctx.prisma.shipment.findUniqueOrThrow({ where: { id: shipment.id } });
    expect(ship.status).toBe('AWAITING_PICKUP');
    expect(ship.exceptionAt).toBeNull();
    expect(ship.exceptionReason).toBeNull();

    const audits = (await ctx.prisma.auditLog.findMany({ where: { action: 'SHIPMENT_LEG_EXCEPTION_RESOLVED' } })).filter(
      (a) => (a.newValue as { legId?: string }).legId === legId,
    );
    expect(audits).toHaveLength(1);
    expect((audits[0]!.newValue as { resolution?: string }).resolution).toBe('RESUME');
    expect((audits[0]!.newValue as { restoredStatus?: string }).restoredStatus).toBe('READY');
  });

  it('a started leg resumes to IN_PROGRESS, the custody chain gains nothing, and the journey completes', async () => {
    const driver = await makeDriver();
    const { shipment, legId } = await bookedWithAssignedFirstMile(driver);
    expect((await post(driver.cookies, `driver/shipping-jobs/${legId}/accept`)).status).toBe(201);
    expect((await post(driver.cookies, `driver/shipping-jobs/${legId}/pickup`, { pin: await pickupPinFor(legId) })).status).toBe(201);

    const custodyBefore = await ctx.prisma.custodyEvent.count({ where: { shipmentId: shipment.id } });
    expect((await flag(legId, 'Road flooded outside Placencia.')).status).toBe(201);

    const r = await resolve(legId, { resolution: 'RESUME', note: 'Water receded; driver back on the road.' });
    expect(r.status).toBe(201);

    const leg = await ctx.prisma.shipmentLeg.findUniqueOrThrow({ where: { id: legId } });
    expect(leg.status).toBe('IN_PROGRESS');
    expect(leg.assignedDriverProfileId).toBe(driver.driverProfileId);
    // Nothing physically moved while the leg stood still: flagging and
    // resolving must leave the custody chain exactly as it was.
    expect(await ctx.prisma.custodyEvent.count({ where: { shipmentId: shipment.id } })).toBe(custodyBefore);

    // The driver's own transitions carry on as if nothing had been flagged.
    expect((await post(driver.cookies, `driver/shipping-jobs/${legId}/in-transit`)).status).toBe(201);
    expect((await post(driver.cookies, `driver/shipping-jobs/${legId}/arriving`)).status).toBe(201);
    const done = await post(admin, `admin/logistics/legs/${legId}/handoff`, {
      pin: await pinOf(legId), receivedByName: 'Counter staff', presentedCourierUserId: driver.userId,
    });
    expect(done.status).toBe(201);
    const ship = await ctx.prisma.shipment.findUniqueOrThrow({ where: { id: shipment.id } });
    expect(ship.status).toBe('AT_ORIGIN_HUB');
  });

  it('a line-haul exception resumes and the operator continues to the handoff', async () => {
    const driver = await makeDriver();
    const { shipment, legId } = await bookedWithAssignedFirstMile(driver);
    await driveCourierLeg(driver, legId);

    const haul = (await legs(shipment.id)).find((l) => l.kind === 'LINE_HAUL' && l.status !== 'PENDING')!;
    expect((await post(admin, `admin/logistics/legs/${haul.id}/depart`, {})).status).toBe(201);
    expect((await flag(haul.id, 'Aircraft diverted by weather.')).status).toBe(201);

    const r = await resolve(haul.id, { resolution: 'RESUME', note: 'Flight resumed after the front passed.' });
    expect(r.status).toBe(201);
    const resumed = await ctx.prisma.shipmentLeg.findUniqueOrThrow({ where: { id: haul.id } });
    expect(resumed.status).toBe('IN_PROGRESS');

    expect((await post(admin, `admin/logistics/legs/${haul.id}/arrive`, {})).status).toBe(201);
    expect((await post(admin, `admin/logistics/legs/${haul.id}/handoff`, {
      pin: await pinOf(haul.id), receivedByName: 'Counter staff',
    })).status).toBe(201);
  });
});

/**
 * MDF-223: completeLeg() and flagException() share transition(), which reads
 * the leg's status once and asserts isLegActionable against that read, but
 * (before the fix) each action's own write was unconditional (keyed on id
 * alone). Both are legal from the same IN_PROGRESS leg at once — staff
 * completing a handoff racing staff flagging an exception on the exact same
 * leg could both commit, leaving a self-contradictory row: status=EXCEPTION
 * with BOTH completedAt AND exceptionAt set. Proven by a scratch test run
 * against bare main before this fix: 10 of 10 concurrent attempts (5
 * handoffs + 5 exceptions) returned 201.
 */
describe('completeLeg racing flagException on the same IN_PROGRESS leg (MDF-223)', () => {
  it('resolves to exactly one winner, and the leg is never left with completedAt AND exceptionAt both set', async () => {
    const driver = await makeDriver();
    const { legId } = await bookedWithAssignedFirstMile(driver);
    expect((await post(driver.cookies, `driver/shipping-jobs/${legId}/accept`)).status).toBe(201);
    expect((await post(driver.cookies, `driver/shipping-jobs/${legId}/pickup`, { pin: await pickupPinFor(legId) })).status).toBe(201);
    expect((await post(driver.cookies, `driver/shipping-jobs/${legId}/in-transit`)).status).toBe(201);
    expect((await post(driver.cookies, `driver/shipping-jobs/${legId}/arriving`)).status).toBe(201);
    const pin = await pinOf(legId);

    const N = 5;
    const responses = await Promise.all([
      ...Array.from({ length: N }, () =>
        post(admin, `admin/logistics/legs/${legId}/handoff`, { pin, receivedByName: 'Counter staff', presentedCourierUserId: driver.userId }),
      ),
      ...Array.from({ length: N }, () => flag(legId, 'Vehicle broke down at the pickup.')),
    ]);

    // The invariant that matters (same lesson as MDF-18's #384 correction):
    // exactly one winner and a coherent final row - not a fixed tally of one
    // particular refusal code for the other nine.
    const wins = responses.filter((r) => r.status === 201);
    expect(wins).toHaveLength(1);

    const leg = await ctx.prisma.shipmentLeg.findUniqueOrThrow({ where: { id: legId } });
    expect(leg.completedAt !== null && leg.exceptionAt !== null).toBe(false); // the exact defect
    if (leg.status === 'COMPLETED') {
      expect(leg.completedAt).not.toBeNull();
      expect(leg.exceptionAt).toBeNull();
    } else {
      expect(leg.status).toBe('EXCEPTION');
      expect(leg.exceptionAt).not.toBeNull();
      expect(leg.completedAt).toBeNull();
    }
  });
});

/**
 * MDF-2: before this, #365's PIN-lockout auto-flag told staff a leg was
 * stuck but gave them no way out — RESUME restored the leg's status but
 * left handoffPinAttempts at MAX_PIN_ATTEMPTS, so verifyHandoffPin's lockout
 * guard (which reads the counter, not the status) refused the very next
 * attempt the same way. The claim this suite defends: resuming a PIN-locked
 * leg actually un-sticks it — the driver can hand off afterward — and
 * nothing about this path is new permission, new audit action, or money.
 */
describe('resume — handoff PIN locked out (MDF-2)', () => {
  it('resets the PIN attempt counter on resume, and the driver can hand off afterward', async () => {
    const driver = await makeDriver();
    const { shipment, legId } = await bookedWithAssignedFirstMile(driver);
    await driveToPinLockout(driver, legId);

    let leg = await ctx.prisma.shipmentLeg.findUniqueOrThrow({ where: { id: legId } });
    expect(leg.status).toBe('EXCEPTION');
    expect(leg.handoffPinAttempts).toBe(5);
    // The auto-flag's own actor: the system, not a person — #365's behaviour,
    // unchanged and re-asserted here as the starting condition for this fix.
    const lockoutAudit = (await ctx.prisma.auditLog.findMany({ where: { action: 'SHIPMENT_LEG_EXCEPTION' } })).find(
      (a) => (a.newValue as { legId?: string }).legId === legId,
    );
    expect(lockoutAudit!.actorId).toBeNull();

    const r = await resolve(legId, { resolution: 'RESUME', note: 'Confirmed with the recipient by phone; PIN is correct, let the driver try again.' });
    expect(r.status).toBe(201);

    leg = await ctx.prisma.shipmentLeg.findUniqueOrThrow({ where: { id: legId } });
    expect(leg.status).toBe('IN_PROGRESS');
    expect(leg.handoffPinAttempts).toBe(0);
    expect(leg.handoffPin).not.toBeNull(); // unchanged — only the counter resets, not the code itself

    // The actual proof: the shipment was stuck, and now it is not.
    const done = await post(admin, `admin/logistics/legs/${legId}/handoff`, {
      pin: await pinOf(legId), receivedByName: 'Counter staff', presentedCourierUserId: driver.userId,
    });
    expect(done.status).toBe(201);

    // The audit record for THIS resolution: a real staff actor (never null —
    // this is a human override, not a system event), the required reason,
    // and an explicit flag that the PIN counter was the thing reset.
    const resolveAudit = (await ctx.prisma.auditLog.findMany({ where: { action: 'SHIPMENT_LEG_EXCEPTION_RESOLVED' } })).find(
      (a) => (a.newValue as { legId?: string }).legId === legId,
    );
    expect(resolveAudit).toBeTruthy();
    expect(resolveAudit!.actorId).not.toBeNull();
    expect(resolveAudit!.reason).toBe('Confirmed with the recipient by phone; PIN is correct, let the driver try again.');
    expect((resolveAudit!.newValue as { handoffPinAttemptsReset?: boolean }).handoffPinAttemptsReset).toBe(true);
  });

  it('leaves the counter alone when the exception was not a PIN lockout', async () => {
    const driver = await makeDriver();
    const { shipment, legId } = await bookedWithAssignedFirstMile(driver);
    expect((await post(driver.cookies, `driver/shipping-jobs/${legId}/accept`)).status).toBe(201);
    expect((await flag(legId, 'Vehicle broke down, nothing to do with the PIN.')).status).toBe(201);

    const r = await resolve(legId, { resolution: 'RESUME', note: 'Replacement vehicle arranged.' });
    expect(r.status).toBe(201);

    const leg = await ctx.prisma.shipmentLeg.findUniqueOrThrow({ where: { id: legId } });
    expect(leg.handoffPinAttempts).toBe(0); // was already 0 — untouched, not reset
    const audit = (await ctx.prisma.auditLog.findMany({ where: { action: 'SHIPMENT_LEG_EXCEPTION_RESOLVED' } })).find(
      (a) => (a.newValue as { legId?: string }).legId === legId,
    );
    expect((audit!.newValue as { handoffPinAttemptsReset?: boolean }).handoffPinAttemptsReset).toBe(false);
  });

  it('a PIN-locked leg cannot be resumed by an admin who only holds logistics.read', async () => {
    const driver = await makeDriver();
    const { legId } = await bookedWithAssignedFirstMile(driver);
    await driveToPinLockout(driver, legId);

    const reader = await seedLimitedAdmin(ctx.prisma, `xreader_${uniq()}@example.com`, ['logistics.read']);
    const readerCookies = cookiesOf(
      await request(ctx.server).post('/api/auth/login').send({ email: reader.email, password: reader.password }),
    );
    const refused = await post(readerCookies, `admin/logistics/legs/${legId}/resolve-exception`, {
      resolution: 'RESUME', note: 'Read-only admin trying to clear a lockout.',
    });
    expect(refused.status).toBe(403);

    const leg = await ctx.prisma.shipmentLeg.findUniqueOrThrow({ where: { id: legId } });
    expect(leg.status).toBe('EXCEPTION');
    expect(leg.handoffPinAttempts).toBe(5); // refused — nothing moved
  });
});

describe('release', () => {
  it('an uncollected leg releases its driver back to the pool and manual assignment restaffs it', async () => {
    const d1 = await makeDriver();
    const d2 = await makeDriver();
    const { legId } = await bookedWithAssignedFirstMile(d1);
    expect((await post(d1.cookies, `driver/shipping-jobs/${legId}/accept`)).status).toBe(201);

    expect((await flag(legId, 'Driver reports engine failure before collecting.')).status).toBe(201);
    const r = await resolve(legId, { resolution: 'RELEASE_DRIVER', note: 'Driver cannot continue; re-queue the pickup.' });
    expect(r.status).toBe(201);

    const leg = await ctx.prisma.shipmentLeg.findUniqueOrThrow({ where: { id: legId } });
    expect(leg.status).toBe('READY');
    expect(leg.courierStatus).toBe('PENDING_ASSIGNMENT');
    expect(leg.assignedDriverProfileId).toBeNull();
    expect(leg.assignedVehicleId).toBeNull();
    expect(leg.acceptedAt).toBeNull();
    expect(leg.exceptionAt).toBeNull();

    // History closed, not erased: the released assignment survives as a row.
    const offers = await ctx.prisma.shipmentLegOffer.findMany({ where: { shipmentLegId: legId, driverProfileId: d1.driverProfileId } });
    expect(offers.length).toBeGreaterThanOrEqual(1);
    for (const o of offers) {
      expect(o.status).toBe('CANCELLED');
      expect(o.endedAt).not.toBeNull();
    }

    // The released driver's queue no longer contains the job.
    expect((await request(ctx.server).get(`/api/driver/shipping-jobs/${legId}`).set('Cookie', d1.cookies)).status).toBe(404);

    // The production restaffing path: an operator assigns the next driver.
    expect((await assign(legId, d2)).status).toBe(201);
    const restaffed = await ctx.prisma.shipmentLeg.findUniqueOrThrow({ where: { id: legId } });
    expect(restaffed.assignedDriverProfileId).toBe(d2.driverProfileId);
    expect(restaffed.courierStatus).toBe('ASSIGNED');
    expect((await post(d2.cookies, `driver/shipping-jobs/${legId}/accept`)).status).toBe(201);
  });

  it('REFUSED once the driver has collected the parcel — the policy line', async () => {
    const driver = await makeDriver();
    const { legId } = await bookedWithAssignedFirstMile(driver);
    expect((await post(driver.cookies, `driver/shipping-jobs/${legId}/accept`)).status).toBe(201);
    expect((await post(driver.cookies, `driver/shipping-jobs/${legId}/pickup`, { pin: await pickupPinFor(legId) })).status).toBe(201);
    expect((await flag(legId, 'Vehicle crashed en route.')).status).toBe(201);

    const r = await resolve(legId, { resolution: 'RELEASE_DRIVER', note: 'Trying to release mid-carry.' });
    expect(r.status).toBe(400);
    expect(r.body.message).toMatch(/already collected/i);

    // Refusal means refusal: the exception stands and the driver still holds it.
    const leg = await ctx.prisma.shipmentLeg.findUniqueOrThrow({ where: { id: legId } });
    expect(leg.status).toBe('EXCEPTION');
    expect(leg.assignedDriverProfileId).toBe(driver.driverProfileId);
  });

  it('REFUSED when no driver holds the leg', async () => {
    const s = await book();
    const first = (await legs(s.id)).find((l) => l.kind === 'FIRST_MILE')!;
    expect((await flag(first.id, 'Sender unreachable.')).status).toBe(201);
    const r = await resolve(first.id, { resolution: 'RELEASE_DRIVER', note: 'Nothing to release.' });
    expect(r.status).toBe(400);
    expect(r.body.message).toMatch(/No driver holds/i);
  });

  /**
   * MDF-1895: before this, a leg locked by five wrong PICKUP codes read
   * READY with no driver after release — no EXCEPTION status for an admin
   * to Resume, so the stranded attempt counter had no visible owner — and
   * the replacement driver's first, CORRECT code was refused with the same
   * "too many incorrect codes" error the original driver was stuck behind.
   */
  it('a leg locked by five wrong PICKUP codes does not strand the replacement driver with the correct code', async () => {
    const d1 = await makeDriver();
    const d2 = await makeDriver();
    const { legId } = await bookedWithAssignedFirstMile(d1);
    await driveToPickupPinLockout(d1, legId);

    let leg = await ctx.prisma.shipmentLeg.findUniqueOrThrow({ where: { id: legId } });
    expect(leg.status).toBe('EXCEPTION');
    expect(leg.pickupPinAttempts).toBe(5);
    expect(leg.pickedUpAt).toBeNull(); // confirms the lockout never required collection — this is what lets RELEASE_DRIVER's guard through

    const r = await resolve(legId, { resolution: 'RELEASE_DRIVER', note: 'Driver stuck entering the pickup code; re-queue it.' });
    expect(r.status).toBe(201);

    leg = await ctx.prisma.shipmentLeg.findUniqueOrThrow({ where: { id: legId } });
    expect(leg.status).toBe('READY');
    expect(leg.pickupPinAttempts).toBe(0); // the fix: cleared along with the assignment
    expect(leg.pickupPin).not.toBeNull(); // unchanged — only the counter resets, not the code itself

    const resolveAudit = (await ctx.prisma.auditLog.findMany({ where: { action: 'SHIPMENT_LEG_EXCEPTION_RESOLVED' } })).find(
      (a) => (a.newValue as { legId?: string }).legId === legId,
    );
    expect((resolveAudit!.newValue as { pickupPinAttemptsReset?: boolean }).pickupPinAttemptsReset).toBe(true);

    // The actual proof: the replacement driver's first, correct code works —
    // not refused by the first driver's five failed attempts.
    expect((await assign(legId, d2)).status).toBe(201);
    expect((await post(d2.cookies, `driver/shipping-jobs/${legId}/accept`)).status).toBe(201);
    const done = await post(d2.cookies, `driver/shipping-jobs/${legId}/pickup`, { pin: await pickupPinFor(legId) });
    expect(done.status).toBe(201);
  });

  it('REFUSED on a transport leg — a carrier is not a driver', async () => {
    const driver = await makeDriver();
    const { shipment, legId } = await bookedWithAssignedFirstMile(driver);
    await driveCourierLeg(driver, legId);
    const haul = (await legs(shipment.id)).find((l) => l.kind === 'LINE_HAUL' && l.status === 'READY')!;
    expect((await flag(haul.id, 'Carrier no-show.')).status).toBe(201);

    const r = await resolve(haul.id, { resolution: 'RELEASE_DRIVER', note: 'Wrong tool for a carrier leg.' });
    expect(r.status).toBe(400);
    expect(r.body.message).toMatch(/carrier/i);
  });
});

describe('refusal shapes', () => {
  it('a leg that is not in exception has nothing to resolve, including one already resolved', async () => {
    const driver = await makeDriver();
    const { legId } = await bookedWithAssignedFirstMile(driver);
    const early = await resolve(legId, { resolution: 'RESUME', note: 'Nothing is wrong yet.' });
    expect(early.status).toBe(400);
    expect(early.body.message).toMatch(/not in exception/i);

    expect((await flag(legId)).status).toBe(201);
    expect((await resolve(legId, { resolution: 'RESUME', note: 'First resolution.' })).status).toBe(201);
    const again = await resolve(legId, { resolution: 'RESUME', note: 'Second resolution of the same flag.' });
    expect(again.status).toBe(400);
    expect(again.body.message).toMatch(/not in exception/i);
  });

  it('resolving needs logistics.operate — reading the board is not enough', async () => {
    const driver = await makeDriver();
    const { legId } = await bookedWithAssignedFirstMile(driver);
    expect((await flag(legId)).status).toBe(201);

    const reader = await seedLimitedAdmin(ctx.prisma, `xreader_${uniq()}@example.com`, ['logistics.read']);
    const readerCookies = cookiesOf(
      await request(ctx.server).post('/api/auth/login').send({ email: reader.email, password: reader.password }),
    );
    expect((await post(readerCookies, `admin/logistics/legs/${legId}/resolve-exception`, {
      resolution: 'RESUME', note: 'Read-only admin trying to operate.',
    })).status).toBe(403);

    const operator = await seedLimitedAdmin(ctx.prisma, `xoperator_${uniq()}@example.com`, ['logistics.operate']);
    const operatorCookies = cookiesOf(
      await request(ctx.server).post('/api/auth/login').send({ email: operator.email, password: operator.password }),
    );
    expect((await post(operatorCookies, `admin/logistics/legs/${legId}/resolve-exception`, {
      resolution: 'RESUME', note: 'Operator resolving.',
    })).status).toBe(201);
  });
});

describe('an active exception blocks every forward courier transition', () => {
  it('ACCEPT is refused while the leg is flagged, and succeeds again once resolved', async () => {
    const driver = await makeDriver();
    const { legId } = await bookedWithAssignedFirstMile(driver);
    expect((await flag(legId, 'Flagged before the driver could respond.')).status).toBe(201);

    const r = await post(driver.cookies, `driver/shipping-jobs/${legId}/accept`);
    expect(r.status).toBe(409);
    expect(r.body.message).toMatch(/exception/i);
    let leg = await ctx.prisma.shipmentLeg.findUniqueOrThrow({ where: { id: legId } });
    expect(leg.courierStatus).toBe('ASSIGNED');

    expect((await resolve(legId, { resolution: 'RESUME', note: 'Cleared; driver may respond now.' })).status).toBe(201);
    expect((await post(driver.cookies, `driver/shipping-jobs/${legId}/accept`)).status).toBe(201);
    leg = await ctx.prisma.shipmentLeg.findUniqueOrThrow({ where: { id: legId } });
    expect(leg.courierStatus).toBe('DRIVER_ACCEPTED');
  });

  it('CONFIRM_PICKUP is refused while the leg is flagged', async () => {
    const driver = await makeDriver();
    const { legId } = await bookedWithAssignedFirstMile(driver);
    expect((await post(driver.cookies, `driver/shipping-jobs/${legId}/accept`)).status).toBe(201);
    expect((await flag(legId, 'Flagged after acceptance, before pickup.')).status).toBe(201);

    const r = await post(driver.cookies, `driver/shipping-jobs/${legId}/pickup`, { pin: await pickupPinFor(legId) });
    expect(r.status).toBe(409);
    expect(r.body.message).toMatch(/exception/i);
    const leg = await ctx.prisma.shipmentLeg.findUniqueOrThrow({ where: { id: legId } });
    // SHIP-S1: the driver had already committed (accepted) when flagged, so
    // courierStatus is overwritten too — this is the actual fix, not a
    // stale value left over from before the leg was flagged.
    expect(leg.courierStatus).toBe('EXCEPTION');
    expect(leg.courierStatusBeforeException).toBe('DRIVER_ACCEPTED');
    expect(leg.pickedUpAt).toBeNull();
    expect(leg.status).toBe('EXCEPTION'); // untouched by the refused ShipmentService.startLeg() call
  });

  it('IN_TRANSIT is refused while the leg is flagged — the exact gap Jim reproduced live', async () => {
    const driver = await makeDriver();
    const { legId } = await bookedWithAssignedFirstMile(driver);
    expect((await post(driver.cookies, `driver/shipping-jobs/${legId}/accept`)).status).toBe(201);
    expect((await post(driver.cookies, `driver/shipping-jobs/${legId}/pickup`, { pin: await pickupPinFor(legId) })).status).toBe(201);
    expect((await flag(legId, 'Flagged mid-carry, before in-transit.')).status).toBe(201);

    const r = await post(driver.cookies, `driver/shipping-jobs/${legId}/in-transit`);
    expect(r.status).toBe(409);
    expect(r.body.message).toMatch(/exception/i);
    const leg = await ctx.prisma.shipmentLeg.findUniqueOrThrow({ where: { id: legId } });
    // SHIP-S1 (see the CONFIRM_PICKUP case above for why).
    expect(leg.courierStatus).toBe('EXCEPTION');
    expect(leg.courierStatusBeforeException).toBe('PICKUP_CONFIRMED');
    expect(leg.inTransitAt).toBeNull();
  });

  it('ARRIVING is refused while the leg is flagged', async () => {
    const driver = await makeDriver();
    const { legId } = await bookedWithAssignedFirstMile(driver);
    expect((await post(driver.cookies, `driver/shipping-jobs/${legId}/accept`)).status).toBe(201);
    expect((await post(driver.cookies, `driver/shipping-jobs/${legId}/pickup`, { pin: await pickupPinFor(legId) })).status).toBe(201);
    expect((await post(driver.cookies, `driver/shipping-jobs/${legId}/in-transit`)).status).toBe(201);
    expect((await flag(legId, 'Flagged en route, before arriving.')).status).toBe(201);

    const r = await post(driver.cookies, `driver/shipping-jobs/${legId}/arriving`);
    expect(r.status).toBe(409);
    expect(r.body.message).toMatch(/exception/i);
    const leg = await ctx.prisma.shipmentLeg.findUniqueOrThrow({ where: { id: legId } });
    // SHIP-S1 (see the CONFIRM_PICKUP case above for why).
    expect(leg.courierStatus).toBe('EXCEPTION');
    expect(leg.courierStatusBeforeException).toBe('IN_TRANSIT');
    expect(leg.arrivingAt).toBeNull();
  });

  it('DELIVER (handoff) is refused while the leg is flagged, even with a correct PIN', async () => {
    const driver = await makeDriver();
    const { legId } = await bookedWithAssignedFirstMile(driver);
    expect((await post(driver.cookies, `driver/shipping-jobs/${legId}/accept`)).status).toBe(201);
    expect((await post(driver.cookies, `driver/shipping-jobs/${legId}/pickup`, { pin: await pickupPinFor(legId) })).status).toBe(201);
    expect((await post(driver.cookies, `driver/shipping-jobs/${legId}/in-transit`)).status).toBe(201);
    expect((await post(driver.cookies, `driver/shipping-jobs/${legId}/arriving`)).status).toBe(201);
    expect((await flag(legId, 'Flagged on arrival, before handoff.')).status).toBe(201);

    // NOT rewritten to the staff-submission shape (unlike the other call
    // sites in this file): ShipmentDriverService.completeHandoff runs its
    // own assertNotException pre-check BEFORE ever reaching
    // ShipmentService.completeLeg, so this 409 fires before EDW-P4's guard
    // in completeLeg would even be reached — the courier's own direct call
    // is the only path that exercises THIS specific pre-check.
    const r = await post(driver.cookies, `driver/shipping-jobs/${legId}/handoff`, {
      pin: await pinOf(legId), receivedByName: 'Counter staff',
    });
    expect(r.status).toBe(409);
    expect(r.body.message).toMatch(/exception/i);
    const leg = await ctx.prisma.shipmentLeg.findUniqueOrThrow({ where: { id: legId } });
    // SHIP-S1 (see the CONFIRM_PICKUP case above for why).
    expect(leg.courierStatus).toBe('EXCEPTION');
    expect(leg.courierStatusBeforeException).toBe('ARRIVING');
    expect(leg.status).toBe('EXCEPTION');
  });

  it('the driver\'s own GET carries legStatus AND courierStatus, so the frontend has a signal to act on at all (SHIP-S1)', async () => {
    const driver = await makeDriver();
    const { legId } = await bookedWithAssignedFirstMile(driver);
    expect((await post(driver.cookies, `driver/shipping-jobs/${legId}/accept`)).status).toBe(201);

    const before = await request(ctx.server).get(`/api/driver/shipping-jobs/${legId}`).set('Cookie', driver.cookies);
    expect(before.status).toBe(200);
    expect(before.body.legStatus).toBe('READY');
    expect(before.body.status).toBe('DRIVER_ACCEPTED');

    expect((await flag(legId, 'Flagged so the driver can see it.')).status).toBe(201);
    const after = await request(ctx.server).get(`/api/driver/shipping-jobs/${legId}`).set('Cookie', driver.cookies);
    expect(after.status).toBe(200);
    expect(after.body.legStatus).toBe('EXCEPTION');
    // SHIP-S1: before this fix, `status` (courierStatus) was a DIFFERENT
    // field, untouched by flagging — the driver app reads ONLY this field
    // for its own state machine, so a driver stuck mid-job saw their last
    // real status (DRIVER_ACCEPTED here) with nothing explaining why every
    // button now failed. courierStatus now carries the hold too.
    expect(after.body.status).toBe('EXCEPTION');

    // And resolving puts the driver back EXACTLY where they were — not a
    // freshly-derived, merely-plausible status.
    expect((await resolve(legId, { resolution: 'RESUME', note: 'Resolved.' })).status).toBe(201);
    const resumed = await request(ctx.server).get(`/api/driver/shipping-jobs/${legId}`).set('Cookie', driver.cookies);
    expect(resumed.status).toBe(200);
    expect(resumed.body.legStatus).toBe('READY');
    expect(resumed.body.status).toBe('DRIVER_ACCEPTED');
  });

  it('DECLINE is NOT blocked — giving the job back is not forward progression', async () => {
    const driver = await makeDriver();
    const { legId } = await bookedWithAssignedFirstMile(driver);
    expect((await flag(legId, 'Flagged while still only offered.')).status).toBe(201);

    // SHIP-S1: flagException deliberately leaves a still-offered ASSIGNED
    // leg alone (see its own comment on why) — this is the proof that it
    // actually did, not just that DECLINE happened to still be reachable.
    const flagged = await ctx.prisma.shipmentLeg.findUniqueOrThrow({ where: { id: legId } });
    expect(flagged.courierStatus).toBe('ASSIGNED');
    expect(flagged.courierStatusBeforeException).toBeNull();

    const r = await post(driver.cookies, `driver/shipping-jobs/${legId}/decline`, { reason: 'Cannot get there.' });
    expect(r.status).toBe(201);
    const leg = await ctx.prisma.shipmentLeg.findUniqueOrThrow({ where: { id: legId } });
    expect(leg.courierStatus).toBe('DRIVER_DECLINED');
    expect(leg.status).toBe('EXCEPTION'); // the flag itself is untouched by a decline
  });
});

/**
 * SHIP-S1: the cross-role claim specifically — staff flag, driver reads
 * EXCEPTION, staff resolve, driver reads back the SAME status they had
 * before, not merely a non-exception one. Exercised at IN_TRANSIT rather
 * than DRIVER_ACCEPTED (the other describe block's case) on purpose: a
 * restore that silently fell back to a "plausible" earlier stage like
 * ASSIGNED would be a worse contradiction than the one this card closes
 * (the driver would be told to go collect a parcel they are already
 * driving), and only a genuinely later stage can tell that wrong restore
 * apart from a correct one.
 */
describe('a driver reads back the exact status they had before the exception, not a guessed one (SHIP-S1)', () => {
  it('staff flag -> driver reads EXCEPTION -> staff resolve -> driver reads back IN_TRANSIT', async () => {
    const driver = await makeDriver();
    const { legId } = await bookedWithAssignedFirstMile(driver);
    expect((await post(driver.cookies, `driver/shipping-jobs/${legId}/accept`)).status).toBe(201);
    expect((await post(driver.cookies, `driver/shipping-jobs/${legId}/pickup`, { pin: await pickupPinFor(legId) })).status).toBe(201);
    expect((await post(driver.cookies, `driver/shipping-jobs/${legId}/in-transit`)).status).toBe(201);

    const beforeFlag = await request(ctx.server).get(`/api/driver/shipping-jobs/${legId}`).set('Cookie', driver.cookies);
    expect(beforeFlag.body.status).toBe('IN_TRANSIT');

    expect((await flag(legId, 'Checkpoint delay; driver held up.')).status).toBe(201);
    const flaggedRow = await ctx.prisma.shipmentLeg.findUniqueOrThrow({ where: { id: legId } });
    expect(flaggedRow.courierStatus).toBe('EXCEPTION');
    expect(flaggedRow.courierStatusBeforeException).toBe('IN_TRANSIT');

    const whileFlagged = await request(ctx.server).get(`/api/driver/shipping-jobs/${legId}`).set('Cookie', driver.cookies);
    expect(whileFlagged.status).toBe(200);
    expect(whileFlagged.body.status).toBe('EXCEPTION');
    expect(whileFlagged.body.legStatus).toBe('EXCEPTION');

    expect((await resolve(legId, { resolution: 'RESUME', note: 'Checkpoint cleared the driver.' })).status).toBe(201);
    const resolvedRow = await ctx.prisma.shipmentLeg.findUniqueOrThrow({ where: { id: legId } });
    // The exact prior stage, not merely "a" non-exception stage — an ASSIGNED
    // or DRIVER_ACCEPTED restore here would be WRONG, not just imprecise.
    expect(resolvedRow.courierStatus).toBe('IN_TRANSIT');
    expect(resolvedRow.courierStatusBeforeException).toBeNull();

    const afterResolve = await request(ctx.server).get(`/api/driver/shipping-jobs/${legId}`).set('Cookie', driver.cookies);
    expect(afterResolve.body.status).toBe('IN_TRANSIT');
    expect(afterResolve.body.legStatus).toBe('IN_PROGRESS');

    // And the driver's own next real step (arriving) is legal again, proving
    // the restore is not just a label but a state the state machine accepts.
    expect((await post(driver.cookies, `driver/shipping-jobs/${legId}/arriving`)).status).toBe(201);
  });
});

describe('cancellation with an exception on board', () => {
  it('staff cancellation closes the driver half of an exception leg — no phantom job survives', async () => {
    const driver = await makeDriver();
    const { shipment, legId } = await bookedWithAssignedFirstMile(driver);
    expect((await post(driver.cookies, `driver/shipping-jobs/${legId}/accept`)).status).toBe(201);
    expect((await flag(legId, 'Sender address does not exist.')).status).toBe(201);

    const r = await post(admin, `admin/logistics/shipments/${shipment.id}/cancel`, { reason: 'Unresolvable pickup address.' });
    expect(r.status).toBe(201);

    const leg = await ctx.prisma.shipmentLeg.findUniqueOrThrow({ where: { id: legId } });
    expect(leg.status).toBe('CANCELLED');
    expect(leg.courierStatus).toBe('CANCELLED');
    expect(leg.assignedDriverProfileId).toBeNull();
    const offers = await ctx.prisma.shipmentLegOffer.findMany({ where: { shipmentLegId: legId } });
    for (const o of offers) expect(['CANCELLED', 'REASSIGNED', 'DECLINED']).toContain(o.status);
    // The released driver cannot still see the job.
    expect((await request(ctx.server).get(`/api/driver/shipping-jobs/${legId}`).set('Cookie', driver.cookies)).status).toBe(404);
  });

  it('a customer cannot self-cancel a moving shipment because its leg was flagged', async () => {
    const driver = await makeDriver();
    const { shipment, legId } = await bookedWithAssignedFirstMile(driver);
    expect((await post(driver.cookies, `driver/shipping-jobs/${legId}/accept`)).status).toBe(201);
    expect((await post(driver.cookies, `driver/shipping-jobs/${legId}/pickup`, { pin: await pickupPinFor(legId) })).status).toBe(201);
    expect((await flag(legId, 'Vehicle stuck; parcel on board.')).status).toBe(201);

    const r = await post(customer, `shipping/${shipment.id}/cancel`, { reason: 'Taking too long.' });
    expect(r.status).toBe(400);
    expect(r.body.message).toMatch(/already moving/i);

    // Staff still can — support is exactly who the refusal points at.
    expect((await post(admin, `admin/logistics/shipments/${shipment.id}/cancel`, { reason: 'Support cancelling after exception.' })).status).toBe(201);
  });

  it('a customer CAN still cancel when the flagged leg never started — nothing has moved', async () => {
    const driver = await makeDriver();
    const { shipment, legId } = await bookedWithAssignedFirstMile(driver);
    expect((await flag(legId, 'Driver no-show.')).status).toBe(201);

    const r = await post(customer, `shipping/${shipment.id}/cancel`, { reason: 'Nobody ever came.' });
    expect(r.status).toBe(201);
    const ship = await ctx.prisma.shipment.findUniqueOrThrow({ where: { id: shipment.id } });
    expect(ship.status).toBe('CANCELLED');
  });
});
