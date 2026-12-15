/**
 * Driver Operations Center summary (BMPL-197) — "delivered today" must be a
 * Belize calendar day, not the host process's own local timezone. Seeds a
 * delivery directly (bypassing the dispatch state machine, which is not what
 * this test is about) and calls the service directly with a fixed `now`, so
 * the boundary is pinned rather than dependent on whatever day it is when
 * the suite happens to run.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bootApp, resetDb, seedRoles, type TestContext } from './helpers';
import { DriverOperationsService } from '../src/driver/driver-operations.service';
import type { PrismaService } from '../src/prisma/prisma.service';

let ctx: TestContext;
let categoryId: string;
let seq = 0;
const uniq = () => `${(seq += 1).toString(36)}${Date.now().toString(36)}`;

beforeAll(async () => {
  ctx = await bootApp();
  await resetDb(ctx.prisma);
  await seedRoles(ctx.prisma);
  const category = await ctx.prisma.category.create({ data: { name: `Cat ${uniq()}`, slug: `cat-${uniq()}` } });
  categoryId = category.id;
});
afterAll(async () => {
  await ctx.app.close();
});

async function makeDriverProfile() {
  const s = uniq();
  const user = await ctx.prisma.user.create({ data: { email: `drv_${s}@example.bz`, passwordHash: 'x', firstName: 'D', lastName: 'River' } });
  await ctx.prisma.userRole.create({ data: { userId: user.id, roleCode: 'DELIVERY_DRIVER', status: 'APPROVED', approvedAt: new Date() } });
  const profile = await ctx.prisma.driverProfile.create({
    data: {
      userId: user.id, legalName: 'D River', displayName: `Drv${s}`, phone: '+5016000000', homeDistrict: 'BELIZE',
      licenceNumber: `DL-${s}`, licenceExpiry: new Date(Date.now() + 365 * 86_400_000), vehicleOwnership: 'OWNED', availability: 'ONLINE', isActive: true,
    },
  });
  return { userId: user.id, driverProfileId: profile.id };
}

/** A delivered `OrderDelivery` row, seeded directly — the state machine is not under test here. */
async function seedDeliveredOrder(driverProfileId: string, deliveredAt: Date) {
  const s = uniq();
  const buyer = await ctx.prisma.user.create({ data: { email: `buy_${s}@example.bz`, passwordHash: 'x', firstName: 'C', lastName: 'U' } });
  const vendorUser = await ctx.prisma.user.create({ data: { email: `vend_${s}@example.bz`, passwordHash: 'x', firstName: 'V', lastName: 'S' } });
  const vp = await ctx.prisma.vendorProfile.create({ data: { userId: vendorUser.id, businessName: `Store ${s}`, slug: `store-${s}`, contactEmail: `v${s}@x.bz`, approvalStatus: 'APPROVED', storeStatus: 'OPEN' } });
  const product = await ctx.prisma.product.create({ data: { vendorProfileId: vp.id, categoryId, title: `Prod ${s}`, slug: `prod-${s}`, sku: `SKU-${s}`, status: 'PUBLISHED', priceMinor: 1000n, currency: 'BZD' } });
  await ctx.prisma.order.create({
    data: {
      orderNumber: `ORD-${s}`, userId: buyer.id, status: 'PENDING', itemCount: 1, subtotalMinor: 1000n, deliveryFeeMinor: 500n, totalMinor: 1500n,
      vendorOrders: {
        create: {
          orderNumber: `ORD-${s}-1`, vendorProfileId: vp.id, deliveryMethod: 'DELIVERY', itemCount: 1, subtotalMinor: 1000n, status: 'PICKED_UP',
          items: { create: { productId: product.id, productTitle: product.title, sku: `SK-${s}`, unitPriceMinor: 1000n, quantity: 1, subtotalMinor: 1000n } },
          delivery: { create: { status: 'DELIVERED', feeMinor: 500n, assignedDriverProfileId: driverProfileId, deliveredAt } },
        },
      },
    },
  });
}

describe('DriverOperationsService.summary "delivered today"', () => {
  it('counts a delivery from earlier the same Belize calendar day, even when "now" is in the 18:00-midnight Belize evening window', async () => {
    const driver = await makeDriverProfile();
    // "now": 2026-09-26T20:00:00 Belize local = 2026-09-27T02:00:00.000Z.
    const now = new Date('2026-09-27T02:00:00.000Z');
    // Delivered earlier the SAME Belize calendar day (2026-09-26T00:30 Belize local = 2026-09-26T06:30:00.000Z) - just after Belize midnight.
    const deliveredAt = new Date('2026-09-26T06:30:00.000Z');
    // A delivery from the PREVIOUS Belize day (2026-09-25T23:00 Belize local = 2026-09-26T05:00:00.000Z), just before Belize midnight - must NOT count.
    const deliveredAtYesterday = new Date('2026-09-26T05:00:00.000Z');
    await seedDeliveredOrder(driver.driverProfileId, deliveredAt);
    await seedDeliveredOrder(driver.driverProfileId, deliveredAtYesterday);

    const service = new DriverOperationsService(ctx.prisma as unknown as PrismaService);
    const summary = await service.summary(driver.driverProfileId, driver.userId, now);

    expect(summary.counts.deliveredToday).toBe(1);
  });
});

/**
 * A bare ShipmentLeg to hang a DriverEarning off of — DriverEarning's CHECK
 * constraint demands exactly one of orderDeliveryId/shipmentLegId set, and
 * this is the lighter relation (no vendor/order chain needed), same as the
 * MDF-1737 settlement test.
 */
async function seedLeg() {
  const s = uniq();
  const shipment = await ctx.prisma.shipment.create({ data: { reference: `MDF1739-${s}`, service: 'DOOR_TO_DOOR', isTest: false } });
  return ctx.prisma.shipmentLeg.create({ data: { shipmentId: shipment.id, sequence: 1, kind: 'LAST_MILE', mode: 'LAND', status: 'READY' } });
}

describe('DriverOperationsService.summary earnings currency aggregation (MDF-1739)', () => {
  /**
   * Same bug class MDF-1737 fixed in SettlementService.driverEarnings():
   * earningsRows never selected `currency` and three .reduce() calls summed
   * netMinor blindly across every row. A driver earning in two currencies
   * must get a subtotal per currency, never one blended number that mixes
   * BZD cents with USD cents.
   */
  it('a driver earning in two currencies gets a subtotal per currency, never one blended number', async () => {
    const driver = await makeDriverProfile();
    const now = new Date('2026-09-27T02:00:00.000Z'); // 2026-09-26T20:00 Belize local
    const startOfToday = new Date('2026-09-26T06:00:00.000Z'); // 2026-09-26T00:00 Belize local

    const legA = await seedLeg();
    const legB = await seedLeg();
    await ctx.prisma.driverEarning.create({
      data: {
        driverProfileId: driver.driverProfileId, shipmentLegId: legA.id, currency: 'BZD', method: 'FLAT',
        grossMinor: 1000n, netMinor: 1000n, status: 'POSTED', snapshot: {},
        createdAt: new Date(startOfToday.getTime() + 3_600_000), // today, Belize
      },
    });
    await ctx.prisma.driverEarning.create({
      data: {
        driverProfileId: driver.driverProfileId, shipmentLegId: legB.id, currency: 'USD', method: 'FLAT',
        grossMinor: 500n, netMinor: 500n, status: 'PENDING', snapshot: {},
        createdAt: new Date(startOfToday.getTime() + 2 * 3_600_000), // today, Belize
      },
    });

    const service = new DriverOperationsService(ctx.prisma as unknown as PrismaService);
    const summary = await service.summary(driver.driverProfileId, driver.userId, now);

    // The one-currency figures a driver normally sees are gone the moment a
    // second currency shows up - not silently summed across both.
    expect(summary.earnings.todayMinor).toBeNull();
    expect(summary.earnings.weekMinor).toBeNull();
    expect(summary.earnings.pendingPayoutMinor).toBeNull();

    const bzd = summary.earnings.byCurrency.find((c) => c.currency === 'BZD');
    const usd = summary.earnings.byCurrency.find((c) => c.currency === 'USD');
    expect(bzd).toMatchObject({ todayMinor: 1000, weekMinor: 1000, pendingPayoutMinor: 0 });
    expect(usd).toMatchObject({ todayMinor: 500, weekMinor: 500, pendingPayoutMinor: 500 });
  });

  it('a single-currency driver still sees the flat today/week/pendingPayout figures directly', async () => {
    const driver = await makeDriverProfile();
    const now = new Date('2026-09-27T02:00:00.000Z');
    const startOfToday = new Date('2026-09-26T06:00:00.000Z');

    const leg = await seedLeg();
    await ctx.prisma.driverEarning.create({
      data: {
        driverProfileId: driver.driverProfileId, shipmentLegId: leg.id, currency: 'BZD', method: 'FLAT',
        grossMinor: 700n, netMinor: 700n, status: 'PENDING', snapshot: {},
        createdAt: new Date(startOfToday.getTime() + 3_600_000),
      },
    });

    const service = new DriverOperationsService(ctx.prisma as unknown as PrismaService);
    const summary = await service.summary(driver.driverProfileId, driver.userId, now);

    expect(summary.earnings.todayMinor).toBe(700);
    expect(summary.earnings.weekMinor).toBe(700);
    expect(summary.earnings.pendingPayoutMinor).toBe(700);
    expect(summary.earnings.byCurrency).toEqual([{ currency: 'BZD', todayMinor: 700, weekMinor: 700, pendingPayoutMinor: 700 }]);
  });
});
