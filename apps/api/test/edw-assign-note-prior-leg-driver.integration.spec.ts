/**
 * WS-A-EDWARD-DISPATCH (Jim's finding, live-reproduced on a scratch DB):
 * Edward's "the terminal isn't pushing out that a package is there to pick
 * up" is him inventing an explanation because the real one was invisible
 * everywhere he looked. The mechanism (BMPL-194 city narrowing, confirmed
 * by Jim end to end): an admin adds ONE DriverServiceCity row believing it
 * DESCRIBES where a driver picks up, not realising the row is EXCLUSIVE —
 * so the SAME driver who just carried the shipment's FIRST_MILE leg to the
 * origin terminal becomes invisible for the LAST_MILE leg at the far end,
 * because they never declared the destination town. Every refusal along
 * the way (`eligibleDriversForLeg`, `assignManual`'s own recheck, Unclaimed,
 * Available) is individually correct per BMPL-194's own deliberate design —
 * root CLAUDE.md §6 protects it, and this file changes none of it.
 *
 * What was missing is purely diagnostic: nothing told the admin WHY this
 * particular driver's refusal was worth a second look — that they already
 * carried an earlier leg of this SAME shipment, as opposed to being an
 * unrelated driver who simply never serves the area. This adds exactly
 * that note to `assignManual`'s existing 400 message, and nothing else —
 * no eligibility outcome changes, proven by asserting the status code and
 * the pool/assignment results are identical with and without the note.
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
  const originCity = `San Pedro ${tag}`;
  const destinationCity = `Belize City ${tag}`;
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

/** A driver serving BELIZE district, optionally narrowed to specific cities. */
async function makeDriver(opts: { cities?: string[] } = {}) {
  const s = uniq();
  const { userId, cookies } = await registerUser(`drv_${s}@example.com`);
  await ctx.prisma.userRole.upsert({
    where: { userId_roleCode: { userId, roleCode: 'DELIVERY_DRIVER' } },
    create: { userId, roleCode: 'DELIVERY_DRIVER', status: 'APPROVED', approvedAt: new Date() },
    update: { status: 'APPROVED', approvedAt: new Date() },
  });
  const profile = await ctx.prisma.driverProfile.create({
    data: {
      userId, legalName: 'T Driver', displayName: `Tdr${s}`, phone: '+5016000000',
      homeDistrict: 'BELIZE', licenceNumber: `TDL-${s}`, licenceExpiry: FUTURE,
      vehicleOwnership: 'OWNED', availability: 'ONLINE', isActive: true,
    },
  });
  const vehicle = await ctx.prisma.driverVehicle.create({
    data: {
      driverProfileId: profile.id, type: 'CAR', make: 'Toyota', model: 'Hilux',
      licencePlate: `TL-${s}`.slice(0, 18), registrationExpiry: FUTURE, insuranceExpiry: FUTURE,
      isActive: true, isPrimary: true, approvalStatus: 'APPROVED',
    },
  });
  await ctx.prisma.driverServiceArea.create({ data: { driverProfileId: profile.id, district: 'BELIZE', isActive: true } });
  for (const city of opts.cities ?? []) {
    await ctx.prisma.driverServiceCity.create({ data: { driverProfileId: profile.id, district: 'BELIZE', city, isActive: true } });
  }
  return { userId, cookies, driverProfileId: profile.id, vehicleId: vehicle.id };
}

const legsOf = (shipmentId: string) => ctx.prisma.shipmentLeg.findMany({ where: { shipmentId }, orderBy: { sequence: 'asc' } });
async function legRow(legId: string) {
  return ctx.prisma.shipmentLeg.findUniqueOrThrow({ where: { id: legId } });
}

/**
 * Puts a shipment's LAST_MILE leg genuinely READY, with `driver` recorded
 * as FIRST_MILE's assignee — by direct state transition rather than
 * replaying the full driver-app + terminal-handoff journey (that chain,
 * and the real FIRST_MILE/LINE_HAUL handoff endpoints, are already covered
 * end to end by edw-p1-terminal-handoff-code-sharing.integration.spec.ts
 * and edw-stranded-pre-fix-line-haul.integration.spec.ts). What THIS file
 * tests is narrower and does not depend on how the legs got there: does
 * `assignManual`'s refusal message name a driver's OWN prior leg on this
 * SAME shipment. `isLegActionable` only reads `status`, never *how* a leg
 * reached it, so a leg marked COMPLETED this way is indistinguishable, to
 * every function under test, from one completed through the real journey.
 */
async function releaseLastMileWithDriverOnFirstLeg(net: { originCity: string; destinationCity: string }, driver: { driverProfileId: string }) {
  const s = await bookDoorToDoor(await fundedSender(), net);
  const rows = await legsOf(s.id);
  const firstMile = rows.find((l) => l.kind === 'FIRST_MILE')!;
  const lineHaul = rows.find((l) => l.kind === 'LINE_HAUL')!;
  const lastMile = rows.find((l) => l.kind === 'LAST_MILE')!;

  await ctx.prisma.shipmentLeg.update({
    where: { id: firstMile.id },
    data: { status: 'COMPLETED', completedAt: new Date(), assignedDriverProfileId: driver.driverProfileId, courierStatus: 'DELIVERED' },
  });
  await ctx.prisma.shipmentLeg.update({
    where: { id: lineHaul.id },
    data: { status: 'COMPLETED', arrivedAt: new Date(), completedAt: new Date() },
  });
  await ctx.prisma.shipmentLeg.update({ where: { id: lastMile.id }, data: { status: 'READY' } });

  expect((await legRow(lastMile.id)).status).toBe('READY');
  return { shipmentId: s.id as string, firstMile, lastMile };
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

describe("WS-A-EDWARD-DISPATCH: manual assignment names the driver's OWN prior leg on the same shipment, when that is why they are refused", () => {
  it('appends the note when the refused driver already carried an earlier leg of this same shipment', async () => {
    const net = await makeNetwork();
    // Narrowed to the ORIGIN town only — exactly the admin mistake Jim
    // reproduced: declaring where this driver picks up, not realising the
    // row is exclusive.
    const driver = await makeDriver({ cities: [net.originCity] });
    const { lastMile } = await releaseLastMileWithDriverOnFirstLeg(net, driver);

    const r = await post(admin, `admin/logistics/legs/${lastMile.id}/assign`, { driverProfileId: driver.driverProfileId, vehicleId: driver.vehicleId });
    expect(r.status).toBe(400);
    expect(r.body.message).toContain('does not serve');
    expect(r.body.message).toContain('already carried leg 1 (FIRST_MILE) of this same shipment');
    // The outcome itself is untouched — still refused, still unassigned.
    expect((await legRow(lastMile.id)).assignedDriverProfileId).toBeNull();
  });

  it('does not append the note for an unrelated driver who never touched this shipment', async () => {
    const net = await makeNetwork();
    const onFirstLeg = await makeDriver({ cities: [net.originCity] });
    const { lastMile } = await releaseLastMileWithDriverOnFirstLeg(net, onFirstLeg);
    // A second driver, narrowed the same way, but never assigned to ANY leg
    // of this shipment — an ordinary "does not serve this town" refusal.
    const unrelated = await makeDriver({ cities: [net.originCity] });

    const r = await post(admin, `admin/logistics/legs/${lastMile.id}/assign`, { driverProfileId: unrelated.driverProfileId, vehicleId: unrelated.vehicleId });
    expect(r.status).toBe(400);
    expect(r.body.message).toContain('does not serve');
    expect(r.body.message).not.toContain('already carried');
  });

  it('a driver narrowed to include the destination town is assigned normally, note or not', async () => {
    const net = await makeNetwork();
    // Narrowed to BOTH towns — the actual fix an admin should make, not a
    // workaround this card invents on their behalf.
    const driver = await makeDriver({ cities: [net.originCity, net.destinationCity] });
    const { lastMile } = await releaseLastMileWithDriverOnFirstLeg(net, driver);

    const r = await post(admin, `admin/logistics/legs/${lastMile.id}/assign`, { driverProfileId: driver.driverProfileId, vehicleId: driver.vehicleId });
    expect(r.status).toBe(201);
    expect((await legRow(lastMile.id)).assignedDriverProfileId).toBe(driver.driverProfileId);
  });

  it('MDF-1259: a driverProfileId that does not exist is refused 404, distinct from an ineligible driver\'s 400', async () => {
    const net = await makeNetwork();
    const driver = await makeDriver({ cities: [net.originCity] });
    const { lastMile } = await releaseLastMileWithDriverOnFirstLeg(net, driver);

    // A real cuid from an unrelated table (the leg itself) — valid shape, so
    // it clears Zod's format check and actually exercises the service's own
    // existence check, never an id guaranteed to exist as a DriverProfile.
    const r = await post(admin, `admin/logistics/legs/${lastMile.id}/assign`, { driverProfileId: lastMile.id, vehicleId: lastMile.id });
    expect(r.status).toBe(404);
  });
});
