/**
 * MDF-1842 (owner directive 2026-12-29 §9, scenarios 12 and 13): a marketplace
 * delivery driven through the product end to end, with the driver's earning
 * asserted to EXIST.
 *
 * WHY THIS FILE EXISTS. There are eleven `driverEarning` assertions in the
 * whole integration suite. Eight assert that there is NO earning. One asserts
 * a liability delta. One asserts exactly one earning — on a delivery marked
 * DELIVERED by a prisma write (`settlement.integration.spec.ts`'s
 * `markDeliveredUnsettled`, deliberately, so the admin retry endpoint has a
 * pristine unsettled state to recover). And one —
 * `driver-final-gate.integration.spec.ts:388`, in 'a re-offered delivery still
 * settles exactly one earning when delivered' — reads:
 *
 *     expect(earnings.length).toBeLessThanOrEqual(1);
 *
 * That assertion passes with ZERO earnings. The test drives the whole real
 * flow (decline, re-offer, accept, confirm-pickup, in-transit, arriving,
 * confirm-delivery) and then cannot tell "settled exactly one earning" from
 * "settled nothing at all" — which is the one thing its title claims. It is
 * reported as a finding and deliberately NOT edited here (adding the positive
 * beside a weak assertion, never silently rewriting someone else's test).
 *
 * So: the suite has strong money assertions and real journeys, and until this
 * file they were never in the same test. `driver-jobs.service` settles
 * synchronously inside `POST driver/jobs/:id/confirm-delivery` — the records
 * were always being produced by the real path, and nothing read them.
 *
 * NOT RE-TESTED HERE: the settlement arithmetic and its idempotent replay
 * (settlement.integration owns both), the dispatch and re-offer machinery
 * (driver-final-gate, self-delivery), and vendor onboarding. The fee rate is
 * read from the config row rather than restated.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { bootApp, cookiesOf, resetDb, seedRoles, seedSuperAdmin, type TestContext } from './helpers';

let ctx: TestContext;
let admin: string[];
let categoryId: string;
let seq = 0;
const uniq = () => `${(seq += 1).toString(36)}${Date.now().toString(36)}`;
const FUTURE = new Date(Date.now() + 365 * 24 * 3600 * 1000);

const post = (c: string[], p: string, b: object = {}) => request(ctx.server).post(`/api/${p}`).set('Cookie', c).send(b);

async function register(prefix: string) {
  const email = `${prefix}_${uniq()}@example.bz`;
  const reg = await request(ctx.server)
    .post('/api/auth/register')
    .send({ email, password: 'CustomerPass123', firstName: 'C', lastName: 'U', acceptedTerms: true });
  expect(reg.status).toBe(201);
  return { email, cookies: cookiesOf(reg), userId: (await ctx.prisma.user.findUniqueOrThrow({ where: { email } })).id };
}

const ADDRESS = {
  fullName: 'Journey Customer', phone: '501-222-3333', addressLine1: '5 Barrack Road',
  city: 'Belize City', district: 'BELIZE', latitude: 17.4995, longitude: -88.1976,
};

async function makeVendor(priceMinor: number, deliveryFeeMinor: number) {
  const s = uniq();
  const vend = await register('vend');
  await ctx.prisma.userRole.create({ data: { userId: vend.userId, roleCode: 'VENDOR', status: 'APPROVED', approvedAt: new Date() } });
  const vp = await ctx.prisma.vendorProfile.create({
    data: {
      userId: vend.userId, businessName: `Store ${s}`, slug: `store-${s}`, contactEmail: `v${s}@x.bz`,
      approvalStatus: 'APPROVED', storeStatus: 'OPEN',
      settings: { create: { deliveryEnabled: true, pickupEnabled: true, baseDeliveryFeeMinor: BigInt(deliveryFeeMinor) } },
      locations: { create: { label: 'Main', addressLine1: '12 Freetown Road', city: 'Belize City', district: 'BELIZE', latitude: 17.4995, longitude: -88.1976, isPrimary: true } },
    },
  });
  const product = await ctx.prisma.product.create({
    data: {
      vendorProfileId: vp.id, categoryId, title: `P ${s}`, slug: `p-${s}`, sku: `SKU-${s}`, status: 'PUBLISHED',
      priceMinor: BigInt(priceMinor), currency: 'BZD', inventory: { create: { quantity: 10, reserved: 0 } },
    },
  });
  return { ...vend, vendorProfileId: vp.id, productId: product.id };
}

async function makeDriver() {
  const s = uniq();
  const drv = await register('drv');
  await ctx.prisma.userRole.create({ data: { userId: drv.userId, roleCode: 'DELIVERY_DRIVER', status: 'APPROVED', approvedAt: new Date() } });
  const dp = await ctx.prisma.driverProfile.create({
    data: {
      userId: drv.userId, legalName: 'D', displayName: `Drv${s}`, phone: '+501', homeDistrict: 'BELIZE',
      licenceNumber: `DL-${s}`, licenceExpiry: FUTURE, vehicleOwnership: 'OWNED', availability: 'ONLINE', isActive: true,
    },
  });
  const vehicle = await ctx.prisma.driverVehicle.create({
    data: {
      driverProfileId: dp.id, type: 'CAR', make: 'Toyota', model: 'Corolla', licencePlate: `SZ-${s}`.slice(0, 18),
      registrationExpiry: FUTURE, insuranceExpiry: FUTURE, isActive: true, isPrimary: true, approvalStatus: 'APPROVED',
    },
  });
  await ctx.prisma.driverServiceArea.create({ data: { driverProfileId: dp.id, district: 'BELIZE', isActive: true } });
  return { ...drv, driverProfileId: dp.id, vehicleId: vehicle.id };
}

async function acctBalance(accountId: string) {
  const rows = await ctx.prisma.walletLedgerEntry.findMany({ where: { accountId }, select: { direction: true, amountMinor: true } });
  return rows.reduce((sum, e) => sum + (e.direction === 'CREDIT' ? e.amountMinor : -e.amountMinor), 0n);
}
async function globalNet() {
  const rows = await ctx.prisma.walletLedgerEntry.findMany({ select: { direction: true, amountMinor: true } });
  return rows.reduce((sum, e) => sum + (e.direction === 'CREDIT' ? e.amountMinor : -e.amountMinor), 0n);
}

beforeAll(async () => {
  ctx = await bootApp();
  await resetDb(ctx.prisma);
  await seedRoles(ctx.prisma);
  const a = await seedSuperAdmin(ctx.prisma);
  admin = cookiesOf(await request(ctx.server).post('/api/auth/login').send({ email: a.email, password: a.password }));
  categoryId = (await post(admin, 'admin/categories', { name: `Cat ${uniq()}` })).body.id;
});

afterAll(async () => {
  await ctx.app.close();
});

describe('MDF-1842: a marketplace delivery the driver really completed pays the driver', () => {
  it('customer buys, vendor readies, driver delivers against the recipient code — and exactly one positive earning is posted', async () => {
    const SUBTOTAL = 10_000;
    const DELIVERY_FEE = 500;
    const vendor = await makeVendor(SUBTOTAL, DELIVERY_FEE);
    const driver = await makeDriver();
    const customer = await register('cust');

    expect((await post(admin, 'admin/wallet/test-credit', { userId: customer.userId, amountMinor: SUBTOTAL + DELIVERY_FEE, reason: 'MDF-1842 journey fixture.' })).status).toBe(201);
    expect((await post(customer.cookies, 'cart/items', { productId: vendor.productId, quantity: 1 })).status).toBe(201);
    const checkout = await post(customer.cookies, 'checkout', {
      vendors: [{ vendorProfileId: vendor.vendorProfileId, deliveryMethod: 'DELIVERY' }],
      deliveryAddress: ADDRESS,
      payWithWallet: true,
    });
    expect(checkout.status).toBe(201);

    const order = await ctx.prisma.order.findFirstOrThrow({ where: { userId: customer.userId }, orderBy: { createdAt: 'desc' } });
    const vendorOrder = await ctx.prisma.vendorOrder.findFirstOrThrow({ where: { orderId: order.id }, include: { delivery: true } });
    const deliveryId = vendorOrder.delivery!.id;

    expect((await post(vendor.cookies, `vendor/orders/${vendorOrder.id}/ready`)).status).toBe(201);
    expect((await post(admin, `admin/deliveries/${deliveryId}/assign`, { driverProfileId: driver.driverProfileId, vehicleId: driver.vehicleId })).status).toBe(201);
    expect((await post(driver.cookies, `driver/jobs/${deliveryId}/accept`)).status).toBe(201);

    const pins = await ctx.prisma.orderDelivery.findUniqueOrThrow({ where: { id: deliveryId }, select: { pickupPin: true, deliveryPin: true } });
    expect((await post(driver.cookies, `driver/jobs/${deliveryId}/confirm-pickup`, { pin: pins.pickupPin })).status).toBe(201);
    expect((await post(driver.cookies, `driver/jobs/${deliveryId}/in-transit`)).status).toBe(201);
    expect((await post(driver.cookies, `driver/jobs/${deliveryId}/arriving`)).status).toBe(201);

    // The last step, through the API — which settles in the same request.
    expect((await post(driver.cookies, `driver/jobs/${deliveryId}/confirm-delivery`, { pin: pins.deliveryPin, recipientName: 'Recipient' })).status).toBe(201);

    const delivered = await ctx.prisma.orderDelivery.findUniqueOrThrow({ where: { id: deliveryId } });
    expect(delivered.status).toBe('DELIVERED');

    // ================= THE POSITIVE CONTROL =================
    // `toBeLessThanOrEqual(1)` cannot fail when nothing settles. This can.
    const earnings = await ctx.prisma.driverEarning.findMany({ where: { orderDeliveryId: deliveryId } });
    expect(earnings).toHaveLength(1);
    expect(earnings[0]!.status).toBe('POSTED');
    expect(earnings[0]!.netMinor).toBeGreaterThan(0n);
    expect(earnings[0]!.driverProfileId).toBe(driver.driverProfileId);

    // The driver can spend it: their own wallet holds exactly the earning.
    const driverAccount = await ctx.prisma.walletAccount.findFirstOrThrow({ where: { userId: driver.userId, type: 'USER', currency: 'BZD' } });
    expect(await acctBalance(driverAccount.id)).toBe(earnings[0]!.netMinor);

    // The vendor was paid, the payment is settled, escrow is empty, the ledger balances.
    const payment = await ctx.prisma.payment.findFirstOrThrow({ where: { orderId: order.id } });
    expect(payment.status).toBe('SETTLED');
    const settlement = await ctx.prisma.vendorSettlement.findFirstOrThrow({ where: { vendorOrderId: vendorOrder.id } });
    expect(settlement.netMinor).toBeGreaterThan(0n);
    const vendorAccount = await ctx.prisma.walletAccount.findFirstOrThrow({ where: { userId: vendor.userId, type: 'USER', currency: 'BZD' } });
    expect(await acctBalance(vendorAccount.id)).toBe(settlement.netMinor);

    const escrow = await ctx.prisma.walletAccount.findFirstOrThrow({ where: { type: 'SYSTEM_ESCROW', userId: null, currency: 'BZD' } });
    expect(await acctBalance(escrow.id)).toBe(0n);
    expect(await globalNet()).toBe(0n);
  });
});
