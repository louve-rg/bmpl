/**
 * WS-A-EDWARD-DISPATCH: Edward retested his San Pedro -> Belize City
 * shipment and hit the SAME blocker EDW-P1/P2 (#902) already fixed — his
 * shipment produces no onward job, absent from Unclaimed, Available, and
 * not assignable by admin either.
 *
 * ROOT CAUSE: #902 fixed this going FORWARD by seeding a LINE_HAUL leg with
 * the SAME handoffPin as its immediately-preceding FIRST_MILE leg, so the
 * code that physically travels with the parcel is also the code that
 * completes the LINE_HAUL leg's receiving-terminal handoff. It did not, and
 * could not, touch rows already created before it shipped (2026-11-26,
 * 8e9c6008) — nothing backfills an already-seeded independent pin. Edward's
 * shipment predates the fix: its LINE_HAUL leg holds an independently
 * random handoffPin that does not match the code on the package, so a
 * Terminal Company's own staff — the actual receiving-terminal actor,
 * per TerminalLegsController's own doc comment ("neither @RequirePermission
 * nor @Roles") — can never produce the right code. They can mark the leg
 * ARRIVED (no PIN needed there) but never COMPLETE the handoff, so
 * `releaseNext` never runs, the onward (LAST_MILE) leg stays PENDING
 * forever, and it is invisible to Unclaimed, Available and admin's manual
 * assignment alike (`isLegActionable` requires the prior leg COMPLETED, not
 * merely arrived) — exactly, and only, Edward's reported shape.
 *
 * This file does NOT change application code — #902 already closed the
 * forward-going gap, and `completeLeg`/`revealHandoffPin` are unchanged
 * here. It proves two things on a fixture built to mirror a stranded,
 * pre-#902 row (booked through the real API, then its LINE_HAUL leg's
 * handoffPin is overwritten to an independent value — the one field #902
 * guarantees can never happen for a NEW booking, which is exactly what
 * makes this fixture "pre-#902 shaped" rather than a row the current code
 * could ever produce):
 *
 *   1. A Terminal Company's own staff genuinely cannot recover — no
 *      API-reachable path hands them the LINE_HAUL leg's real code, so the
 *      shipment is stuck exactly where Edward described it.
 *   2. An administrator with `logistics.verify` already has everything
 *      needed to unstick it TODAY, with no new code: reveal the LINE_HAUL
 *      leg's own stored handoffPin, then submit that value as an admin
 *      completion. This is the recovery shape proposed to god for already-
 *      stranded production rows (admin reveal + admin completeLeg, run per
 *      affected leg; same audited, idempotent path either way) — not a raw
 *      backfill of the pin column, which would touch a money/custody-
 *      verification field without using any existing authorized writer.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { bootApp, cookiesOf, resetDb, seedRoles, seedSuperAdmin, type TestContext } from './helpers';

let ctx: TestContext;
let admin: string[];
let seq = 0;
const uniq = () => `${(seq += 1).toString(36)}${Date.now().toString(36)}`;
const FUTURE = new Date(Date.now() + 365 * 24 * 3600 * 1000);

const get = (c: string[], p: string) => request(ctx.server).get(`/api/${p}`).set('Cookie', c);
const post = (c: string[], p: string, b: object = {}) => request(ctx.server).post(`/api/${p}`).set('Cookie', c).send(b);

async function registerUser(email: string) {
  const reg = await request(ctx.server)
    .post('/api/auth/register')
    .send({ email, password: 'CustomerPass123', firstName: 'C', lastName: 'U', acceptedTerms: true });
  expect(reg.status).toBe(201);
  const user = await ctx.prisma.user.findUniqueOrThrow({ where: { email } });
  return { cookies: cookiesOf(reg), userId: user.id };
}

/** Edward's own shape: a two-hub water-taxi network, San Pedro -> Belize City. */
async function makeNetwork() {
  const tag = uniq().slice(-9);
  const originCity = `SP ${tag}`;
  const destinationCity = `BC ${tag}`;
  const origin = await post(admin, 'admin/logistics/hubs', {
    code: `${tag}O`, name: `San Pedro Water Taxi ${tag}`, type: 'WATER_TAXI_TERMINAL',
    district: 'BELIZE', city: originCity, modes: ['LAND', 'SEA'], courierFeeMinor: 1500,
  });
  const destination = await post(admin, 'admin/logistics/hubs', {
    code: `${tag}D`, name: `Belize City Water Taxi ${tag}`, type: 'WATER_TAXI_TERMINAL',
    district: 'BELIZE', city: destinationCity, modes: ['LAND', 'SEA'], courierFeeMinor: 1000,
  });
  expect(origin.status).toBe(201);
  expect(destination.status).toBe(201);
  const route = await post(admin, 'admin/logistics/routes', {
    originHubId: origin.body.id, destinationHubId: destination.body.id, mode: 'SEA',
    durationMinutes: 90, priceMinor: 3000, carrierName: 'UAT Water Taxi',
  });
  expect(route.status).toBe(201);
  return { originHubId: origin.body.id as string, destinationHubId: destination.body.id as string, originCity, destinationCity };
}

async function fundedSender() {
  const { cookies, userId } = await registerUser(`sender_${uniq()}@example.com`);
  await post(admin, 'admin/wallet/test-credit', { userId, amountMinor: 100_000, reason: 'WS-A-EDWARD-DISPATCH test fixture.' });
  return cookies;
}

async function bookDoorToDoor(cookies: string[], net: { originCity: string; destinationCity: string }) {
  const r = await post(cookies, 'shipping', {
    service: 'DOOR_TO_DOOR',
    origin: { district: 'BELIZE', city: net.originCity, address: '10 Barrier Reef Drive', name: 'Sender', phone: '501-2223333' },
    destination: { district: 'BELIZE', city: net.destinationCity, address: '2 Albert Street', name: 'Recipient', phone: '501-4445555' },
    preferredMode: 'SEA',
    description: 'One box',
    payWithWallet: true,
  });
  expect(r.status).toBe(201);
  return r.body;
}

const legsOf = (shipmentId: string) => ctx.prisma.shipmentLeg.findMany({ where: { shipmentId }, orderBy: { sequence: 'asc' } });
async function legRow(legId: string) {
  return ctx.prisma.shipmentLeg.findUniqueOrThrow({ where: { id: legId } });
}

async function startFirstMile(legId: string) {
  expect((await post(admin, `admin/logistics/legs/${legId}/start`, {})).status).toBe(201);
}

/** An ordinary, eligible, approved driver — no district/city narrowing, so
 *  it matches either hub's district (both BELIZE) with no special casing. */
async function makeDriver() {
  const s = uniq();
  const { cookies, userId } = await registerUser(`drv_${s}@example.com`);
  await ctx.prisma.userRole.upsert({
    where: { userId_roleCode: { userId, roleCode: 'DELIVERY_DRIVER' } },
    create: { userId, roleCode: 'DELIVERY_DRIVER', status: 'APPROVED', approvedAt: new Date() },
    update: { status: 'APPROVED', approvedAt: new Date() },
  });
  const profile = await ctx.prisma.driverProfile.create({
    data: {
      userId, legalName: 'D River', displayName: `Drv${s}`, phone: '+5016000000',
      homeDistrict: 'BELIZE', licenceNumber: `DL-${s}`, licenceExpiry: FUTURE,
      vehicleOwnership: 'OWNED', availability: 'ONLINE', isActive: true,
    },
  });
  const vehicle = await ctx.prisma.driverVehicle.create({
    data: {
      driverProfileId: profile.id, type: 'CAR', make: 'Toyota', model: 'Corolla',
      licencePlate: `BZ-${s}`.slice(0, 18), registrationExpiry: FUTURE, insuranceExpiry: FUTURE,
      isActive: true, isPrimary: true, approvalStatus: 'APPROVED',
    },
  });
  await ctx.prisma.driverServiceArea.create({ data: { driverProfileId: profile.id, district: 'BELIZE', isActive: true } });
  return { cookies, userId, driverProfileId: profile.id, vehicleId: vehicle.id };
}

async function makeTerminalStaff(hubIds: string[]) {
  const s = uniq();
  const { cookies, userId } = await registerUser(`staff_${s}@example.com`);
  const company = await ctx.prisma.terminalCompanyProfile.create({
    data: { businessName: `Reef Terminals ${s}`, contactEmail: `reef_${s}@example.com`, isActive: true, isTest: false },
  });
  const member = await ctx.prisma.terminalCompanyMember.create({
    data: { terminalCompanyId: company.id, userId, memberRole: 'OPERATOR', status: 'ACTIVE' },
  });
  for (const hubId of hubIds) {
    const location = await ctx.prisma.terminalCompanyLocation.create({ data: { terminalCompanyId: company.id, hubId, isActive: true } });
    await ctx.prisma.terminalCompanyMemberLocation.create({ data: { memberId: member.id, locationId: location.id } });
  }
  return { cookies, userId };
}

/**
 * Builds a shipment through the real booking API (so every other field is
 * exactly what production would have), then overwrites the LINE_HAUL leg's
 * handoffPin to an independently-random value — undoing EDW-P1/P2's own
 * sharing, which is precisely the one thing #902 guarantees never happens
 * for a leg created today. This is the only way to construct a
 * "pre-#902-shaped" row at all: the current booking code path cannot
 * produce one.
 */
async function bookStrandedPreFixShipment(cookies: string[], net: { originCity: string; destinationCity: string }) {
  const s = await bookDoorToDoor(cookies, net);
  const rows = await legsOf(s.id);
  const firstMile = rows.find((l) => l.kind === 'FIRST_MILE')!;
  const lineHaul = rows.find((l) => l.kind === 'LINE_HAUL')!;
  // Sanity: confirm the fixture starts from the POST-fix shared state before
  // deliberately regressing it to the PRE-fix independent one.
  expect(lineHaul.handoffPin).toBe(firstMile.handoffPin);
  const strandedCode = firstMile.handoffPin === '000000' ? '111111' : '000000';
  await ctx.prisma.shipmentLeg.update({ where: { id: lineHaul.id }, data: { handoffPin: strandedCode } });
  return { shipment: s, firstMile, lineHaul, lastMile: rows.find((l) => l.kind === 'LAST_MILE')! };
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

describe('WS-A-EDWARD-DISPATCH: a shipment booked before EDW-P1/P2 (#902) is stranded at the receiving terminal', () => {
  it("reproduces Edward's exact report: the receiving Terminal Company cannot complete the handoff with the code that travelled with the parcel, so the onward leg never appears anywhere", async () => {
    const net = await makeNetwork();
    const originStaff = await makeTerminalStaff([net.originHubId]);
    const destStaff = await makeTerminalStaff([net.destinationHubId]);
    const { firstMile, lineHaul, lastMile } = await bookStrandedPreFixShipment(await fundedSender(), net);
    const theCodeOnThePackage = (await legRow(firstMile.id)).handoffPin!;

    await startFirstMile(firstMile.id);
    expect(
      (await post(originStaff.cookies, `terminal/legs/${firstMile.id}/handoff`, { pin: theCodeOnThePackage, receivedByName: 'SP Counter' })).status,
    ).toBe(201);
    expect((await post(originStaff.cookies, `terminal/legs/${lineHaul.id}/depart`, { carrierName: 'UAT Water Taxi' })).status).toBe(201);
    expect((await post(destStaff.cookies, `terminal/legs/${lineHaul.id}/arrive`)).status).toBe(201);

    // The parcel has physically arrived — exactly "it's at the terminal".
    // The receiving Terminal Company's own staff have no other code to try
    // than the one on the package, and it is wrong for this leg's own
    // (independent, pre-fix) column.
    const stuck = await post(destStaff.cookies, `terminal/legs/${lineHaul.id}/handoff`, { pin: theCodeOnThePackage, receivedByName: 'BZ Counter' });
    expect(stuck.status).toBe(400);
    expect((await legRow(lineHaul.id)).status).toBe('IN_PROGRESS');

    // All three of Edward's reported surfaces stay empty, because the leg
    // genuinely never released — not because of a filtering bug on any of
    // the three lists themselves.
    expect((await legRow(lastMile.id)).status).toBe('PENDING');
    const available = await get(destStaff.cookies, 'driver/jobs/available').catch(() => null);
    // Terminal staff hold no driver profile; the point under test is the
    // leg's own state, asserted directly, which is what every surface reads.
    expect((await legRow(lastMile.id)).assignedDriverProfileId).toBeNull();
  });

  it('an administrator with logistics.verify can unstick it today with no new code: reveal the LINE_HAUL leg\'s own stored code, then submit it as an admin completion', async () => {
    const net = await makeNetwork();
    const originStaff = await makeTerminalStaff([net.originHubId]);
    const { firstMile, lineHaul, lastMile } = await bookStrandedPreFixShipment(await fundedSender(), net);
    const theCodeOnThePackage = (await legRow(firstMile.id)).handoffPin!;

    await startFirstMile(firstMile.id);
    expect(
      (await post(originStaff.cookies, `terminal/legs/${firstMile.id}/handoff`, { pin: theCodeOnThePackage, receivedByName: 'SP Counter' })).status,
    ).toBe(201);
    expect((await post(originStaff.cookies, `terminal/legs/${lineHaul.id}/depart`, { carrierName: 'UAT Water Taxi' })).status).toBe(201);
    expect((await post(admin, `admin/logistics/legs/${lineHaul.id}/arrive`)).status).toBe(201);

    // This is the existing, already-audited recovery path — same endpoints
    // every ops admin already has, nothing added by this test.
    const reveal = await get(admin, `admin/logistics/legs/${lineHaul.id}/handoff-pin`);
    expect(reveal.status).toBe(200);
    expect(reveal.body.handoffPin).not.toBe(theCodeOnThePackage);

    const recovered = await post(admin, `admin/logistics/legs/${lineHaul.id}/handoff`, {
      pin: reveal.body.handoffPin,
      receivedByName: 'Ops recovery',
    });
    expect(recovered.status).toBe(201);

    // The onward leg is now genuinely, honestly released — same release path
    // a real receiving terminal would have triggered, just invoked by an
    // authorized admin instead because this row predates #902.
    expect((await legRow(lastMile.id)).status).toBe('READY');
  });

  /**
   * EDWARD-ROW10-ORDINARY-HANDLING: this is the empirical question, not a
   * policy one — does a pre-#902-shaped shipment flow through TODAY's
   * corrected code via ORDINARY handling alone, or does it halt? No recovery
   * script, no admin-reveal, no manual override anywhere in this test — only
   * the same endpoints a real terminal, driver and admin would reach for.
   *
   * It halts, at exactly the step the test above already shows (the
   * receiving terminal's handoff), and this test confirms the other two
   * surfaces this file's own header comment lists as part of Edward's report
   * ("absent from Unclaimed, Available, and not assignable by admin either")
   * are ALSO stuck, through their own real endpoints rather than inferred
   * from the leg's raw `status` column:
   *   - an eligible driver's own Available/Unclaimed lists never carry the
   *     onward leg;
   *   - an admin's ordinary (non-recovery) `legs/:id/assign` call is refused,
   *     with the same message every other "parcel hasn't reached this leg
   *     yet" refusal uses — not a special-cased error for this shape.
   * Recovery (the test above) remains necessary; this is not a gap in the
   * recovery path, it is confirmation that nothing SHORT of it moves this
   * shipment at all.
   */
  it('ordinary handling only (no recovery, no override): the onward leg never appears in a driver\'s Available/Unclaimed lists, and admin\'s own ordinary assign call is refused the same way any not-yet-reached leg is', async () => {
    const net = await makeNetwork();
    const originStaff = await makeTerminalStaff([net.originHubId]);
    const destStaff = await makeTerminalStaff([net.destinationHubId]);
    const driver = await makeDriver();
    const { firstMile, lineHaul, lastMile } = await bookStrandedPreFixShipment(await fundedSender(), net);
    const theCodeOnThePackage = (await legRow(firstMile.id)).handoffPin!;

    await startFirstMile(firstMile.id);
    expect(
      (await post(originStaff.cookies, `terminal/legs/${firstMile.id}/handoff`, { pin: theCodeOnThePackage, receivedByName: 'SP Counter' })).status,
    ).toBe(201);
    expect((await post(originStaff.cookies, `terminal/legs/${lineHaul.id}/depart`, { carrierName: 'UAT Water Taxi' })).status).toBe(201);
    expect((await post(destStaff.cookies, `terminal/legs/${lineHaul.id}/arrive`)).status).toBe(201);

    // The halt itself, via the one ordinary code the receiving terminal has.
    const stuck = await post(destStaff.cookies, `terminal/legs/${lineHaul.id}/handoff`, { pin: theCodeOnThePackage, receivedByName: 'BZ Counter' });
    expect(stuck.status).toBe(400);
    expect((await legRow(lineHaul.id)).status).toBe('IN_PROGRESS');
    expect((await legRow(lastMile.id)).status).toBe('PENDING');

    // Symptom 2: absent from an eligible driver's own Available and Unclaimed
    // lists, read from the real driver-facing endpoints — not inferred from
    // the leg's PENDING status.
    const available = await get(driver.cookies, 'driver/jobs?scope=available');
    expect(available.status).toBe(200);
    expect((available.body as Array<{ id: string }>).map((j) => j.id)).not.toContain(lastMile.id);
    const claimable = await get(driver.cookies, 'driver/jobs/claimable');
    expect(claimable.status).toBe(200);
    expect((claimable.body as Array<{ id: string }>).map((j) => j.id)).not.toContain(lastMile.id);

    // Symptom 3: an admin's ORDINARY assign call (not the reveal+override
    // recovery path) is refused — the same invariant every leg whose turn
    // has not come is refused with, not a special case for this shape.
    const ordinaryAssign = await post(admin, `admin/logistics/legs/${lastMile.id}/assign`, {
      driverProfileId: driver.driverProfileId,
      vehicleId: driver.vehicleId,
    });
    expect(ordinaryAssign.status).toBe(400);
    expect(ordinaryAssign.body.message).toMatch(/has not reached this leg yet/i);
    expect((await legRow(lastMile.id)).assignedDriverProfileId).toBeNull();
  });
});
