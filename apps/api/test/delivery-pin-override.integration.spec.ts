/**
 * MDF-1839 (SHIP/DEL workstream C). `driver-jobs.service.ts`'s
 * `verifyPinOrThrow` has told a locked-out driver "ask an admin to verify
 * this delivery" / "ask an admin to verify" since the pickup/delivery PIN
 * lockout was built, and `VerificationStatus.OVERRIDDEN` has existed the
 * whole time as the value that promise points at — but no admin write path
 * to it ever existed on `OrderDelivery`. This proves the gap existed (a
 * locked delivery had no recovery at all) and that
 * `POST /admin/deliveries/:id/pins/override` closes it, without touching
 * the PIN comparison itself or the delivery's own lifecycle status.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { bootApp, cookiesOf, resetDb, seedRoles, seedSuperAdmin, type TestContext } from './helpers';

let ctx: TestContext;
let adminCookies: string[];
let categoryId: string;
let seq = 0;
const uniq = () => `${(seq += 1).toString(36)}${Date.now().toString(36)}`;
const FUTURE = new Date(Date.now() + 365 * 24 * 3600 * 1000);

const get = (c: string[], p: string) => request(ctx.server).get(`/api/${p}`).set('Cookie', c);
const post = (c: string[], p: string, b: object | string = {}) => request(ctx.server).post(`/api/${p}`).set('Cookie', c).send(b);

async function login(email: string, password: string): Promise<string[]> {
  const res = await request(ctx.server).post('/api/auth/login').send({ email, password });
  expect(res.status).toBe(201);
  return cookiesOf(res);
}
async function registerCustomer(email: string): Promise<{ cookies: string[]; userId: string }> {
  const reg = await request(ctx.server).post('/api/auth/register').send({ email, password: 'CustomerPass123', firstName: 'C', lastName: 'U', acceptedTerms: true });
  expect(reg.status).toBe(201);
  const user = await ctx.prisma.user.findUniqueOrThrow({ where: { email } });
  return { cookies: cookiesOf(reg), userId: user.id };
}

interface Vendor {
  vendorProfileId: string;
  vendorCookies: string[];
  productId: string;
  inventoryId: string;
}
async function makeVendor(): Promise<Vendor> {
  const s = uniq();
  const { userId, cookies } = await registerCustomer(`vend_${s}@example.bz`);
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
  const inv = await ctx.prisma.inventory.findFirstOrThrow({ where: { productId: product.id } });
  return { vendorProfileId: vp.id, vendorCookies: cookies, productId: product.id, inventoryId: inv.id };
}

interface DeliveryOrder {
  deliveryId: string;
  customerCookies: string[];
}
async function makeDeliveryOrder(vendor: Vendor): Promise<DeliveryOrder> {
  const s = uniq();
  const { userId: customerId, cookies: customerCookies } = await registerCustomer(`cust_${s}@example.bz`);
  await ctx.prisma.inventory.update({ where: { id: vendor.inventoryId }, data: { reserved: { increment: 2 } } });
  const num = `ORD-${s}`;
  const order = await ctx.prisma.order.create({
    data: {
      orderNumber: num,
      userId: customerId,
      status: 'PENDING',
      itemCount: 2,
      subtotalMinor: 2000n,
      deliveryFeeMinor: 500n,
      totalMinor: 2500n,
      addresses: { create: { type: 'SHIPPING', fullName: 'Cust Omer', phone: '+5017770000', addressLine1: '5 Ave', city: 'Belize City', district: 'BELIZE' } },
      vendorOrders: {
        create: {
          orderNumber: `${num}-1`,
          vendorProfileId: vendor.vendorProfileId,
          status: 'PENDING',
          deliveryMethod: 'DELIVERY',
          itemCount: 2,
          subtotalMinor: 2000n,
          items: { create: { productId: vendor.productId, productTitle: 'Prod', unitPriceMinor: 1000n, quantity: 2, subtotalMinor: 2000n } },
          delivery: { create: { status: 'PENDING_ASSIGNMENT', feeMinor: 500n } },
        },
      },
    },
    include: { vendorOrders: { include: { delivery: true } } },
  });
  return { deliveryId: order.vendorOrders[0]!.delivery!.id, customerCookies };
}

interface Driver {
  cookies: string[];
  userId: string;
  driverProfileId: string;
  vehicleId: string;
}
async function makeDriver(): Promise<Driver> {
  const s = uniq();
  const { cookies, userId } = await registerCustomer(`drv_${s}@example.bz`);
  await ctx.prisma.userRole.upsert({
    where: { userId_roleCode: { userId, roleCode: 'DELIVERY_DRIVER' } },
    create: { userId, roleCode: 'DELIVERY_DRIVER', status: 'APPROVED', approvedAt: new Date() },
    update: { status: 'APPROVED', approvedAt: new Date() },
  });
  const profile = await ctx.prisma.driverProfile.create({
    data: { userId, legalName: 'D River', displayName: `Drv${s}`, phone: '+5016000000', homeDistrict: 'BELIZE', licenceNumber: `DL-${s}`, licenceExpiry: FUTURE, vehicleOwnership: 'OWNED', availability: 'ONLINE', isActive: true },
  });
  const vehicle = await ctx.prisma.driverVehicle.create({
    data: { driverProfileId: profile.id, type: 'CAR', make: 'Toyota', model: 'Corolla', licencePlate: `BZ-${s}`.slice(0, 18), registrationExpiry: FUTURE, insuranceExpiry: FUTURE, isActive: true, isPrimary: true, approvalStatus: 'APPROVED' },
  });
  await ctx.prisma.driverServiceArea.create({ data: { driverProfileId: profile.id, district: 'BELIZE', isActive: true } });
  return { cookies, userId, driverProfileId: profile.id, vehicleId: vehicle.id };
}

/** Vendor + order + driver, assigned and accepted (DRIVER_ACCEPTED) — the
 *  pickup PIN has not been attempted yet. */
async function deliveryAccepted() {
  const vendor = await makeVendor();
  const order = await makeDeliveryOrder(vendor);
  const driver = await makeDriver();
  const assign = await post(adminCookies, `admin/deliveries/${order.deliveryId}/assign`, { driverProfileId: driver.driverProfileId, vehicleId: driver.vehicleId });
  expect(assign.status).toBe(201);
  expect((await post(driver.cookies, `driver/jobs/${order.deliveryId}/accept`)).status).toBe(201);
  return { vendor, order, driver };
}

/** Same, but driven through to ARRIVING with a real (correct) pickup, so only
 *  the delivery PIN remains unverified. */
async function deliveryArriving() {
  const ctx2 = await deliveryAccepted();
  const pinRes = await get(ctx2.vendor.vendorCookies, `vendor/deliveries/${ctx2.order.deliveryId}/pickup-pin`);
  expect((await post(ctx2.driver.cookies, `driver/jobs/${ctx2.order.deliveryId}/confirm-pickup`, { pin: pinRes.body.pickupPin })).status).toBe(201);
  expect((await post(ctx2.driver.cookies, `driver/jobs/${ctx2.order.deliveryId}/in-transit`)).status).toBe(201);
  expect((await post(ctx2.driver.cookies, `driver/jobs/${ctx2.order.deliveryId}/arriving`)).status).toBe(201);
  return ctx2;
}

beforeAll(async () => {
  ctx = await bootApp();
  await resetDb(ctx.prisma);
  await seedRoles(ctx.prisma);
  const admin = await seedSuperAdmin(ctx.prisma);
  adminCookies = await login(admin.email, admin.password);
  const cat = await ctx.prisma.category.create({ data: { name: 'General', slug: `gen-${uniq()}` } });
  categoryId = cat.id;
});
afterAll(async () => {
  await ctx.app.close();
});

describe('MDF-1839: a locked pickup/delivery PIN had no admin recovery — now it does', () => {
  it('5 wrong pickup-PIN attempts lock it FAILED, and a 6th attempt (even with no further guessing) stays refused', async () => {
    const { order, driver } = await deliveryAccepted();
    for (let i = 0; i < 4; i++) {
      const res = await post(driver.cookies, `driver/jobs/${order.deliveryId}/confirm-pickup`, { pin: '0000' });
      expect(res.status).toBe(400);
    }
    const locking = await post(driver.cookies, `driver/jobs/${order.deliveryId}/confirm-pickup`, { pin: '0000' });
    expect(locking.status).toBe(400);
    expect(locking.body.message).toMatch(/locked.*ask an admin/i);

    const row = await ctx.prisma.orderDelivery.findUniqueOrThrow({ where: { id: order.deliveryId } });
    expect(row.pickupVerificationStatus).toBe('FAILED');
    expect(row.pickupPinAttempts).toBe(5);
    expect(row.status).toBe('DRIVER_ACCEPTED'); // the lock blocks the PIN check, not the state machine

    // Before this change there was no way past this for anyone, including
    // an admin: a 6th attempt stays refused by the MAX_ATTEMPTS guard before
    // any comparison runs — even the REAL code would not get through here.
    const extra = await post(driver.cookies, `driver/jobs/${order.deliveryId}/confirm-pickup`, { pin: row.pickupPin ?? '0000' });
    expect(extra.status).toBe(400);
    expect(extra.body.message).toMatch(/too many/i);
  });

  it('admin override requires the lock (FAILED) — refuses on a PIN that was never even attempted', async () => {
    const { order } = await deliveryAccepted();
    const res = await post(adminCookies, `admin/deliveries/${order.deliveryId}/pins/override`, { kind: 'pickup', reason: 'testing the guard' });
    expect(res.status).toBe(409);
    expect(res.body.message).toMatch(/not locked/i);
  });

  it('admin override requires a reason', async () => {
    const { order, driver } = await deliveryAccepted();
    await lockPickup(driver, order.deliveryId);
    const res = await post(adminCookies, `admin/deliveries/${order.deliveryId}/pins/override`, { kind: 'pickup' });
    expect(res.status).toBe(400);
  });

  it('a driver (no admin permission) cannot call the override endpoint', async () => {
    const { order, driver } = await deliveryAccepted();
    await lockPickup(driver, order.deliveryId);
    const res = await post(driver.cookies, `admin/deliveries/${order.deliveryId}/pins/override`, { kind: 'pickup', reason: 'I will just do it myself' });
    expect(res.status).toBe(403);
    const row = await ctx.prisma.orderDelivery.findUniqueOrThrow({ where: { id: order.deliveryId } });
    expect(row.pickupVerificationStatus).toBe('FAILED'); // unchanged
  });

  it('clears a locked pickup PIN end to end: FAILED -> OVERRIDDEN -> the driver proceeds with ANY code, no PIN re-guess needed', async () => {
    const { order, driver } = await deliveryAccepted();
    await lockPickup(driver, order.deliveryId);

    const override = await post(adminCookies, `admin/deliveries/${order.deliveryId}/pins/override`, { kind: 'pickup', reason: 'Called the vendor, confirmed pickup happened' });
    expect(override.status).toBe(201);

    const afterOverride = await ctx.prisma.orderDelivery.findUniqueOrThrow({ where: { id: order.deliveryId } });
    expect(afterOverride.pickupVerificationStatus).toBe('OVERRIDDEN');
    expect(afterOverride.status).toBe('DRIVER_ACCEPTED'); // the override itself does not advance the lifecycle

    const audit = await ctx.prisma.auditLog.findFirst({ where: { action: 'DELIVERY_PICKUP_PIN_OVERRIDDEN' }, orderBy: { createdAt: 'desc' } });
    expect(audit).not.toBeNull();
    expect(audit!.reason).toBe('Called the vendor, confirmed pickup happened');
    expect((audit!.newValue as Record<string, unknown>).deliveryId).toBe(order.deliveryId);

    const timeline = await ctx.prisma.deliveryTimelineEvent.findFirst({ where: { orderDeliveryId: order.deliveryId, event: 'PICKUP_PIN_OVERRIDDEN' } });
    expect(timeline).not.toBeNull();
    expect(timeline!.actorRole).toBe('ADMIN');

    // The driver's own next confirm-pickup call succeeds with an arbitrary
    // code — verifyPinOrThrow never reaches the comparison once OVERRIDDEN.
    const confirm = await post(driver.cookies, `driver/jobs/${order.deliveryId}/confirm-pickup`, { pin: '9999' });
    expect(confirm.status).toBe(201);
    expect(confirm.body.status).toBe('PICKUP_CONFIRMED');
  });

  it('clears a locked DELIVERY PIN at ARRIVING the same way, and the job still reaches DELIVERED', async () => {
    const { order, driver } = await deliveryArriving();
    for (let i = 0; i < 5; i++) {
      await post(driver.cookies, `driver/jobs/${order.deliveryId}/confirm-delivery`, { pin: '1111', recipientName: 'Nobody Yet' });
    }
    const locked = await ctx.prisma.orderDelivery.findUniqueOrThrow({ where: { id: order.deliveryId } });
    expect(locked.deliveryVerificationStatus).toBe('FAILED');
    expect(locked.status).toBe('ARRIVING');

    const override = await post(adminCookies, `admin/deliveries/${order.deliveryId}/pins/override`, { kind: 'delivery', reason: 'Recipient confirmed receipt by phone' });
    expect(override.status).toBe(201);

    const confirm = await post(driver.cookies, `driver/jobs/${order.deliveryId}/confirm-delivery`, { pin: '0000', recipientName: 'Jane Doe' });
    expect(confirm.status).toBe(201);
    expect(confirm.body.status).toBe('DELIVERED');

    const audit = await ctx.prisma.auditLog.findFirst({ where: { action: 'DELIVERY_DELIVERY_PIN_OVERRIDDEN' }, orderBy: { createdAt: 'desc' } });
    expect(audit).not.toBeNull();
  });

  it('a second, racing override on an already-OVERRIDDEN pickup PIN is refused, not silently repeated', async () => {
    const { order, driver } = await deliveryAccepted();
    await lockPickup(driver, order.deliveryId);
    const first = await post(adminCookies, `admin/deliveries/${order.deliveryId}/pins/override`, { kind: 'pickup', reason: 'first' });
    expect(first.status).toBe(201);
    const second = await post(adminCookies, `admin/deliveries/${order.deliveryId}/pins/override`, { kind: 'pickup', reason: 'second, too late' });
    expect(second.status).toBe(409);
  });
});

async function lockPickup(driver: Driver, deliveryId: string) {
  for (let i = 0; i < 5; i++) {
    await post(driver.cookies, `driver/jobs/${deliveryId}/confirm-pickup`, { pin: '0000' });
  }
}
