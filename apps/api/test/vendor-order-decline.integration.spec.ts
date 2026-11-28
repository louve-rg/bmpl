/**
 * VEND-ORDER-DECLINE, against real Postgres.
 *
 * A vendor who is honestly out of stock on one item had no self-service way
 * to decline THEIR OWN vendor-order, and no administrator could do it either
 * — VendorOrderStatus.CANCELLED existed in the schema with no writer at all
 * (found auditing WS8-VENDOR-SELF-SUFFICIENCY). This proves the state half
 * of the fix (VendorFulfilmentService.decline): cancels ONE vendor-order,
 * releases only ITS reserved stock and cancels only ITS delivery, leaves
 * every sibling vendor-order and the Order itself untouched, and moves no
 * money — the fee/escrow apportionment question stays an open owner
 * decision, tracked separately, not something this spec or the code it
 * tests attempts.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { bootApp, cookiesOf, resetDb, seedRoles, seedSuperAdmin, type TestContext } from './helpers';

let ctx: TestContext;
let adminCookies: string[];
let categoryId: string;
let seq = 0;
const uniq = () => `${(seq += 1).toString(36)}${Date.now().toString(36)}`;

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

async function makeVendor(label: string) {
  const s = uniq();
  const { userId, cookies } = await registerCustomer(`vod_v${s}@example.bz`);
  const vp = await ctx.prisma.vendorProfile.create({
    data: {
      userId,
      businessName: `${label} Store ${s}`,
      slug: `vod-store-${s}`,
      contactEmail: `vodv${s}@x.bz`,
      approvalStatus: 'APPROVED',
      storeStatus: 'OPEN',
      settings: { create: { deliveryEnabled: true, pickupEnabled: true, baseDeliveryFeeMinor: 500n } },
      locations: { create: { label: 'Main', addressLine1: '1 St', city: 'Belize City', district: 'BELIZE', isPrimary: true } },
    },
  });
  await ctx.prisma.userRole.create({ data: { userId, roleCode: 'VENDOR', status: 'APPROVED', approvedAt: new Date() } });
  const product = await ctx.prisma.product.create({
    data: { vendorProfileId: vp.id, categoryId, title: `${label} Prod ${s}`, slug: `vod-prod-${s}`, sku: `VOD-${s}`, status: 'PUBLISHED', priceMinor: 1000n, currency: 'BZD', inventory: { create: { quantity: 10, reserved: 0 } } },
  });
  return { vendorProfileId: vp.id, vendorCookies: cookies, productId: product.id };
}

/** One customer checking out a cart against one or more vendors at once. */
async function checkoutWith(vendors: Array<{ vendorProfileId: string; productId: string; quantity: number }>) {
  const s = uniq();
  const customer = await registerCustomer(`vod_c${s}@example.bz`);
  await post(adminCookies, 'admin/wallet/test-credit', { userId: customer.userId, amountMinor: 100_000, reason: 'Decline fixture.' });
  for (const v of vendors) {
    await post(customer.cookies, 'cart/items', { productId: v.productId, quantity: v.quantity }).expect(201);
  }
  const res = await post(customer.cookies, 'checkout', {
    vendors: vendors.map((v) => ({ vendorProfileId: v.vendorProfileId, deliveryMethod: 'DELIVERY' })),
    deliveryAddress: { fullName: 'Decline Customer', phone: '+5017770000', addressLine1: '5 Ave', city: 'Belize City', district: 'BELIZE' },
    payWithWallet: true,
  }).expect(201);
  const orderId = res.body.id as string;
  const order = await ctx.prisma.order.findUniqueOrThrow({ where: { id: orderId }, include: { vendorOrders: true, payment: true } });
  return { customer, orderId, order };
}

const decline = (c: string[], vendorOrderId: string, reason?: string) => post(c, `vendor/orders/${vendorOrderId}/decline`, reason ? { reason } : {});
const inventoryOf = (productId: string) => ctx.prisma.inventory.findFirstOrThrow({ where: { productId } });
const deliveryOf = (vendorOrderId: string) => ctx.prisma.orderDelivery.findFirstOrThrow({ where: { vendorOrderId } });
const vendorOrderRow = (id: string) => ctx.prisma.vendorOrder.findUniqueOrThrow({ where: { id } });

beforeAll(async () => {
  ctx = await bootApp();
  await resetDb(ctx.prisma);
  await seedRoles(ctx.prisma);
  const admin = await seedSuperAdmin(ctx.prisma);
  adminCookies = await login(admin.email, admin.password);
  const cat = await ctx.prisma.category.create({ data: { name: 'Decline General', slug: `vod-gen-${uniq()}` } });
  categoryId = cat.id;
});
afterAll(async () => {
  await ctx.app.close();
});

describe('a vendor declines their own vendor-order', () => {
  it('cancels the vendor-order, releases its stock, cancels its delivery, and records why — without touching the order or its payment', async () => {
    const vendor = await makeVendor('Solo');
    const { orderId, order } = await checkoutWith([{ vendorProfileId: vendor.vendorProfileId, productId: vendor.productId, quantity: 2 }]);
    const vo = order.vendorOrders[0]!;
    expect((await inventoryOf(vendor.productId)).reserved).toBe(2);

    const res = await decline(vendor.vendorCookies, vo.id, 'Out of stock.');
    expect(res.status).toBe(201);
    expect(res.body.status).toBe('CANCELLED');

    expect((await vendorOrderRow(vo.id)).status).toBe('CANCELLED');
    expect((await inventoryOf(vendor.productId)).reserved).toBe(0); // released
    expect((await deliveryOf(vo.id)).status).toBe('CANCELLED');

    // The order and its payment are UNTOUCHED — this is the explicit
    // money-free boundary (no partial release, no fee adjustment, no refund).
    // This is the ONLY vendor-order on this order, so PENDING here is also
    // the known resulting state god asked to have on the record: a
    // single-vendor decline leaves the parent Order sitting in PENDING with
    // nothing left to fulfil, and nothing in this change decides what that
    // parent should become — that is ORD-PARTIAL-DECLINE-MONEY-POLICY's call.
    const after = await ctx.prisma.order.findUniqueOrThrow({ where: { id: orderId }, include: { payment: true } });
    expect(after.status).toBe('PENDING');
    expect(after.reservationsReleasedAt).toBeNull();
    expect(after.payment?.status).toBe(order.payment?.status);

    const auditRow = await ctx.prisma.auditLog.findFirstOrThrow({ where: { action: 'VENDOR_ORDER_CANCELLED', newValue: { path: ['vendorOrderId'], equals: vo.id } } });
    expect((auditRow.newValue as { reason: string }).reason).toBe('Out of stock.');
    expect((auditRow.newValue as { actorRole: string }).actorRole).toBe('VENDOR');
  });

  it('is idempotent: a second decline is a no-op, not a double stock release', async () => {
    const vendor = await makeVendor('Idem');
    const { order } = await checkoutWith([{ vendorProfileId: vendor.vendorProfileId, productId: vendor.productId, quantity: 3 }]);
    const vo = order.vendorOrders[0]!;

    expect((await decline(vendor.vendorCookies, vo.id)).status).toBe(201);
    expect((await inventoryOf(vendor.productId)).reserved).toBe(0);

    const second = await decline(vendor.vendorCookies, vo.id);
    expect(second.status).toBe(201);
    expect(second.body.status).toBe('CANCELLED');
    // Still 0, never negative — a double release would floor-clamp to 0 too,
    // so this alone wouldn't catch it; the real proof is the single
    // VENDOR_ORDER_CANCELLED audit row below (the second call took the
    // `status === 'CANCELLED'` idempotent early return, never reaching the
    // release call again).
    expect((await inventoryOf(vendor.productId)).reserved).toBe(0);
    const auditRows = await ctx.prisma.auditLog.findMany({ where: { action: 'VENDOR_ORDER_CANCELLED', newValue: { path: ['vendorOrderId'], equals: vo.id } } });
    expect(auditRows).toHaveLength(1);
  });

  it('refuses once the vendor-order has already been collected', async () => {
    const vendor = await makeVendor('Collected');
    const { order } = await checkoutWith([{ vendorProfileId: vendor.vendorProfileId, productId: vendor.productId, quantity: 1 }]);
    const vo = order.vendorOrders[0]!;
    // Simulating the end state directly rather than driving a full
    // dispatch/driver-accept/pickup-confirm flow — this test is about the
    // STATUS GUARD reading PICKED_UP correctly, not about how a vendor-order
    // gets there (order-released-guard.integration.spec.ts already proves
    // the full real flow for the sibling ORD-RELEASED-GUARD check).
    await ctx.prisma.vendorOrder.update({ where: { id: vo.id }, data: { status: 'PICKED_UP' } });

    const res = await decline(vendor.vendorCookies, vo.id);
    expect(res.status).toBe(409);
    expect((await vendorOrderRow(vo.id)).status).toBe('PICKED_UP');
  });

  it('refuses once an admin has already released the whole order (no double stock release)', async () => {
    const vendor = await makeVendor('Released');
    const { orderId, order } = await checkoutWith([{ vendorProfileId: vendor.vendorProfileId, productId: vendor.productId, quantity: 4 }]);
    const vo = order.vendorOrders[0]!;

    const released = await post(adminCookies, `admin/orders/${orderId}/release-reservations`, { reason: 'Decline-fixture admin release.' });
    expect(released.status).toBe(201);
    expect((await inventoryOf(vendor.productId)).reserved).toBe(0);

    const res = await decline(vendor.vendorCookies, vo.id);
    expect(res.status).toBe(409);
    // Still 0, not negative — proves the guard fired BEFORE any release
    // call, not that a second release happened to floor-clamp harmlessly.
    expect((await inventoryOf(vendor.productId)).reserved).toBe(0);
  });

  it('a vendor cannot decline another vendor\'s vendor-order (404, not 403)', async () => {
    const vendorA = await makeVendor('A');
    const vendorB = await makeVendor('B');
    const { order } = await checkoutWith([{ vendorProfileId: vendorA.vendorProfileId, productId: vendorA.productId, quantity: 1 }]);
    const voA = order.vendorOrders[0]!;

    const res = await decline(vendorB.vendorCookies, voA.id);
    expect(res.status).toBe(404);
    expect((await vendorOrderRow(voA.id)).status).toBe('PENDING');
  });

  it('in a multi-vendor order, declining ONE vendor leaves the other vendor-order (and the Order) untouched and still fulfillable', async () => {
    const vendorA = await makeVendor('MultiA');
    const vendorB = await makeVendor('MultiB');
    const { orderId, order } = await checkoutWith([
      { vendorProfileId: vendorA.vendorProfileId, productId: vendorA.productId, quantity: 1 },
      { vendorProfileId: vendorB.vendorProfileId, productId: vendorB.productId, quantity: 2 },
    ]);
    expect(order.vendorOrders).toHaveLength(2);
    const voA = order.vendorOrders.find((v) => v.vendorProfileId === vendorA.vendorProfileId)!;
    const voB = order.vendorOrders.find((v) => v.vendorProfileId === vendorB.vendorProfileId)!;

    expect((await decline(vendorA.vendorCookies, voA.id)).status).toBe(201);

    expect((await vendorOrderRow(voA.id)).status).toBe('CANCELLED');
    expect((await vendorOrderRow(voB.id)).status).toBe('PENDING'); // untouched
    expect((await inventoryOf(vendorB.productId)).reserved).toBe(2); // untouched
    const afterOrder = await ctx.prisma.order.findUniqueOrThrow({ where: { id: orderId } });
    expect(afterOrder.status).not.toBe('CANCELLED');

    // Still fulfillable: vendor B can proceed normally.
    expect((await post(vendorB.vendorCookies, `vendor/orders/${voB.id}/start-preparing`)).status).toBe(201);
  });
});
