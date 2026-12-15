/**
 * MDF-1178 — /accept never re-checked driver eligibility.
 *
 * `DriverJobService.accept()` (marketplace delivery) and
 * `ShipmentDriverService.accept()` (shipping courier leg) called only
 * `assertAction` — the status-machine guard — and never
 * `DriverService.assignmentEligibility`, which every OTHER assignment path
 * (admin assign, admin reassign, the dispatch engine's own offer step, and a
 * driver's own `claim()`) already runs. So a driver who went OFFLINE, or
 * whose vehicle was REJECTED, strictly AFTER being offered a job, could still
 * call `/accept` directly and land 201 DRIVER_ACCEPTED on a real delivery or
 * a real shipment leg.
 *
 * One test per surface per failure mode — four tests, each written to fail
 * against the pre-fix code (assertAction alone lets these through) and pass
 * once `accept()` re-runs `assignmentEligibility` against the driver's
 * CURRENT state before committing the transition.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { bootApp, cookiesOf, resetDb, seedBaselineCourierCoverage, seedRoles, seedSuperAdmin, type TestContext } from './helpers';
import { DispatchEngineService } from '../src/dispatch/dispatch-engine.service';

let ctx: TestContext;
let engine: DispatchEngineService;
let admin: string[];
let customer: string[];
let categoryId: string;
let seq = 0;
const uniq = () => `${(seq += 1).toString(36)}${Date.now().toString(36)}`;
const FUTURE = new Date(Date.now() + 365 * 24 * 3600 * 1000);

const post = (c: string[], p: string, b: object = {}) => request(ctx.server).post(`/api/${p}`).set('Cookie', c).send(b);

async function registerUser(email: string) {
  const reg = await request(ctx.server)
    .post('/api/auth/register')
    .send({ email, password: 'CustomerPass123', firstName: 'C', lastName: 'U', acceptedTerms: true });
  expect(reg.status).toBe(201);
  const user = await ctx.prisma.user.findUniqueOrThrow({ where: { email } });
  return { cookies: cookiesOf(reg), userId: user.id };
}

interface Driver {
  cookies: string[];
  userId: string;
  driverProfileId: string;
  vehicleId: string;
}
/** An approved, ONLINE driver with one APPROVED vehicle, serving `district`. */
async function makeDriver(district: string = 'BELIZE'): Promise<Driver> {
  const s = uniq();
  const { cookies, userId } = await registerUser(`aedrv_${s}@example.bz`);
  await ctx.prisma.userRole.upsert({
    where: { userId_roleCode: { userId, roleCode: 'DELIVERY_DRIVER' } },
    create: { userId, roleCode: 'DELIVERY_DRIVER', status: 'APPROVED', approvedAt: new Date() },
    update: { status: 'APPROVED', approvedAt: new Date() },
  });
  const profile = await ctx.prisma.driverProfile.create({
    data: {
      userId,
      legalName: 'D River',
      displayName: `AEDrv${s}`,
      phone: '+5016000000',
      homeDistrict: 'BELIZE',
      licenceNumber: `AEDL-${s}`,
      licenceExpiry: FUTURE,
      vehicleOwnership: 'OWNED',
      availability: 'ONLINE',
      isActive: true,
    },
  });
  const vehicle = await ctx.prisma.driverVehicle.create({
    data: {
      driverProfileId: profile.id,
      type: 'CAR',
      make: 'Toyota',
      model: 'Corolla',
      licencePlate: `AE-${s}`.slice(0, 18),
      registrationExpiry: FUTURE,
      insuranceExpiry: FUTURE,
      isActive: true,
      isPrimary: true,
      approvalStatus: 'APPROVED',
    },
  });
  await ctx.prisma.driverServiceArea.create({ data: { driverProfileId: profile.id, district: district as never, isActive: true } });
  return { cookies, userId, driverProfileId: profile.id, vehicleId: vehicle.id };
}

/* ---------------------------------------------------- marketplace delivery */

interface Vendor {
  vendorProfileId: string;
  productId: string;
  inventoryId: string;
}
async function makeVendor(): Promise<Vendor> {
  const s = uniq();
  const { userId } = await registerUser(`aevend_${s}@example.bz`);
  await ctx.prisma.userRole.upsert({
    where: { userId_roleCode: { userId, roleCode: 'VENDOR' } },
    create: { userId, roleCode: 'VENDOR', status: 'APPROVED', approvedAt: new Date() },
    update: { status: 'APPROVED', approvedAt: new Date() },
  });
  const vp = await ctx.prisma.vendorProfile.create({
    data: {
      userId,
      businessName: `AE Store ${s}`,
      slug: `ae-store-${s}`,
      contactEmail: `aev${s}@x.bz`,
      approvalStatus: 'APPROVED',
      storeStatus: 'OPEN',
      settings: { create: { deliveryEnabled: true, pickupEnabled: true } },
      locations: { create: { label: 'Main', addressLine1: '1 St', city: 'Belize City', district: 'BELIZE', isPrimary: true } },
    },
  });
  const product = await ctx.prisma.product.create({
    data: {
      vendorProfileId: vp.id,
      categoryId,
      title: `AEProd ${s}`,
      slug: `aeprod-${s}`,
      sku: `AESKU-${s}`,
      status: 'PUBLISHED',
      priceMinor: 1000n,
      currency: 'BZD',
      inventory: { create: { quantity: 50, reserved: 0 } },
    },
  });
  const inv = await ctx.prisma.inventory.findFirstOrThrow({ where: { productId: product.id } });
  return { vendorProfileId: vp.id, productId: product.id, inventoryId: inv.id };
}

async function makeOrder(vendor: Vendor): Promise<{ deliveryId: string }> {
  const s = uniq();
  const { userId: customerId } = await registerUser(`aecust_${s}@example.bz`);
  await ctx.prisma.inventory.update({ where: { id: vendor.inventoryId }, data: { reserved: { increment: 1 } } });
  const order = await ctx.prisma.order.create({
    data: {
      orderNumber: `AEORD-${s}`,
      userId: customerId,
      status: 'PENDING',
      itemCount: 1,
      subtotalMinor: 1000n,
      deliveryFeeMinor: 500n,
      totalMinor: 1500n,
      addresses: {
        create: { type: 'SHIPPING', fullName: 'C U', phone: '+5010001111', addressLine1: '1 Lane', city: 'Belize City', district: 'BELIZE' },
      },
      vendorOrders: {
        create: {
          orderNumber: `AEORD-${s}-1`,
          vendorProfileId: vendor.vendorProfileId,
          status: 'READY_FOR_PICKUP',
          readyForPickupAt: new Date(),
          deliveryMethod: 'DELIVERY',
          itemCount: 1,
          subtotalMinor: 1000n,
          items: { create: { productId: vendor.productId, productTitle: 'AEProd', unitPriceMinor: 1000n, quantity: 1, subtotalMinor: 1000n } },
          delivery: { create: { status: 'PENDING_ASSIGNMENT', feeMinor: 500n, readyForDispatchAt: new Date() } },
        },
      },
    },
    include: { vendorOrders: { include: { delivery: true } } },
  });
  return { deliveryId: order.vendorOrders[0]!.delivery!.id };
}

async function enableDispatch() {
  const existing = await ctx.prisma.platformSetting.findFirst();
  const data = { dispatchAutomatic: true, dispatchOfferTimeoutSeconds: 90, dispatchMaxOffers: 5, dispatchMaxConcurrentPerDriver: 3 };
  if (existing) await ctx.prisma.platformSetting.update({ where: { id: existing.id }, data });
  else await ctx.prisma.platformSetting.create({ data });
}

/* ------------------------------------------------------- shipping courier */

let hub: Record<string, string> = {};
async function seedNetwork() {
  hub = {};
  for (const h of [
    { code: 'AEMUN', name: 'AE Belize City Municipal Airstrip', district: 'BELIZE', city: 'Belize City', fee: 1000 },
    { code: 'AESPA', name: 'AE San Pedro Airstrip', district: 'BELIZE', city: 'San Pedro', fee: 1500 },
    { code: 'AEPLA', name: 'AE Placencia Airstrip', district: 'STANN_CREEK', city: 'Placencia', fee: 1200 },
  ]) {
    const r = await post(admin, 'admin/logistics/hubs', {
      code: h.code, name: h.name, type: 'AIRSTRIP', district: h.district, city: h.city, modes: ['LAND', 'AIR'],
      courierFeeMinor: h.fee,
    });
    expect(r.status).toBe(201);
    hub[h.code] = r.body.id;
  }
  for (const r of [
    { from: 'AEPLA', to: 'AEMUN', minutes: 45, price: 8000 },
    { from: 'AEMUN', to: 'AESPA', minutes: 20, price: 6000 },
  ]) {
    expect(
      (await post(admin, 'admin/logistics/routes', {
        originHubId: hub[r.from], destinationHubId: hub[r.to], mode: 'AIR', durationMinutes: r.minutes, priceMinor: r.price, carrierName: 'Tropic Air',
      })).status,
    ).toBe(201);
  }
}

const doorToDoor = () => ({
  service: 'DOOR_TO_DOOR',
  origin: { district: 'STANN_CREEK', city: 'Placencia', address: '1 Sidewalk', name: 'Sender', phone: '501-2223333' },
  destination: { district: 'BELIZE', city: 'San Pedro', address: '5 Barrier Reef Drive', name: 'Recipient', phone: '501-4445555' },
  preferredMode: 'AIR',
  description: 'One box',
});

async function bookShipment() {
  const r = await post(customer, 'shipping', { ...doorToDoor(), payWithWallet: true });
  expect(r.status).toBe(201);
  return r.body;
}

const legsOf = (shipmentId: string) => ctx.prisma.shipmentLeg.findMany({ where: { shipmentId }, orderBy: { sequence: 'asc' } });

const assignLeg = (legId: string, d: { driverProfileId: string; vehicleId: string }) =>
  post(admin, `admin/logistics/legs/${legId}/assign`, { driverProfileId: d.driverProfileId, vehicleId: d.vehicleId });

async function disableDispatch() {
  const row = await ctx.prisma.platformSetting.findFirst();
  const data = { dispatchAutomatic: false };
  if (row) await ctx.prisma.platformSetting.update({ where: { id: row.id }, data });
  else await ctx.prisma.platformSetting.create({ data });
}

beforeAll(async () => {
  ctx = await bootApp();
  await resetDb(ctx.prisma);
  await seedRoles(ctx.prisma);
  const a = await seedSuperAdmin(ctx.prisma);
  admin = cookiesOf(await request(ctx.server).post('/api/auth/login').send({ email: a.email, password: a.password }));
  const cat = await ctx.prisma.category.create({ data: { name: 'AcceptEligibility', slug: `ae-${uniq()}` } });
  categoryId = cat.id;
  engine = ctx.app.get(DispatchEngineService);
});

afterAll(async () => {
  await ctx.app.close();
});

/**
 * Full isolation between tests — both surfaces rank/select across EVERY
 * driver row in the table, so a prior test's leftover driver (left ONLINE,
 * or holding a now-REJECTED vehicle) would otherwise silently become a
 * candidate for the next test's dispatch/admin-assign call. Mirrors
 * `shipment-leg-concurrent-writes.integration.spec.ts`'s own beforeEach.
 */
beforeEach(async () => {
  await ctx.prisma.shipmentLegOffer.deleteMany();
  await ctx.prisma.custodyEvent.deleteMany();
  await ctx.prisma.driverEarning.deleteMany();
  await ctx.prisma.shipmentLeg.deleteMany();
  await ctx.prisma.shipment.deleteMany();
  await ctx.prisma.logisticsRoute.deleteMany();
  await ctx.prisma.logisticsHub.deleteMany();
  await ctx.prisma.deliveryAssignment.deleteMany();
  await ctx.prisma.deliveryTimelineEvent.deleteMany();
  await ctx.prisma.orderDelivery.deleteMany();
  await ctx.prisma.driverServiceArea.deleteMany();
  await ctx.prisma.driverVehicle.deleteMany();
  await ctx.prisma.driverProfile.deleteMany();
  const c = await registerUser(`aecustbase_${uniq()}@example.bz`);
  customer = c.cookies;
  await post(admin, 'admin/wallet/test-credit', { userId: c.userId, amountMinor: 100_000, reason: 'MDF-1178 fixture.' });
  await seedBaselineCourierCoverage(ctx.prisma);
});

describe('MDF-1178 — marketplace delivery accept() re-checks eligibility', () => {
  it('refuses a driver who went OFFLINE after being offered the job', async () => {
    await enableDispatch();
    const vendor = await makeVendor();
    const order = await makeOrder(vendor);
    const driver = await makeDriver();
    expect((await engine.dispatch(order.deliveryId)).result).toBe('ASSIGNED');
    const beforeAccept = await ctx.prisma.orderDelivery.findUniqueOrThrow({ where: { id: order.deliveryId } });
    expect(beforeAccept.assignedDriverProfileId).toBe(driver.driverProfileId);

    // Eligible at offer time; goes OFFLINE before answering.
    await ctx.prisma.driverProfile.update({ where: { id: driver.driverProfileId }, data: { availability: 'OFFLINE' } });

    const res = await post(driver.cookies, `driver/jobs/${order.deliveryId}/accept`);
    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/not online/i);

    const d = await ctx.prisma.orderDelivery.findUniqueOrThrow({ where: { id: order.deliveryId } });
    expect(d.status).toBe('ASSIGNED'); // never advanced to DRIVER_ACCEPTED
    expect(d.acceptedAt).toBeNull();
  });

  it('refuses a driver whose vehicle was REJECTED after being offered the job', async () => {
    await enableDispatch();
    const vendor = await makeVendor();
    const order = await makeOrder(vendor);
    const driver = await makeDriver();
    expect((await engine.dispatch(order.deliveryId)).result).toBe('ASSIGNED');

    // Eligible at offer time; the one vehicle on file is rejected before answering.
    await ctx.prisma.driverVehicle.update({ where: { id: driver.vehicleId }, data: { approvalStatus: 'REJECTED' } });

    const res = await post(driver.cookies, `driver/jobs/${order.deliveryId}/accept`);
    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/vehicle/i);

    const d = await ctx.prisma.orderDelivery.findUniqueOrThrow({ where: { id: order.deliveryId } });
    expect(d.status).toBe('ASSIGNED');
    expect(d.acceptedAt).toBeNull();
  });
});

describe('MDF-1178 — shipping courier leg accept() re-checks eligibility', () => {
  it('refuses a driver who went OFFLINE after being offered the leg', async () => {
    await disableDispatch();
    await seedNetwork();
    const shipment = await bookShipment();
    const firstMile = (await legsOf(shipment.id)).find((l) => l.kind === 'FIRST_MILE')!;
    // A FIRST_MILE leg's district is the SHIPMENT's own origin district
    // (STANN_CREEK/Placencia here), not a hub — legOriginDistrict.
    const driver = await makeDriver('STANN_CREEK');
    expect((await assignLeg(firstMile.id, driver)).status).toBe(201);

    await ctx.prisma.driverProfile.update({ where: { id: driver.driverProfileId }, data: { availability: 'OFFLINE' } });

    const res = await post(driver.cookies, `driver/shipping-jobs/${firstMile.id}/accept`);
    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/not online/i);

    const leg = await ctx.prisma.shipmentLeg.findUniqueOrThrow({ where: { id: firstMile.id } });
    expect(leg.courierStatus).toBe('ASSIGNED');
    expect(leg.acceptedAt).toBeNull();
  });

  it('refuses a driver whose vehicle was REJECTED after being offered the leg', async () => {
    await disableDispatch();
    await seedNetwork();
    const shipment = await bookShipment();
    const firstMile = (await legsOf(shipment.id)).find((l) => l.kind === 'FIRST_MILE')!;
    const driver = await makeDriver('STANN_CREEK');
    expect((await assignLeg(firstMile.id, driver)).status).toBe(201);

    await ctx.prisma.driverVehicle.update({ where: { id: driver.vehicleId }, data: { approvalStatus: 'REJECTED' } });

    const res = await post(driver.cookies, `driver/shipping-jobs/${firstMile.id}/accept`);
    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/vehicle/i);

    const leg = await ctx.prisma.shipmentLeg.findUniqueOrThrow({ where: { id: firstMile.id } });
    expect(leg.courierStatus).toBe('ASSIGNED');
    expect(leg.acceptedAt).toBeNull();
  });
});
