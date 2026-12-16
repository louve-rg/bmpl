/**
 * MDF-1806 — the delivery and pickup PIN endpoints before a driver is assigned.
 *
 * `OrderDelivery.deliveryPin` and `.pickupPin` are nullable and are written
 * only when an assignment is made (admin assign/reassign, or a driver claiming
 * the job). `GET /deliveries/:id/pin` and `GET /vendor/deliveries/:id/pickup-pin`
 * return those columns straight through, so both answer `null` for the whole
 * pre-dispatch window.
 *
 * The web clients typed both as a non-null `string`, so nothing ever flagged
 * that the customer tracker and the vendor panel were offering a reveal button
 * with nothing behind it. This spec pins the serializer contract those types
 * now match, and the facts the fixed UI gate depends on:
 *
 *  1. pre-dispatch: both PINs are null, and both endpoints still answer 200
 *     (the reveal is not an error case, there is simply nothing to reveal);
 *  2. once assigned: both PINs are real codes — the positive control, without
 *     which assertion (1) would also hold if the endpoints were simply broken;
 *  3. after a decline: the row KEEPS the old PINs while `driver` goes back to
 *     null. That is why the UI gates on "a driver holds this delivery" and not
 *     on "the row has a PIN" — the latter would hand out a dead code.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { DELIVERY_PIN_LENGTH, DRIVER_OPEN_STATUSES, type DeliveryStatus } from '@bmpl/shared';
import { bootApp, cookiesOf, resetDb, seedRoles, seedSuperAdmin, type TestContext } from './helpers';

let ctx: TestContext;
let adminCookies: string[];
let categoryId: string;
let seq = 0;
const uniq = () => `${(seq += 1).toString(36)}${Date.now().toString(36)}`;
const FUTURE = new Date(Date.now() + 365 * 24 * 3600 * 1000);

const get = (c: string[], p: string) => request(ctx.server).get(`/api/${p}`).set('Cookie', c);
const post = (c: string[], p: string, b: object | string = {}) =>
  request(ctx.server).post(`/api/${p}`).set('Cookie', c).send(b);
const patchOps = (b: object) =>
  request(ctx.server).patch('/api/admin/ops/settings').set('Cookie', adminCookies).send(b);

async function login(email: string, password: string): Promise<string[]> {
  const res = await request(ctx.server).post('/api/auth/login').send({ email, password });
  expect(res.status).toBe(201);
  return cookiesOf(res);
}

async function registerCustomer(email: string): Promise<{ cookies: string[]; userId: string }> {
  const reg = await request(ctx.server)
    .post('/api/auth/register')
    .send({ email, password: 'CustomerPass123', firstName: 'C', lastName: 'U', acceptedTerms: true });
  expect(reg.status).toBe(201);
  const user = await ctx.prisma.user.findUniqueOrThrow({ where: { email } });
  return { cookies: cookiesOf(reg), userId: user.id };
}

/** Vendor + published product with stock and delivery enabled. */
async function makeVendor() {
  const s = uniq();
  const { userId, cookies } = await registerCustomer(`pin_v${s}@example.bz`);
  await ctx.prisma.userRole.create({ data: { userId, roleCode: 'VENDOR', status: 'APPROVED', approvedAt: new Date() } });
  const vp = await ctx.prisma.vendorProfile.create({
    data: {
      userId,
      businessName: `Pin Store ${s}`,
      slug: `pin-store-${s}`,
      contactEmail: `pv${s}@x.bz`,
      approvalStatus: 'APPROVED',
      storeStatus: 'OPEN',
      settings: { create: { deliveryEnabled: true, pickupEnabled: true, baseDeliveryFeeMinor: 500n } },
      locations: { create: { label: 'Main', addressLine1: '1 St', city: 'Belize City', district: 'BELIZE', isPrimary: true } },
    },
  });
  const product = await ctx.prisma.product.create({
    data: {
      vendorProfileId: vp.id,
      categoryId,
      title: `Pin Prod ${s}`,
      slug: `pin-prod-${s}`,
      sku: `PP-${s}`,
      status: 'PUBLISHED',
      priceMinor: 1000n,
      currency: 'BZD',
      inventory: { create: { quantity: 10, reserved: 0 } },
    },
  });
  return { vendorProfileId: vp.id, vendorCookies: cookies, productId: product.id };
}

/** Approved ONLINE driver with an approved vehicle and a BELIZE service area. */
async function makeDriver() {
  const s = uniq();
  const { userId, cookies } = await registerCustomer(`pin_d${s}@example.bz`);
  await ctx.prisma.userRole.create({ data: { userId, roleCode: 'DELIVERY_DRIVER', status: 'APPROVED', approvedAt: new Date() } });
  const profile = await ctx.prisma.driverProfile.create({
    data: {
      userId,
      legalName: 'D River',
      displayName: `PinDrv${s}`,
      phone: '+5016000000',
      homeDistrict: 'BELIZE',
      licenceNumber: `DL-${s}`,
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
      licencePlate: `BZ-${s}`.slice(0, 18),
      registrationExpiry: FUTURE,
      insuranceExpiry: FUTURE,
      isActive: true,
      isPrimary: true,
      approvalStatus: 'APPROVED',
    },
  });
  await ctx.prisma.driverServiceArea.create({ data: { driverProfileId: profile.id, district: 'BELIZE', isActive: true } });
  return { driverProfileId: profile.id, vehicleId: vehicle.id, cookies };
}

/** Product-path DELIVERY order: cart -> checkout. */
async function checkoutDeliveryOrder(vendor: Awaited<ReturnType<typeof makeVendor>>) {
  const s = uniq();
  const customer = await registerCustomer(`pin_c${s}@example.bz`);
  await post(customer.cookies, 'cart/items', { productId: vendor.productId, quantity: 1 }).expect(201);
  const res = await post(customer.cookies, 'checkout', {
    vendors: [{ vendorProfileId: vendor.vendorProfileId, deliveryMethod: 'DELIVERY' }],
    deliveryAddress: { fullName: 'Pin Customer', phone: '+5017770000', addressLine1: '5 Ave', city: 'Belize City', district: 'BELIZE' },
  }).expect(201);
  const vo = res.body.vendorOrders[0];
  return { customer, vendorOrderId: vo.id as string, deliveryId: vo.delivery.id as string };
}

beforeAll(async () => {
  ctx = await bootApp();
  await resetDb(ctx.prisma);
  await seedRoles(ctx.prisma);
  const admin = await seedSuperAdmin(ctx.prisma);
  adminCookies = await login(admin.email, admin.password);
  const cat = await ctx.prisma.category.create({ data: { name: 'Pin General', slug: `pin-gen-${uniq()}` } });
  categoryId = cat.id;
  // Deterministic baseline: manual dispatch, so nothing is assigned behind us.
  await patchOps({ dispatchAutomatic: false }).expect(200);
});

afterAll(async () => {
  await ctx.app.close();
});

describe('a delivery nobody holds yet has no PIN to reveal', () => {
  it('answers 200 with a null delivery PIN for the customer, and a null pickup PIN for the vendor', async () => {
    const vendor = await makeVendor();
    const { customer, deliveryId } = await checkoutDeliveryOrder(vendor);

    const mine = await get(customer.cookies, `deliveries/${deliveryId}`).expect(200);
    expect(mine.body.status).toBe('PENDING_ASSIGNMENT');
    expect(mine.body.driver).toBeNull();

    // Not an error — the reveal route works, there is simply no code yet.
    const custPin = await get(customer.cookies, `deliveries/${deliveryId}/pin`).expect(200);
    expect(custPin.body.deliveryPin).toBeNull();
    expect(custPin.body.status).toBe('PENDING_ASSIGNMENT');
    expect(custPin.body.verificationStatus).toBe('PENDING');

    const vendPin = await get(vendor.vendorCookies, `vendor/deliveries/${deliveryId}/pickup-pin`).expect(200);
    expect(vendPin.body.pickupPin).toBeNull();
    expect(vendPin.body.status).toBe('PENDING_ASSIGNMENT');
    expect(vendPin.body.verificationStatus).toBe('PENDING');
  });

  it('is still null once the vendor has marked the order ready — packing does not mint a code', async () => {
    const vendor = await makeVendor();
    const { customer, vendorOrderId, deliveryId } = await checkoutDeliveryOrder(vendor);
    await post(vendor.vendorCookies, `vendor/orders/${vendorOrderId}/ready`).expect(201);

    const custPin = await get(customer.cookies, `deliveries/${deliveryId}/pin`).expect(200);
    expect(custPin.body.deliveryPin).toBeNull();
    const vendPin = await get(vendor.vendorCookies, `vendor/deliveries/${deliveryId}/pickup-pin`).expect(200);
    expect(vendPin.body.pickupPin).toBeNull();
  });
});

/* POSITIVE CONTROL. Without this, every null assertion above would hold just
   as well if these two routes were broken outright. */
describe('assignment is what mints the codes', () => {
  it('returns a real code to each party the moment a driver is assigned', async () => {
    const vendor = await makeVendor();
    const driver = await makeDriver();
    const { customer, vendorOrderId, deliveryId } = await checkoutDeliveryOrder(vendor);
    await post(vendor.vendorCookies, `vendor/orders/${vendorOrderId}/ready`).expect(201);

    // Null immediately before, a code immediately after — the same delivery,
    // the same two routes, one assignment in between.
    expect((await get(customer.cookies, `deliveries/${deliveryId}/pin`).expect(200)).body.deliveryPin).toBeNull();

    await post(adminCookies, `admin/deliveries/${deliveryId}/assign`, {
      driverProfileId: driver.driverProfileId,
      vehicleId: driver.vehicleId,
    }).expect(201);

    const custPin = await get(customer.cookies, `deliveries/${deliveryId}/pin`).expect(200);
    expect(custPin.body.deliveryPin).toMatch(new RegExp(`^\\d{${DELIVERY_PIN_LENGTH}}$`));
    expect(custPin.body.status).toBe('ASSIGNED');

    const vendPin = await get(vendor.vendorCookies, `vendor/deliveries/${deliveryId}/pickup-pin`).expect(200);
    expect(vendPin.body.pickupPin).toMatch(new RegExp(`^\\d{${DELIVERY_PIN_LENGTH}}$`));

    // The two codes are distinct: the vendor's hand-off code is not the
    // recipient's door code.
    expect(vendPin.body.pickupPin).not.toBe(custPin.body.deliveryPin);

    // And the delivery now names a driver — the fact the UI gate reads.
    expect((await get(customer.cookies, `deliveries/${deliveryId}`).expect(200)).body.driver).not.toBeNull();
  });
});

describe('a cancelled delivery keeps both its driver and its code (MDF-1809)', () => {
  it('still names the driver and still returns the PIN after an admin cancels', async () => {
    const vendor = await makeVendor();
    const driver = await makeDriver();
    const { customer, vendorOrderId, deliveryId } = await checkoutDeliveryOrder(vendor);
    await post(vendor.vendorCookies, `vendor/orders/${vendorOrderId}/ready`).expect(201);
    await post(adminCookies, `admin/deliveries/${deliveryId}/assign`, {
      driverProfileId: driver.driverProfileId,
      vehicleId: driver.vehicleId,
    }).expect(201);

    const assignedPin = (await get(customer.cookies, `deliveries/${deliveryId}/pin`).expect(200)).body.deliveryPin;
    expect(assignedPin).toMatch(new RegExp(`^\\d{${DELIVERY_PIN_LENGTH}}$`));

    await post(adminCookies, `admin/deliveries/${deliveryId}/cancel`, { reason: 'Customer changed their mind' }).expect(201);

    // Unlike DECLINE, cancel clears NEITHER the driver NOR the PIN. Both are
    // asserted because the fix depends on both: a cancelled delivery still
    // reads as driver-held, which is why a gate asking only "does a driver
    // hold this?" would keep offering the code, and the code is genuinely
    // still there to be offered.
    const detail = await get(customer.cookies, `deliveries/${deliveryId}`).expect(200);
    expect(detail.body.status).toBe('CANCELLED');
    expect(detail.body.driver).not.toBeNull();

    const afterCancel = await get(customer.cookies, `deliveries/${deliveryId}/pin`).expect(200);
    expect(afterCancel.body.status).toBe('CANCELLED');
    expect(afterCancel.body.deliveryPin).toBe(assignedPin);

    const vendorAfter = await get(vendor.vendorCookies, `vendor/deliveries/${deliveryId}/pickup-pin`).expect(200);
    expect(vendorAfter.body.status).toBe('CANCELLED');
    expect(vendorAfter.body.pickupPin).toMatch(new RegExp(`^\\d{${DELIVERY_PIN_LENGTH}}$`));
  });

  it('is excluded from the driver open workload, so the dead row costs the driver nothing', async () => {
    // Why this matters, and why MDF-1809 is a display fix and not a service
    // change: retaining the driver on a cancelled row is only harmful if
    // something treats the row as live work. The dispatch engine's workload
    // count and the driver feeds both filter by status, so they do not.
    // Clearing assignedDriverProfileId would instead destroy the record of who
    // held the delivery when it was cancelled - which cancel itself reads, to
    // notify that driver.
    const vendor = await makeVendor();
    const driver = await makeDriver();
    const { vendorOrderId, deliveryId } = await checkoutDeliveryOrder(vendor);
    await post(vendor.vendorCookies, `vendor/orders/${vendorOrderId}/ready`).expect(201);
    await post(adminCookies, `admin/deliveries/${deliveryId}/assign`, {
      driverProfileId: driver.driverProfileId,
      vehicleId: driver.vehicleId,
    }).expect(201);
    await post(adminCookies, `admin/deliveries/${deliveryId}/cancel`, { reason: 'Store closed' }).expect(201);

    const openWorkload = await ctx.prisma.orderDelivery.count({
      where: {
        assignedDriverProfileId: driver.driverProfileId,
        status: { in: DRIVER_OPEN_STATUSES as DeliveryStatus[] },
      },
    });
    expect(openWorkload).toBe(0);

    // The row itself still points at the driver - it is the STATUS that takes
    // it off the driver's plate, not the absence of a driver.
    const row = await ctx.prisma.orderDelivery.findUniqueOrThrow({
      where: { id: deliveryId },
      select: { assignedDriverProfileId: true, status: true },
    });
    expect(row.status).toBe('CANCELLED');
    expect(row.assignedDriverProfileId).toBe(driver.driverProfileId);
  });
});

describe('a declined assignment leaves a dead code behind', () => {
  it('keeps the old PINs on the row while the driver goes back to null', async () => {
    const vendor = await makeVendor();
    const driver = await makeDriver();
    const { customer, vendorOrderId, deliveryId } = await checkoutDeliveryOrder(vendor);
    await post(vendor.vendorCookies, `vendor/orders/${vendorOrderId}/ready`).expect(201);
    await post(adminCookies, `admin/deliveries/${deliveryId}/assign`, {
      driverProfileId: driver.driverProfileId,
      vehicleId: driver.vehicleId,
    }).expect(201);

    const assignedPin = (await get(customer.cookies, `deliveries/${deliveryId}/pin`).expect(200)).body.deliveryPin;
    expect(assignedPin).toMatch(new RegExp(`^\\d{${DELIVERY_PIN_LENGTH}}$`));

    await post(driver.cookies, `driver/jobs/${deliveryId}/decline`, { reason: 'Too far' }).expect(201);

    // The code survives the decline: it is the PIN of an assignment that no
    // longer exists, and the next assignment will replace it with a different
    // one. So "the row has a PIN" does NOT mean "there is a code to show".
    const afterDecline = await get(customer.cookies, `deliveries/${deliveryId}/pin`).expect(200);
    expect(afterDecline.body.status).toBe('DRIVER_DECLINED');
    expect(afterDecline.body.deliveryPin).toBe(assignedPin);

    // `driver` is the fact that actually tracks the live assignment, which is
    // why the tracker and the vendor panel gate the reveal on it.
    const detail = await get(customer.cookies, `deliveries/${deliveryId}`).expect(200);
    expect(detail.body.status).toBe('DRIVER_DECLINED');
    expect(detail.body.driver).toBeNull();
  });
});
