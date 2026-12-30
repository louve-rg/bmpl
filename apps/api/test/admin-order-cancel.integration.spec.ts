/**
 * WS6 - admin order resolution, against real Postgres.
 *
 * The defect this closes: POST /admin/orders/:id/release-reservations frees
 * stock and cancels the payment but leaves Order.status and the vendor orders
 * live, and cancelOwn is customer-only and needs every vendor order PENDING,
 * so an order stuck mid-fulfilment could not be resolved by anyone. The admin
 * cancel takes such an order to a genuinely terminal state, with cancelOwn's
 * money behaviour (the existing escrow return) and not one coin more, and it
 * keeps the post-collection refusal: an admin may not cancel goods a customer
 * already has or a driver is already carrying.
 *
 * Synthetic data only; the fixture helpers mirror order-released-guard.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { bootApp, cookiesOf, resetDb, seedLimitedAdmin, seedRoles, seedSuperAdmin, type TestContext } from './helpers';

let ctx: TestContext;
let adminCookies: string[];
let adminUserId: string;
let categoryId: string;
let seq = 0;
const uniq = () => `${(seq += 1).toString(36)}${Date.now().toString(36)}`;
const FUNDED = 100_000;

const post = (c: string[], p: string, b: object | string = {}) => request(ctx.server).post(`/api/${p}`).set('Cookie', c).send(b);
const get = (c: string[], p: string) => request(ctx.server).get(`/api/${p}`).set('Cookie', c);
const FUTURE = new Date(Date.now() + 365 * 24 * 3600 * 1000);

async function login(email: string, password: string): Promise<string[]> {
  const res = await request(ctx.server).post('/api/auth/login').send({ email, password });
  expect(res.status).toBe(201);
  return cookiesOf(res);
}
async function registerCustomer(email: string): Promise<{ cookies: string[]; userId: string; email: string }> {
  const reg = await request(ctx.server).post('/api/auth/register').send({ email, password: 'CustomerPass123', firstName: 'C', lastName: 'U', acceptedTerms: true });
  expect(reg.status).toBe(201);
  const user = await ctx.prisma.user.findUniqueOrThrow({ where: { email } });
  return { cookies: cookiesOf(reg), userId: user.id, email };
}

async function makeVendor() {
  const s = uniq();
  const { userId, cookies } = await registerCustomer(`aocv${s}@example.bz`);
  await ctx.prisma.userRole.create({ data: { userId, roleCode: 'VENDOR', status: 'APPROVED', approvedAt: new Date() } });
  const vp = await ctx.prisma.vendorProfile.create({
    data: {
      userId,
      businessName: `Cancel Store ${s}`,
      slug: `cancel-store-${s}`,
      contactEmail: `aocv${s}@x.bz`,
      approvalStatus: 'APPROVED',
      storeStatus: 'OPEN',
      settings: { create: { deliveryEnabled: true, pickupEnabled: true, baseDeliveryFeeMinor: 500n } },
      locations: { create: { label: 'Main', addressLine1: '1 St', city: 'Belize City', district: 'BELIZE', isPrimary: true } },
    },
  });
  const product = await ctx.prisma.product.create({
    data: { vendorProfileId: vp.id, categoryId, title: `Cancel Prod ${s}`, slug: `cancel-prod-${s}`, sku: `CP-${s}`, status: 'PUBLISHED', priceMinor: 1000n, currency: 'BZD', inventory: { create: { quantity: 10, reserved: 0 } } },
  });
  return { vendorProfileId: vp.id, vendorCookies: cookies, productId: product.id };
}

async function checkout(vendor: Awaited<ReturnType<typeof makeVendor>>, deliveryMethod: 'DELIVERY' | 'PICKUP') {
  const s = uniq();
  const customer = await registerCustomer(`aocc${s}@example.bz`);
  await post(adminCookies, 'admin/wallet/test-credit', { userId: customer.userId, amountMinor: FUNDED, reason: 'Admin-cancel fixture.' });
  await post(customer.cookies, 'cart/items', { productId: vendor.productId, quantity: 2 }).expect(201);
  const res = await post(customer.cookies, 'checkout', {
    vendors: [{ vendorProfileId: vendor.vendorProfileId, deliveryMethod }],
    deliveryAddress: { fullName: 'Cancel Customer', phone: '+5017770000', addressLine1: '5 Ave', city: 'Belize City', district: 'BELIZE' },
    payWithWallet: true,
  }).expect(201);
  return { customer, orderId: res.body.id as string };
}

const orderRow = (orderId: string) => ctx.prisma.order.findUniqueOrThrow({ where: { id: orderId }, include: { vendorOrders: true, payment: { include: { holds: true } } } });
const vendorOrderOf = async (orderId: string) => (await orderRow(orderId)).vendorOrders[0]!;
const inventoryOf = (productId: string) => ctx.prisma.inventory.findFirstOrThrow({ where: { productId } });
const deliveryOf = (orderId: string) => ctx.prisma.orderDelivery.findFirstOrThrow({ where: { vendorOrder: { orderId } } });
const cancel = (orderId: string, body: object = { reason: 'Stuck order, resolving it.' }, cookies = adminCookies) => post(cookies, `admin/orders/${orderId}/cancel`, body);
const walletOf = (userId: string) => ctx.prisma.walletAccount.findFirstOrThrow({ where: { userId, type: 'USER', currency: 'BZD' } });
const ledgerNet = async () => {
  const rows = await ctx.prisma.walletLedgerEntry.findMany({ select: { direction: true, amountMinor: true } });
  return rows.reduce((s, e) => s + (e.direction === 'CREDIT' ? e.amountMinor : -e.amountMinor), 0n);
};
const balanceOf = async (userId: string) => {
  const w = await walletOf(userId);
  const rows = await ctx.prisma.walletLedgerEntry.findMany({ where: { accountId: w.id }, select: { direction: true, amountMinor: true } });
  return Number(rows.reduce((s, e) => s + (e.direction === 'CREDIT' ? e.amountMinor : -e.amountMinor), 0n));
};

interface Driver {
  userId: string;
  cookies: string[];
  driverProfileId: string;
  vehicleId: string;
}
async function makeDriver(): Promise<Driver> {
  const s = uniq();
  const { cookies, userId } = await registerCustomer(`aocdrv${s}@example.bz`);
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
  return { userId, cookies, driverProfileId: profile.id, vehicleId: vehicle.id };
}

/** Ready a DELIVERY order and drive its delivery to `stopAt`. */
async function dispatched(vendor: Awaited<ReturnType<typeof makeVendor>>, stopAt: 'PENDING_ASSIGNMENT' | 'DRIVER_ACCEPTED' | 'IN_TRANSIT' | 'DELIVERED') {
  const { customer, orderId } = await checkout(vendor, 'DELIVERY');
  const vo = await vendorOrderOf(orderId);
  expect((await post(vendor.vendorCookies, `vendor/orders/${vo.id}/start-preparing`)).status).toBe(201);
  expect((await post(vendor.vendorCookies, `vendor/orders/${vo.id}/ready`)).status).toBe(201);
  const delivery = await deliveryOf(orderId);
  if (stopAt === 'PENDING_ASSIGNMENT') return { customer, orderId, delivery };
  const driver = await makeDriver();
  expect((await post(adminCookies, `admin/deliveries/${delivery.id}/assign`, { driverProfileId: driver.driverProfileId, vehicleId: driver.vehicleId })).status).toBe(201);
  expect((await post(driver.cookies, `driver/jobs/${delivery.id}/accept`)).status).toBe(201);
  if (stopAt === 'DRIVER_ACCEPTED') return { customer, orderId, delivery };
  const pins = (await get(adminCookies, `admin/deliveries/${delivery.id}/pins`)).body;
  expect((await post(driver.cookies, `driver/jobs/${delivery.id}/confirm-pickup`, { pin: pins.pickupPin })).status).toBe(201);
  expect((await post(driver.cookies, `driver/jobs/${delivery.id}/in-transit`)).status).toBe(201);
  if (stopAt === 'IN_TRANSIT') return { customer, orderId, delivery };
  expect((await post(driver.cookies, `driver/jobs/${delivery.id}/arriving`)).status).toBe(201);
  expect((await post(driver.cookies, `driver/jobs/${delivery.id}/confirm-delivery`, { pin: pins.deliveryPin, recipientName: 'Cancel Customer' })).status).toBe(201);
  return { customer, orderId, delivery };
}

beforeAll(async () => {
  ctx = await bootApp();
  await resetDb(ctx.prisma);
  await seedRoles(ctx.prisma);
  const admin = await seedSuperAdmin(ctx.prisma);
  adminCookies = await login(admin.email, admin.password);
  adminUserId = admin.id;
  const cat = await ctx.prisma.category.create({ data: { name: 'Cancel General', slug: `cancel-gen-${uniq()}` } });
  categoryId = cat.id;
});
afterAll(async () => {
  await ctx.app.close();
});

describe('admin cancel takes a stuck order to a terminal state', () => {
  it('A - a PREPARING order (a state cancelOwn refuses) is fully cancelled: every layer terminal, stock and escrow returned, ledger balanced', async () => {
    const vendor = await makeVendor();
    const { customer, orderId } = await checkout(vendor, 'DELIVERY');
    const vo = await vendorOrderOf(orderId);
    expect((await post(vendor.vendorCookies, `vendor/orders/${vo.id}/start-preparing`)).status).toBe(201);
    const balanceBefore = balanceOf(customer.userId); // captured while the money is in escrow
    expect(await balanceBefore).toBeLessThan(FUNDED);
    expect((await inventoryOf(vendor.productId)).reserved).toBe(2);
    // The customer's own cancel is refused here, which is the whole reason this card exists.
    expect((await post(customer.cookies, `orders/${orderId}/cancel`, { reason: 'x' })).status).toBe(409);

    const res = await cancel(orderId);
    expect(res.status).toBe(201);
    expect(res.body.already).toBe(false);
    expect(res.body.status).toBe('CANCELLED');
    // The amounts the server really computed in this call, not a made-up figure.
    expect(res.body.holdsReleased).toBe(1);
    expect(res.body.escrowReturnedMinor).toBe(FUNDED - (await balanceBefore));

    const after = await orderRow(orderId);
    expect(after.status).toBe('CANCELLED');
    expect(after.vendorOrders.every((v) => v.status === 'CANCELLED')).toBe(true);
    expect(after.reservationsReleasedAt).not.toBeNull();
    expect(after.payment!.status).toBe('CANCELLED');
    expect(after.payment!.holds.every((h) => h.status === 'RELEASED')).toBe(true);
    expect((await inventoryOf(vendor.productId)).reserved).toBe(0);
    expect(await balanceOf(customer.userId)).toBe(FUNDED); // exactly what was escrowed came back
    expect(await ledgerNet()).toBe(0n);

    const audit = await ctx.prisma.auditLog.findFirstOrThrow({ where: { action: 'ORDER_CANCELLED', actorId: adminUserId } });
    expect(audit.newValue).toMatchObject({ orderId, cancelledBy: 'ADMIN', reason: 'Stuck order, resolving it.', vendorOrderIds: [vo.id] });

    // The read shows the truth afterwards.
    const read = (await get(adminCookies, `admin/orders/${orderId}`)).body;
    expect(read.resolution).toEqual({ canCancel: false, cannotCancelReason: 'already cancelled', canRelease: false, cannotReleaseReason: 'already released' });
    expect(read.vendorOrders[0].reservation.state).toBe('RELEASED');
    expect(read.payment.status).toBe('CANCELLED');
  });

  it('B - the exact defect: an order already "released" (status left live) is brought to a terminal state by cancel, without moving money twice', async () => {
    const vendor = await makeVendor();
    const { customer, orderId } = await checkout(vendor, 'DELIVERY');
    const vo = await vendorOrderOf(orderId);
    expect((await post(vendor.vendorCookies, `vendor/orders/${vo.id}/start-preparing`)).status).toBe(201);
    expect((await post(adminCookies, `admin/orders/${orderId}/release-reservations`, { reason: 'Stuck, releasing first.' })).status).toBe(201);
    const stuck = await orderRow(orderId);
    expect(stuck.status).toBe('PENDING'); // the defect: release leaves the order live
    expect(stuck.vendorOrders[0]!.status).toBe('PREPARING');
    const balanceAfterRelease = await balanceOf(customer.userId);
    expect(balanceAfterRelease).toBe(FUNDED);

    const res = await cancel(orderId);
    expect(res.status).toBe(201);
    const after = await orderRow(orderId);
    expect(after.status).toBe('CANCELLED');
    expect(after.vendorOrders[0]!.status).toBe('CANCELLED');
    expect(await balanceOf(customer.userId)).toBe(balanceAfterRelease); // no second return
    // The release happened earlier, so this call does not claim figures it did not compute.
    expect(res.body.holdsReleased).toBeNull();
    expect(res.body.escrowReturnedMinor).toBeNull();
    expect(await ledgerNet()).toBe(0n);
  });

  it('C - a READY DELIVERY order has its unaccepted delivery cancelled too', async () => {
    const vendor = await makeVendor();
    const { customer, orderId, delivery } = await dispatched(vendor, 'PENDING_ASSIGNMENT');
    expect((await cancel(orderId)).status).toBe(201);
    expect((await ctx.prisma.orderDelivery.findUniqueOrThrow({ where: { id: delivery.id } })).status).toBe('CANCELLED');
    expect((await vendorOrderOf(orderId)).status).toBe('CANCELLED');
    expect(await balanceOf(customer.userId)).toBe(FUNDED);
  });

  it('D - idempotent: a second cancel is a no-op (already:true), no second audit row, no second ledger movement', async () => {
    const vendor = await makeVendor();
    const { customer, orderId } = await checkout(vendor, 'PICKUP');
    expect((await cancel(orderId)).status).toBe(201);
    const txns = await ctx.prisma.walletTransaction.count();
    const audits = await ctx.prisma.auditLog.count({ where: { action: 'ORDER_CANCELLED' } });
    const again = await cancel(orderId, { reason: 'Clicked twice by mistake.' });
    expect(again.status).toBe(201);
    expect(again.body.already).toBe(true);
    expect(await ctx.prisma.walletTransaction.count()).toBe(txns);
    expect(await ctx.prisma.auditLog.count({ where: { action: 'ORDER_CANCELLED' } })).toBe(audits);
    expect(await balanceOf(customer.userId)).toBe(FUNDED);
  });
});

describe('admin cancel keeps the post-collection refusal (orders.service line-719 rule)', () => {
  it('E - REFUSES a PICKUP order already collected: 409 with the readable text, nothing changes, the refusal is audited', async () => {
    const vendor = await makeVendor();
    const { orderId } = await checkout(vendor, 'PICKUP');
    const vo = await vendorOrderOf(orderId);
    expect((await post(vendor.vendorCookies, `vendor/orders/${vo.id}/ready`)).status).toBe(201);
    const ready = await vendorOrderOf(orderId);
    expect((await post(vendor.vendorCookies, `vendor/orders/${vo.id}/confirm-pickup`, { pin: ready.pickupPin! })).status).toBe(201);
    const before = await orderRow(orderId);

    const res = await cancel(orderId);
    expect(res.status).toBe(409);
    expect(res.body.message).toBe(`Cannot cancel this order: vendor-order ${vo.id} has already been picked up — the customer already has the goods.`);
    const after = await orderRow(orderId);
    expect(after.status).toBe(before.status);
    expect(after.vendorOrders[0]!.status).toBe('PICKED_UP');
    expect(after.payment!.status).toBe(before.payment!.status);
    expect(after.reservationsReleasedAt).toBeNull();

    const audit = await ctx.prisma.auditLog.findFirstOrThrow({ where: { action: 'ORDER_RESERVATION_RELEASE_FAILED' }, orderBy: { createdAt: 'desc' } });
    expect(audit.actorId).toBe(adminUserId);
    expect(audit.newValue).toMatchObject({ orderId, collectedVendorOrderId: vo.id, reason: 'picked up', attempted: 'cancel' });

    const read = (await get(adminCookies, `admin/orders/${orderId}`)).body;
    expect(read.resolution.canCancel).toBe(false);
    expect(read.resolution.canRelease).toBe(false);
    expect(read.resolution.cannotCancelReason).toContain('already been picked up');
  });

  it('F - REFUSES a DELIVERED order, and the release path still refuses it with its original wording', async () => {
    const vendor = await makeVendor();
    const { orderId } = await dispatched(vendor, 'DELIVERED');
    const res = await cancel(orderId);
    expect(res.status).toBe(409);
    expect(res.body.message).toContain('already been delivered');
    expect((await orderRow(orderId)).status).toBe('PENDING');
    // The shared helper must not have changed the release path.
    const rel = await post(adminCookies, `admin/orders/${orderId}/release-reservations`, { reason: 'Guard check on release.' });
    expect(rel.status).toBe(409);
    expect(rel.body.message).toContain("Cannot release this order's reservations");
  });

  it('G - REFUSES while a driver is carrying the goods (IN_TRANSIT): 409, delivery untouched, nothing half-applied', async () => {
    const vendor = await makeVendor();
    const { orderId, delivery } = await dispatched(vendor, 'IN_TRANSIT');
    const res = await cancel(orderId);
    expect(res.status).toBe(409);
    expect(res.body.message).toContain('Cannot cancel this order: delivery');
    expect(res.body.message).toContain('already been picked up');
    expect((await ctx.prisma.orderDelivery.findUniqueOrThrow({ where: { id: delivery.id } })).status).toBe('IN_TRANSIT');
    const after = await orderRow(orderId);
    expect(after.status).toBe('PENDING');
    expect(after.vendorOrders[0]!.status).not.toBe('CANCELLED');
    expect(after.reservationsReleasedAt).toBeNull();
    const read = (await get(adminCookies, `admin/orders/${orderId}`)).body;
    expect(read.resolution.canCancel).toBe(false);
    expect(read.resolution.canRelease).toBe(false);
  });
});

describe('admin cancel and the read additions: authorization and validation', () => {
  it('H - anon 401, customer 403, read-only admin 403 on cancel (and 200 on the read); a too-short or missing reason is a 400', async () => {
    const vendor = await makeVendor();
    const { customer, orderId } = await checkout(vendor, 'PICKUP');
    await request(ctx.server).post(`/api/admin/orders/${orderId}/cancel`).send({ reason: 'No session at all.' }).expect(401);
    expect((await cancel(orderId, { reason: 'Customer trying admin route.' }, customer.cookies)).status).toBe(403);
    const email = `aoc-ro-${uniq()}@example.bz`;
    const ro = await seedLimitedAdmin(ctx.prisma, email, ['orders.read']);
    const roCookies = await login(email, ro.password);
    expect((await cancel(orderId, { reason: 'Read only admin.' }, roCookies)).status).toBe(403);
    expect((await get(roCookies, `admin/orders/${orderId}`)).status).toBe(200);
    expect((await cancel(orderId, { reason: 'abc' })).status).toBe(400);
    expect((await cancel(orderId, {})).status).toBe(400);
    expect((await orderRow(orderId)).status).toBe('PENDING'); // none of the refused attempts did anything
  });

  /**
   * MDF-1815 tier 2: the refusal above (read-only admin) only proves
   * orders.read is not enough -- every successful cancel() call in this file
   * runs as the full SUPER_ADMIN bundle, which would still succeed even if
   * the decorator on this route were missing or named some other permission.
   * An actor holding EXACTLY orders.manage (no orders.read) closes that gap.
   */
  it('L - exactly orders.manage (no orders.read) is sufficient to cancel', async () => {
    const vendor = await makeVendor();
    const { orderId } = await checkout(vendor, 'PICKUP');
    const email = `aoc-manage-${uniq()}@example.bz`;
    const granted = await seedLimitedAdmin(ctx.prisma, email, ['orders.manage']);
    const gCookies = await login(email, granted.password);
    const res = await cancel(orderId, { reason: 'Scoped-permission proof.' }, gCookies);
    expect(res.status).toBe(201);
    expect(res.body.status).toBe('CANCELLED');
  });

  it('M - the delivery-level cancel does not touch payment, and says so; the order-level cancel (A) is still the one that releases it (MDF-1844 D3)', async () => {
    const vendor = await makeVendor();
    const { orderId, delivery } = await dispatched(vendor, 'PENDING_ASSIGNMENT');

    const res = await post(adminCookies, `admin/deliveries/${delivery.id}/cancel`, { reason: 'Customer changed their mind.' });
    expect(res.status).toBe(201);
    expect(res.body.status).toBe('CANCELLED');
    expect(res.body.orderId).toBe(orderId);
    expect(res.body.fundsStillHeld).toBe(true);
    expect((await orderRow(orderId)).payment!.status).toBe('AUTHORIZED'); // unmoved, same as the read says

    const read = (await get(adminCookies, `admin/deliveries/${delivery.id}`)).body;
    expect(read.orderId).toBe(orderId);
    expect(read.fundsStillHeld).toBe(true);

    // The actual release path (test A's own subject) still works on this order afterwards.
    expect((await cancel(orderId)).status).toBe(201);
    const after = (await get(adminCookies, `admin/deliveries/${delivery.id}`)).body;
    expect(after.fundsStillHeld).toBe(false);
  });

  it('I - the read states what a live order is holding, and what may be done to it', async () => {
    const vendor = await makeVendor();
    const { orderId } = await checkout(vendor, 'DELIVERY');
    const read = (await get(adminCookies, `admin/orders/${orderId}`)).body;
    expect(read.reservationsReleasedAt).toBeNull();
    expect(read.payment).toMatchObject({ status: 'AUTHORIZED', amountMinor: expect.any(Number), paymentNumber: expect.any(String) });
    expect(read.payment.holds).toHaveLength(1);
    expect(read.payment.holds[0]).toMatchObject({ status: 'AUTHORIZED', amountMinor: read.payment.amountMinor });
    expect(read.vendorOrders[0].reservation).toEqual({ state: 'HELD', itemsReserved: 1 });
    expect(read.resolution).toEqual({ canCancel: true, cannotCancelReason: null, canRelease: true, cannotReleaseReason: null });
    expect(await ledgerNet()).toBe(0n);
  });

  it('K - canRelease stays true when every vendor order is cancelled but nothing was released (a state a vendor decline can leave)', async () => {
    const vendor = await makeVendor();
    const { orderId } = await checkout(vendor, 'PICKUP');
    await ctx.prisma.vendorOrder.updateMany({ where: { orderId }, data: { status: 'CANCELLED' } });
    const read = (await get(adminCookies, `admin/orders/${orderId}`)).body;
    expect(read.reservationsReleasedAt).toBeNull();
    expect(read.vendorOrders[0].reservation.state).toBe('RELEASED');
    expect(read.resolution.canRelease).toBe(true);
    expect(read.resolution.canCancel).toBe(true);
  });

  it('J - 404 for an unknown order', async () => {
    expect((await cancel('does-not-exist')).status).toBe(404);
  });
});
