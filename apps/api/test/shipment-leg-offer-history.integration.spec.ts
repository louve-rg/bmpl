/**
 * MDF-1838: `GET admin/logistics/legs/:id/offer-history`.
 *
 * ShipmentLegOffer has recorded every offer, decline and expiry for a
 * courier leg since EDW-P3 — driver, vehicle, status, assignedAt/
 * respondedAt/endedAt, declineReason, resolution — and nothing ever read
 * it back. Staff could see a leg's CURRENT holder (`eligible-drivers`,
 * the leg detail) but had no way to see who it was offered to first, who
 * declined, or why: the courier-leg counterpart of the gap
 * `GET admin/deliveries/:id/history` already closes for marketplace
 * deliveries (DeliveryCoreService.assignmentHistory). This proves the new
 * read surfaces exactly that, in order, without changing any dispatch
 * outcome — network and booking fixtures are copied verbatim from
 * shipping-driver.integration.spec.ts's proven shape (Placencia airstrip
 * -> Belize City Municipal -> San Pedro airstrip) rather than invented, per
 * root CLAUDE.md §5.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { bootApp, cookiesOf, resetDb, seedLimitedAdmin, seedRoles, seedSuperAdmin, type TestContext } from './helpers';

let ctx: TestContext;
let admin: string[];
let customer: string[];
let seq = 0;
const uniq = () => `${(seq += 1).toString(36)}${Date.now().toString(36)}`;
const FUTURE = new Date(Date.now() + 365 * 24 * 3600 * 1000);

const get = (c: string[], p: string) => request(ctx.server).get(`/api/${p}`).set('Cookie', c);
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

/** An approved, online driver with a vehicle, serving the given districts. */
async function makeDriver(opts: { districts?: string[] } = {}) {
  const s = uniq();
  const { cookies, userId } = await registerUser(`ohdrv_${s}@example.com`);
  await ctx.prisma.userRole.upsert({
    where: { userId_roleCode: { userId, roleCode: 'DELIVERY_DRIVER' } },
    create: { userId, roleCode: 'DELIVERY_DRIVER', status: 'APPROVED', approvedAt: new Date() },
    update: { status: 'APPROVED', approvedAt: new Date() },
  });
  const profile = await ctx.prisma.driverProfile.create({
    data: {
      userId,
      legalName: 'O History',
      displayName: `Ohist${s}`,
      phone: '+5016000000',
      homeDistrict: 'STANN_CREEK',
      licenceNumber: `OHL-${s}`,
      licenceExpiry: FUTURE,
      vehicleOwnership: 'OWNED',
      availability: 'ONLINE',
      isActive: true,
    },
  });
  await ctx.prisma.driverVehicle.create({
    data: {
      driverProfileId: profile.id,
      type: 'CAR',
      make: 'Toyota',
      model: 'Corolla',
      licencePlate: `OH-${s}`.slice(0, 18),
      registrationExpiry: FUTURE,
      insuranceExpiry: FUTURE,
      isActive: true,
      isPrimary: true,
      approvalStatus: 'APPROVED',
    },
  });
  for (const district of opts.districts ?? ['BELIZE', 'STANN_CREEK']) {
    await ctx.prisma.driverServiceArea.create({ data: { driverProfileId: profile.id, district: district as never, isActive: true } });
  }
  return { cookies, userId, driverProfileId: profile.id };
}

/** Copied verbatim from shipping-driver.integration.spec.ts's own seedNetwork. */
async function seedNetwork() {
  const hubs = [
    { code: 'MUN', name: 'Belize City Municipal Airstrip', district: 'BELIZE', city: 'Belize City', fee: 1000, latitude: 17.5169, longitude: -88.1874 },
    { code: 'SPA', name: 'San Pedro Airstrip', district: 'BELIZE', city: 'San Pedro', fee: 1500, latitude: 17.9086, longitude: -87.9598 },
    { code: 'PLA', name: 'Placencia Airstrip', district: 'STANN_CREEK', city: 'Placencia', fee: 1200, latitude: 16.5225, longitude: -88.3653 },
  ];
  hub = {};
  for (const h of hubs) {
    const r = await post(admin, 'admin/logistics/hubs', {
      code: h.code, name: h.name, type: 'AIRSTRIP', district: h.district, city: h.city, modes: ['LAND', 'AIR'],
      courierFeeMinor: h.fee, latitude: h.latitude, longitude: h.longitude,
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

async function enableDispatch(on = true) {
  const row = await ctx.prisma.platformSetting.findFirst();
  const data = { dispatchAutomatic: on, dispatchOfferTimeoutSeconds: 90, dispatchMaxOffers: 3, dispatchMaxConcurrentPerDriver: 3 };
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

async function book() {
  const r = await post(customer, 'shipping', { ...doorToDoor(), payWithWallet: true });
  expect(r.status).toBe(201);
  return r.body;
}

const legs = (shipmentId: string) => ctx.prisma.shipmentLeg.findMany({ where: { shipmentId }, orderBy: { sequence: 'asc' } });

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
  const c = await registerUser(`ohcust_${uniq()}@example.com`);
  customer = c.cookies;
  await post(admin, 'admin/wallet/test-credit', { userId: c.userId, amountMinor: 100_000, reason: 'MDF-1838 offer-history test fixture.' });
  await enableDispatch(true);
  await seedNetwork();
});

describe('GET admin/logistics/legs/:id/offer-history', () => {
  it('returns 404 for a leg that does not exist', async () => {
    const r = await get(admin, 'admin/logistics/legs/does-not-exist/offer-history');
    expect(r.status).toBe(404);
  });

  it('refuses a caller without logistics.read', async () => {
    await makeDriver();
    const shipment = await book();
    const first = (await legs(shipment.id)).find((l) => l.kind === 'FIRST_MILE')!;

    const bare = await seedLimitedAdmin(ctx.prisma, `oh-bare-${uniq()}@example.com`, []);
    const bareCookies = cookiesOf(await request(ctx.server).post('/api/auth/login').send({ email: bare.email, password: bare.password }));
    const r = await get(bareCookies, `admin/logistics/legs/${first.id}/offer-history`);
    expect(r.status).toBe(403);
  });

  it('is empty for a leg nobody has ever been offered', async () => {
    // A driver must exist with coverage in the origin district, or booking
    // itself is refused as UNSUPPORTED before dispatch ever runs (shipment
    // .service.ts's own district-coverage check) — this test is about an
    // offer never being made, not about booking failing outright.
    await makeDriver();
    await enableDispatch(false);
    const shipment = await book();
    const first = (await legs(shipment.id)).find((l) => l.kind === 'FIRST_MILE')!;

    const r = await get(admin, `admin/logistics/legs/${first.id}/offer-history`);
    expect(r.status).toBe(200);
    expect(r.body).toEqual([]);
  });

  it('lists a declined offer and the one that replaced it, in order, with no dispatch outcome changed', async () => {
    const driverA = await makeDriver();
    const driverB = await makeDriver();
    const shipment = await book();
    const first = (await legs(shipment.id)).find((l) => l.kind === 'FIRST_MILE')!;

    // Booking auto-offers the FIRST_MILE leg to the top-ranked driver.
    const assignedFirst = (await ctx.prisma.shipmentLeg.findUniqueOrThrow({ where: { id: first.id } })).assignedDriverProfileId;
    const winner = assignedFirst === driverA.driverProfileId ? driverA : driverB;
    const loser = winner === driverA ? driverB : driverA;

    const decline = await post(winner.cookies, `driver/shipping-jobs/${first.id}/decline`, { reason: 'Vehicle broke down.' });
    expect(decline.status).toBe(201);

    // decline() re-dispatches immediately, which is the behaviour this test
    // must NOT change — the other driver is now the one actually assigned.
    const legAfter = await ctx.prisma.shipmentLeg.findUniqueOrThrow({ where: { id: first.id } });
    expect(legAfter.assignedDriverProfileId).toBe(loser.driverProfileId);
    expect(legAfter.courierStatus).toBe('ASSIGNED');

    const r = await get(admin, `admin/logistics/legs/${first.id}/offer-history`);
    expect(r.status).toBe(200);
    expect(r.body).toHaveLength(2);

    const body = r.body as Array<Record<string, unknown>>;
    const declined = body[0]!;
    const active = body[1]!;
    expect(declined.driverProfileId).toBe(winner.driverProfileId);
    expect(declined.status).toBe('DECLINED');
    expect(declined.resolution).toBe('DECLINED_BY_DRIVER');
    expect(declined.declineReason).toBe('Vehicle broke down.');
    expect(declined.respondedAt).not.toBeNull();
    expect(declined.endedAt).not.toBeNull();
    expect((declined.driver as string).length).toBeGreaterThan(0);
    expect(declined.vehicle).toMatchObject({ make: 'Toyota', model: 'Corolla' });

    expect(active.driverProfileId).toBe(loser.driverProfileId);
    expect(active.status).toBe('ACTIVE');
    expect(active.resolution).toBeNull();
    expect(active.declineReason).toBeNull();
    expect(active.endedAt).toBeNull();

    // Ordered by when each offer was made — the decline happened first.
    expect(new Date(declined.assignedAt as string).getTime()).toBeLessThanOrEqual(new Date(active.assignedAt as string).getTime());
  });
});
