/**
 * WS-A-EDWARD-DISPATCH, Cause 2 visibility fix (fix a, god's authorization,
 * contract agreed with Phyllis): `GET admin/logistics/legs/:id/excluded-drivers`
 * — a sibling read alongside the existing bare-array `eligible-drivers`
 * endpoint (left untouched; apps/admin's LegAssignModal.tsx types and
 * consumes it as exactly that). Names every otherwise-plausible driver who
 * is NOT in the eligible pool, and why — the same reasons `assignManual`'s
 * 400 would already give, surfaced before anyone has to attempt it. No
 * eligibility outcome changes; this is a read.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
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
  await post(admin, 'admin/wallet/test-credit', { userId, amountMinor: 100_000, reason: 'WS-A-EDWARD-DISPATCH excluded-drivers test fixture.' });
  return { cookies, userId };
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

async function makeDriver(opts: { cities?: string[]; online?: boolean; userId?: string } = {}) {
  const s = uniq();
  let userId = opts.userId;
  if (!userId) {
    const reg = await registerUser(`drv_${s}@example.com`);
    userId = reg.userId;
  }
  await ctx.prisma.userRole.upsert({
    where: { userId_roleCode: { userId, roleCode: 'DELIVERY_DRIVER' } },
    create: { userId, roleCode: 'DELIVERY_DRIVER', status: 'APPROVED', approvedAt: new Date() },
    update: { status: 'APPROVED', approvedAt: new Date() },
  });
  const profile = await ctx.prisma.driverProfile.create({
    data: {
      userId, legalName: 'T Driver', displayName: `Tdr${s}`, phone: '+5016000000',
      homeDistrict: 'BELIZE', licenceNumber: `TDL-${s}`, licenceExpiry: FUTURE,
      vehicleOwnership: 'OWNED', availability: opts.online === false ? 'OFFLINE' : 'ONLINE', isActive: true,
    },
  });
  await ctx.prisma.driverVehicle.create({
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
  return { userId, driverProfileId: profile.id, displayName: profile.displayName };
}

const legsOf = (shipmentId: string) => ctx.prisma.shipmentLeg.findMany({ where: { shipmentId }, orderBy: { sequence: 'asc' } });

/** Same simplification as edw-assign-note-prior-leg-driver's own fixture:
 *  marks the leg chain to the state under test directly, rather than
 *  replaying the full journey already covered elsewhere. */
async function releaseLastMileWithDriverOnFirstLeg(net: { originCity: string; destinationCity: string }, driver: { driverProfileId: string }, senderCookies: string[]) {
  const s = await bookDoorToDoor(senderCookies, net);
  const rows = await legsOf(s.id);
  const firstMile = rows.find((l) => l.kind === 'FIRST_MILE')!;
  const lineHaul = rows.find((l) => l.kind === 'LINE_HAUL')!;
  const lastMile = rows.find((l) => l.kind === 'LAST_MILE')!;

  await ctx.prisma.shipmentLeg.update({
    where: { id: firstMile.id },
    data: { status: 'COMPLETED', completedAt: new Date(), assignedDriverProfileId: driver.driverProfileId, courierStatus: 'DELIVERED' },
  });
  await ctx.prisma.shipmentLeg.update({ where: { id: lineHaul.id }, data: { status: 'COMPLETED', arrivedAt: new Date(), completedAt: new Date() } });
  await ctx.prisma.shipmentLeg.update({ where: { id: lastMile.id }, data: { status: 'READY' } });
  return { shipmentId: s.id as string, lastMile };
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
  // Same isolation trick as dispatch-city-narrowing's own file: this
  // endpoint deliberately queries the WHOLE district, not one shipment, so
  // a driver created by an earlier test in this file is a real, otherwise-
  // correct candidate for the next test's leg too. Parking them `isActive:
  // false` (not `availability: OFFLINE` — that is itself a reason code
  // under test here) removes them from `candidateDriverIdsForDistrict`'s
  // query the same way a deactivated account would in production.
  await ctx.prisma.driverProfile.updateMany({ data: { isActive: false } });
});

describe('WS-A-EDWARD-DISPATCH: GET legs/:id/excluded-drivers', () => {
  it('names a driver who carried an earlier leg of this shipment but is excluded by city narrowing from this one', async () => {
    const net = await makeNetwork();
    const driver = await makeDriver({ cities: [net.originCity] });
    const sender = await fundedSender();
    const { lastMile } = await releaseLastMileWithDriverOnFirstLeg(net, driver, sender.cookies);

    const r = await get(admin, `admin/logistics/legs/${lastMile.id}/excluded-drivers`);
    expect(r.status).toBe(200);
    expect(Array.isArray(r.body)).toBe(true);
    const entry = r.body.find((d: { driverProfileId: string }) => d.driverProfileId === driver.driverProfileId);
    expect(entry).toBeDefined();
    expect(entry.displayName).toBe(driver.displayName);
    expect(entry.reasonCode).toBe('CITY_NOT_SERVED');
    expect(entry.reason).toContain('does not serve');
    expect(entry.reason).toContain('This driver already carried leg 1 (FIRST_MILE) of this same shipment.');
  });

  it('names the sender as excluded when the sender holds a driver profile, even though they never appear in the eligible pool at all', async () => {
    const net = await makeNetwork();
    const sender = await fundedSender();
    await makeDriver({ cities: [net.originCity, net.destinationCity], userId: sender.userId });
    const s = await bookDoorToDoor(sender.cookies, net);
    const rows = await legsOf(s.id);
    const lastMile = rows.find((l) => l.kind === 'LAST_MILE')!;
    await ctx.prisma.shipmentLeg.update({ where: { id: lastMile.id }, data: { status: 'READY' } });

    const r = await get(admin, `admin/logistics/legs/${lastMile.id}/excluded-drivers`);
    expect(r.status).toBe(200);
    const entry = r.body.find((d: { reasonCode: string }) => d.reasonCode === 'SENDER_IS_DRIVER');
    expect(entry).toBeDefined();
    expect(entry.reason).toContain('sender of this shipment');

    // Confirmed never in the eligible pool either, with or without this fix.
    const eligible = await get(admin, `admin/logistics/legs/${lastMile.id}/eligible-drivers`);
    expect(eligible.body.some((d: { driverProfileId: string }) => d.driverProfileId === entry.driverProfileId)).toBe(false);
  });

  it('names an offline driver with OFFLINE, distinct from a narrowed one', async () => {
    const net = await makeNetwork();
    await makeDriver({ cities: [net.originCity, net.destinationCity], online: false });
    const sender = await fundedSender();
    const s = await bookDoorToDoor(sender.cookies, net);
    const rows = await legsOf(s.id);
    const lastMile = rows.find((l) => l.kind === 'LAST_MILE')!;
    await ctx.prisma.shipmentLeg.update({ where: { id: lastMile.id }, data: { status: 'READY' } });

    const r = await get(admin, `admin/logistics/legs/${lastMile.id}/excluded-drivers`);
    expect(r.status).toBe(200);
    expect(r.body.some((d: { reasonCode: string }) => d.reasonCode === 'OFFLINE')).toBe(true);
  });

  it('reports an empty list when the leg is genuinely just unstaffed (nobody currently plausible for this district)', async () => {
    const net = await makeNetwork();
    // Booking itself requires a courier serving BELIZE at all, so this
    // bootstrap driver exists only to make the booking possible; it is
    // deactivated below, before the endpoint is asked, leaving the actual
    // candidate pool for this leg genuinely empty.
    const bootstrap = await makeDriver({ cities: [net.originCity, net.destinationCity] });
    const sender = await fundedSender();
    const s = await bookDoorToDoor(sender.cookies, net);
    const rows = await legsOf(s.id);
    const lastMile = rows.find((l) => l.kind === 'LAST_MILE')!;
    await ctx.prisma.shipmentLeg.update({ where: { id: lastMile.id }, data: { status: 'READY' } });
    await ctx.prisma.driverProfile.update({ where: { id: bootstrap.driverProfileId }, data: { isActive: false } });

    const r = await get(admin, `admin/logistics/legs/${lastMile.id}/excluded-drivers`);
    expect(r.status).toBe(200);
    expect(r.body).toEqual([]);
  });

  it('does not list a driver whose coverage actually includes the destination town — eligible, not excluded', async () => {
    const net = await makeNetwork();
    const driver = await makeDriver({ cities: [net.originCity, net.destinationCity] });
    const sender = await fundedSender();
    const { lastMile } = await releaseLastMileWithDriverOnFirstLeg(net, driver, sender.cookies);

    const r = await get(admin, `admin/logistics/legs/${lastMile.id}/excluded-drivers`);
    expect(r.status).toBe(200);
    expect(r.body.some((d: { driverProfileId: string }) => d.driverProfileId === driver.driverProfileId)).toBe(false);
  });

  it('the existing bare-array eligible-drivers endpoint is completely unchanged by this', async () => {
    const net = await makeNetwork();
    const driver = await makeDriver({ cities: [net.originCity] });
    const sender = await fundedSender();
    const { lastMile } = await releaseLastMileWithDriverOnFirstLeg(net, driver, sender.cookies);

    const r = await get(admin, `admin/logistics/legs/${lastMile.id}/eligible-drivers`);
    expect(r.status).toBe(200);
    expect(Array.isArray(r.body)).toBe(true);
    expect(r.body).toEqual([]);
  });
});
