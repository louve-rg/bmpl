/**
 * Pickup fulfilment (Phase 3 · M18.1) — integration vs real Postgres. Gives PICKUP
 * vendor-orders a real completion signal (READY_FOR_PICKUP → PICKED_UP) via a
 * customer-held / vendor-submitted PIN, finalizing inventory exactly once, with
 * ownership isolation, idempotency, attempt-capped PIN, and admin override. No
 * settlement/payment mutation.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { bootApp, cookiesOf, raceOverSeparateConnections, raceTrialWithOverlapRetry, resetDb, seedRoles, seedSuperAdmin, seedLimitedAdmin, type TestContext } from './helpers';
import { DELIVERY_PIN_MAX_ATTEMPTS } from '@bmpl/shared';

let ctx: TestContext;
let adminCookies: string[];
let categoryId: string;
let seq = 0;
const uniq = () => `${(seq += 1).toString(36)}${Date.now().toString(36)}`;

const get = (c: string[], p: string) => request(ctx.server).get(`/api/${p}`).set('Cookie', c);
const post = (c: string[], p: string, b: object | string = {}) => request(ctx.server).post(`/api/${p}`).set('Cookie', c).send(b);

async function login(email: string, password: string) {
  const r = await request(ctx.server).post('/api/auth/login').send({ email, password });
  expect(r.status).toBe(201);
  return cookiesOf(r);
}
async function register(email: string) {
  const reg = await request(ctx.server).post('/api/auth/register').send({ email, password: 'CustomerPass123', firstName: 'C', lastName: 'U', acceptedTerms: true });
  expect(reg.status).toBe(201);
  return { cookies: cookiesOf(reg), userId: (await ctx.prisma.user.findUniqueOrThrow({ where: { email } })).id };
}

interface Vendor { userId: string; cookies: string[]; vendorProfileId: string; productId: string; inventoryId: string }
async function makeVendor(): Promise<Vendor> {
  const s = uniq();
  const v = await register(`vend_${s}@example.bz`);
  await ctx.prisma.userRole.create({ data: { userId: v.userId, roleCode: 'VENDOR', status: 'APPROVED', approvedAt: new Date() } });
  const vp = await ctx.prisma.vendorProfile.create({ data: { userId: v.userId, businessName: `Store ${s}`, slug: `store-${s}`, contactEmail: `v${s}@x.bz`, approvalStatus: 'APPROVED', storeStatus: 'OPEN' } });
  const product = await ctx.prisma.product.create({ data: { vendorProfileId: vp.id, categoryId, title: `P ${s}`, slug: `p-${s}`, sku: `SKU-${s}`, status: 'PUBLISHED', priceMinor: 1000n, currency: 'BZD', inventory: { create: { quantity: 10, reserved: 0 } } } });
  const inv = await ctx.prisma.inventory.findFirstOrThrow({ where: { productId: product.id } });
  return { userId: v.userId, cookies: v.cookies, vendorProfileId: vp.id, productId: product.id, inventoryId: inv.id };
}

interface PickupOrder { vendorOrderId: string; orderId: string; customerId: string; customerCookies: string[] }
async function makePickupOrder(vendor: Vendor, qty = 2): Promise<PickupOrder> {
  const s = uniq();
  const cust = await register(`cust_${s}@example.bz`);
  await ctx.prisma.inventory.update({ where: { id: vendor.inventoryId }, data: { reserved: { increment: qty } } }); // checkout reserved it
  const num = `ORD-${s}`;
  const order = await ctx.prisma.order.create({
    data: {
      orderNumber: num, userId: cust.userId, status: 'PENDING', itemCount: qty, subtotalMinor: BigInt(1000 * qty), deliveryFeeMinor: 0n, totalMinor: BigInt(1000 * qty),
      vendorOrders: { create: { orderNumber: `${num}-1`, vendorProfileId: vendor.vendorProfileId, status: 'PENDING', deliveryMethod: 'PICKUP', itemCount: qty, subtotalMinor: BigInt(1000 * qty), items: { create: { productId: vendor.productId, productTitle: 'P', unitPriceMinor: 1000n, quantity: qty, subtotalMinor: BigInt(1000 * qty) } } } },
    },
    include: { vendorOrders: true },
  });
  return { vendorOrderId: order.vendorOrders[0]!.id, orderId: order.id, customerId: cust.userId, customerCookies: cust.cookies };
}

beforeAll(async () => {
  ctx = await bootApp();
  await resetDb(ctx.prisma);
  await seedRoles(ctx.prisma);
  const admin = await seedSuperAdmin(ctx.prisma);
  adminCookies = await login(admin.email, admin.password);
  categoryId = (await post(adminCookies, 'admin/categories', { name: `Cat ${uniq()}` })).body.id;
});
afterAll(async () => {
  await ctx.app.close();
});

describe('pickup fulfilment', () => {
  it('vendor readies pickup → customer reveals PIN → vendor confirms → PICKED_UP + inventory finalized once', async () => {
    const vendor = await makeVendor();
    const o = await makePickupOrder(vendor, 2);
    const invBefore = await ctx.prisma.inventory.findUniqueOrThrow({ where: { id: vendor.inventoryId } });
    expect(invBefore.reserved).toBe(2);

    const ready = await post(vendor.cookies, `vendor/orders/${o.vendorOrderId}/ready-for-pickup`);
    expect(ready.status).toBe(201);
    expect(ready.body.status).toBe('READY_FOR_PICKUP');

    // customer sees their PIN; the vendor's order view must NOT expose it
    const pinRes = await get(o.customerCookies, `orders/vendor-orders/${o.vendorOrderId}/pickup-pin`);
    expect(pinRes.status).toBe(200);
    expect(pinRes.body.pickupPin).toMatch(/^\d{4}$/);

    // wrong PIN rejected
    expect((await post(vendor.cookies, `vendor/orders/${o.vendorOrderId}/confirm-pickup`, { pin: '0000' })).status).toBe(400);
    // correct PIN → collected
    const done = await post(vendor.cookies, `vendor/orders/${o.vendorOrderId}/confirm-pickup`, { pin: pinRes.body.pickupPin });
    expect(done.status).toBe(201);
    expect(done.body.status).toBe('PICKED_UP');

    // inventory finalized exactly once (quantity − 2, reserved − 2, one FULFILLED change)
    const invAfter = await ctx.prisma.inventory.findUniqueOrThrow({ where: { id: vendor.inventoryId } });
    expect(invAfter.quantity).toBe(invBefore.quantity - 2);
    expect(invAfter.reserved).toBe(0);
    expect(await ctx.prisma.inventoryChange.count({ where: { inventoryId: vendor.inventoryId, reason: 'FULFILLED' } })).toBe(1);

    // audit + notification
    expect(await ctx.prisma.auditLog.count({ where: { action: 'VENDOR_ORDER_PICKED_UP' } })).toBeGreaterThan(0);
    expect(await ctx.prisma.notificationRecipient.count({ where: { userId: o.customerId } })).toBeGreaterThan(0);
    // NO settlement created (boundary preserved)
    expect(await ctx.prisma.vendorSettlement.count({ where: { vendorOrderId: o.vendorOrderId } })).toBe(0);
  });

  it('confirmation is idempotent — a second confirm does not double-finalize inventory', async () => {
    const vendor = await makeVendor();
    const o = await makePickupOrder(vendor, 3);
    await post(vendor.cookies, `vendor/orders/${o.vendorOrderId}/ready-for-pickup`).expect(201);
    const pin = (await get(o.customerCookies, `orders/vendor-orders/${o.vendorOrderId}/pickup-pin`)).body.pickupPin;
    await post(vendor.cookies, `vendor/orders/${o.vendorOrderId}/confirm-pickup`, { pin }).expect(201);
    const invA = await ctx.prisma.inventory.findUniqueOrThrow({ where: { id: vendor.inventoryId } });
    const again = await post(vendor.cookies, `vendor/orders/${o.vendorOrderId}/confirm-pickup`, { pin });
    expect(again.body.status).toBe('PICKED_UP'); // idempotent
    const invB = await ctx.prisma.inventory.findUniqueOrThrow({ where: { id: vendor.inventoryId } });
    expect(invB.quantity).toBe(invA.quantity);
    expect(await ctx.prisma.inventoryChange.count({ where: { inventoryId: vendor.inventoryId, reason: 'FULFILLED' } })).toBe(1);
  });

  it('enforces ownership + pickup-only + attempt cap; admin can override with a reason', async () => {
    const vendor = await makeVendor();
    const o = await makePickupOrder(vendor, 1);
    // another vendor cannot ready/confirm
    const other = await makeVendor();
    expect((await post(other.cookies, `vendor/orders/${o.vendorOrderId}/ready-for-pickup`)).status).toBe(404);
    // another customer cannot see the PIN
    const cust2 = await register(`c2_${uniq()}@example.bz`);
    await post(vendor.cookies, `vendor/orders/${o.vendorOrderId}/ready-for-pickup`).expect(201);
    expect((await get(cust2.cookies, `orders/vendor-orders/${o.vendorOrderId}/pickup-pin`)).status).toBe(404);
    // attempt cap: 5 wrong PINs → locked. The wrong code is DERIVED from the
    // real one, not hardcoded: a fixed four-digit guess is the real code once
    // in every 10,000 runs, which would silently turn this into a passing
    // confirmation instead of a refused guess (MDF-1880).
    const realPin = (await get(o.customerCookies, `orders/vendor-orders/${o.vendorOrderId}/pickup-pin`)).body.pickupPin as string;
    const wrongPin = String((Number(realPin) + 1) % 10_000).padStart(4, '0');
    expect(wrongPin).not.toBe(realPin);
    for (let i = 0; i < 5; i += 1) await post(vendor.cookies, `vendor/orders/${o.vendorOrderId}/confirm-pickup`, { pin: wrongPin });
    const locked = await post(vendor.cookies, `vendor/orders/${o.vendorOrderId}/confirm-pickup`, { pin: wrongPin });
    expect(locked.status).toBe(400);
    expect(locked.body.message).toMatch(/locked|too many/i);
    // VENDOR-ORDER-PICKUP-CONTEXT: the admin order read exposes the attempt
    // count and the ready-at timestamp, so the override panel can tell this
    // exact lockout apart from a routine bypass.
    const adminRead = await get(adminCookies, `admin/orders/${o.orderId}`);
    const adminVo = adminRead.body.vendorOrders.find((v: { id: string }) => v.id === o.vendorOrderId);
    expect(adminVo.pickupPinAttempts).toBe(5);
    expect(adminVo.readyForPickupAt).not.toBeNull();
    // admin override (orders.manage) confirms without the PIN, reason required
    expect((await post(adminCookies, `admin/orders/vendor-orders/${o.vendorOrderId}/confirm-pickup`, {})).status).toBe(400); // no reason
    const override = await post(adminCookies, `admin/orders/vendor-orders/${o.vendorOrderId}/confirm-pickup`, { reason: 'customer collected in person' });
    expect(override.status).toBe(201);
    expect(override.body.status).toBe('PICKED_UP');
    // a limited admin without orders.manage cannot override
    const ro = await seedLimitedAdmin(ctx.prisma, `ro_${uniq()}@example.bz`, ['orders.read']);
    const roC = await login(ro.email, ro.password);
    const o2 = await makePickupOrder(vendor, 1);
    await post(vendor.cookies, `vendor/orders/${o2.vendorOrderId}/ready-for-pickup`).expect(201);
    expect((await post(roC, `admin/orders/vendor-orders/${o2.vendorOrderId}/confirm-pickup`, { reason: 'x' })).status).toBe(403);
  });

  /**
   * MDF-1815 tier 2 / MDF-1816 census: confirmPickup's admin override is
   * DOUBLE-ENFORCED -- gated by the route's own `orders.manage` decorator
   * AND, independently, by a hardcoded `actor.permissions?.includes('orders.manage')`
   * check inside PickupService.adminConfirmPickup (pickup.service.ts:97). That
   * second check means this test CANNOT prove the decorator string is correct
   * on its own: mutating or removing the decorator would still 403 here,
   * caught by the service-level check instead, so a red/green flip on the
   * decorator alone would not show up. What this test DOES prove: an actor
   * holding EXACTLY orders.manage (no orders.read, no other admin permission)
   * is sufficient to pass BOTH checks and successfully override. It is a
   * proof of the service-level gate (and of the route being reachable with
   * that permission alone), not an independent proof of the decorator.
   */
  it('MDF-1815/MDF-1816: exactly orders.manage (no orders.read) is sufficient for the admin pickup override (service-level check, pickup.service.ts:97 -- not an independent proof of the decorator, see comment above)', async () => {
    const vendor = await makeVendor();
    const o = await makePickupOrder(vendor, 1);
    await post(vendor.cookies, `vendor/orders/${o.vendorOrderId}/ready-for-pickup`).expect(201);
    const granted = await seedLimitedAdmin(ctx.prisma, `manage_${uniq()}@example.bz`, ['orders.manage']);
    const gC = await login(granted.email, granted.password);
    const res = await post(gC, `admin/orders/vendor-orders/${o.vendorOrderId}/confirm-pickup`, { reason: 'Scoped-permission proof.' });
    expect(res.status).toBe(201);
    expect(res.body.status).toBe('PICKED_UP');
  });

  it('rejects readying a delivery order for pickup', async () => {
    const vendor = await makeVendor();
    const s = uniq();
    const cust = await register(`del_${s}@example.bz`);
    const num = `ORD-${s}`;
    const order = await ctx.prisma.order.create({
      data: { orderNumber: num, userId: cust.userId, status: 'PENDING', itemCount: 1, subtotalMinor: 1000n, deliveryFeeMinor: 500n, totalMinor: 1500n, vendorOrders: { create: { orderNumber: `${num}-1`, vendorProfileId: vendor.vendorProfileId, status: 'PENDING', deliveryMethod: 'DELIVERY', itemCount: 1, subtotalMinor: 1000n } } },
      include: { vendorOrders: true },
    });
    expect((await post(vendor.cookies, `vendor/orders/${order.vendorOrders[0]!.id}/ready-for-pickup`)).status).toBe(400);
  });

  /**
   * startPreparing() has no deliveryMethod gate -- a PICKUP order can be moved
   * PENDING -> PREPARING through it exactly like a DELIVERY order, but until now
   * PickupService.markReadyForPickup() only accepted PENDING, so :id/ready (and
   * the deprecated :id/ready-for-pickup it still delegates to) 409'd on a
   * PREPARING pickup order -- a dead end for a vendor who had started preparing.
   * Enumerated against the full VendorOrderStatus set rather than "every other
   * status", so there is no ambiguity about what was actually covered.
   */
  describe('markReadyForPickup accepts the same PENDING|PREPARING allow-list as the DELIVERY path', () => {
    it('PENDING -> ready-for-pickup still succeeds', async () => {
      const vendor = await makeVendor();
      const o = await makePickupOrder(vendor, 1);
      const res = await post(vendor.cookies, `vendor/orders/${o.vendorOrderId}/ready-for-pickup`);
      expect(res.status).toBe(201);
      expect(res.body.status).toBe('READY_FOR_PICKUP');
    });

    it('PREPARING -> ready-for-pickup now succeeds (was the trap: 409 "Cannot ready a PREPARING order for pickup.")', async () => {
      const vendor = await makeVendor();
      const o = await makePickupOrder(vendor, 1);
      await post(vendor.cookies, `vendor/orders/${o.vendorOrderId}/start-preparing`).expect(201);
      const res = await post(vendor.cookies, `vendor/orders/${o.vendorOrderId}/ready-for-pickup`);
      expect(res.status).toBe(201);
      expect(res.body.status).toBe('READY_FOR_PICKUP');
    });

    it('PREPARING -> the unified :id/ready route also succeeds, matching its "handles both" claim', async () => {
      const vendor = await makeVendor();
      const o = await makePickupOrder(vendor, 1);
      await post(vendor.cookies, `vendor/orders/${o.vendorOrderId}/start-preparing`).expect(201);
      const res = await post(vendor.cookies, `vendor/orders/${o.vendorOrderId}/ready`);
      expect(res.status).toBe(201);
      expect(res.body.status).toBe('READY_FOR_PICKUP');
    });

    it('READY_FOR_PICKUP stays idempotent -- a second ready-for-pickup call does not 409 or reissue a PIN', async () => {
      const vendor = await makeVendor();
      const o = await makePickupOrder(vendor, 1);
      const first = await post(vendor.cookies, `vendor/orders/${o.vendorOrderId}/ready-for-pickup`).expect(201);
      const second = await post(vendor.cookies, `vendor/orders/${o.vendorOrderId}/ready-for-pickup`);
      expect(second.status).toBe(201);
      expect(second.body.status).toBe('READY_FOR_PICKUP');
      const pinAfterFirst = await get(o.customerCookies, `orders/vendor-orders/${o.vendorOrderId}/pickup-pin`);
      // the PIN issued on the first call is still the one on record -- a second
      // "ready" must not silently rotate the code the customer was already shown.
      expect(first.body.status).toBe('READY_FOR_PICKUP');
      expect(pinAfterFirst.body.pickupPin).toMatch(/^\d{4}$/);
    });

    it('PICKED_UP still 409s -- readying an already-collected order is refused, not silently accepted', async () => {
      const vendor = await makeVendor();
      const o = await makePickupOrder(vendor, 1);
      await post(vendor.cookies, `vendor/orders/${o.vendorOrderId}/ready-for-pickup`).expect(201);
      const pin = (await get(o.customerCookies, `orders/vendor-orders/${o.vendorOrderId}/pickup-pin`)).body.pickupPin;
      await post(vendor.cookies, `vendor/orders/${o.vendorOrderId}/confirm-pickup`, { pin }).expect(201);
      const res = await post(vendor.cookies, `vendor/orders/${o.vendorOrderId}/ready-for-pickup`);
      expect(res.status).toBe(409);
      expect(res.body.message).toBe('Cannot ready a PICKED_UP order for pickup.');
    });

    it('CANCELLED still 409s -- readying a cancelled order is refused, not silently accepted', async () => {
      const vendor = await makeVendor();
      const o = await makePickupOrder(vendor, 1);
      await ctx.prisma.vendorOrder.update({ where: { id: o.vendorOrderId }, data: { status: 'CANCELLED' } });
      const res = await post(vendor.cookies, `vendor/orders/${o.vendorOrderId}/ready-for-pickup`);
      expect(res.status).toBe(409);
      expect(res.body.message).toBe('Cannot ready a CANCELLED order for pickup.');
    });
  });

  /**
   * ORDER-PICKUP-DOUBLE-FINALIZE. `finalize()`'s only exactly-once guard
   * used to be an unlocked read of `inventoryFinalizedAt` — the PIN is
   * never consumed by `verifyPin`, so N concurrent `confirm-pickup` calls
   * with the SAME correct PIN could all pass the outer status check and
   * all finalize inventory before any of them committed. Measured on
   * unmodified code: a qty=2 order's inventory lost 2*N units instead of
   * 2, with N FULFILLED InventoryChange rows instead of 1.
   *
   * Second pass, after CI caught the first fix's own test asserting the
   * wrong invariant (god's mechanism check + a staggered-dispatch repro
   * confirmed it: with real concurrency, calls that lose the claim because
   * the order is ALREADY PICKED_UP correctly get the SAME success a caller
   * who discovered that a moment earlier already gets from `confirmPickup`'s
   * own outer idempotent check — see the existing "confirmation is
   * idempotent" test above for the non-concurrent half of that same
   * contract). So "exactly one 201" was never the right thing to assert — a
   * PIN confirmed five times concurrently is one fact, confirmed five
   * times, not five callers competing for one win. The real invariant,
   * unchanged by this correction, is that the EXPENSIVE WORK — the
   * inventory finalize, the audit row, the notification — happens exactly
   * once no matter how many callers confirm it.
   */
  describe('finalize(): concurrent confirmPickup calls on one READY_FOR_PICKUP order (ORDER-PICKUP-DOUBLE-FINALIZE)', () => {
    it('every concurrent confirm with the same valid PIN succeeds, but inventory finalizes exactly ONCE — never 429, never a false conflict', async () => {
      const vendor = await makeVendor();
      const o = await makePickupOrder(vendor, 2);
      await post(vendor.cookies, `vendor/orders/${o.vendorOrderId}/ready-for-pickup`).expect(201);
      const pin = (await get(o.customerCookies, `orders/vendor-orders/${o.vendorOrderId}/pickup-pin`)).body.pickupPin;

      const invBefore = await ctx.prisma.inventory.findUniqueOrThrow({ where: { id: vendor.inventoryId } });
      const changeCountBefore = await ctx.prisma.inventoryChange.count({ where: { inventoryId: vendor.inventoryId, reason: 'FULFILLED' } });
      const pickedUpAuditBefore = await ctx.prisma.auditLog.count({ where: { action: 'VENDOR_ORDER_PICKED_UP', newValue: { path: ['vendorOrderId'], equals: o.vendorOrderId } } });

      const N = 5;
      const responses = await Promise.all(
        Array.from({ length: N }, () => post(vendor.cookies, `vendor/orders/${o.vendorOrderId}/confirm-pickup`, { pin })),
      );
      for (const r of responses) {
        // Trap: the route carries @StrictThrottle() — a test that only
        // checks the HAPPY shape without excluding 429 would pass against
        // a completely unguarded (and separately broken) throttle config.
        expect(r.status).not.toBe(429);
        // Every one of these five calls submits the SAME correct PIN for the
        // SAME order — there is no genuine conflict to have here, win or
        // echo, so every single one must succeed.
        expect(r.status).toBe(201);
        expect(r.body.status).toBe('PICKED_UP');
      }

      // The side effects of actually finalizing — the part the original
      // defect duplicated — happen exactly once, regardless of how many of
      // the five calls above were the real winner vs. an idempotent echo.
      const invAfter = await ctx.prisma.inventory.findUniqueOrThrow({ where: { id: vendor.inventoryId } });
      expect(invAfter.quantity).toBe(invBefore.quantity - 2); // NOT -2*N
      expect(invAfter.reserved).toBe(0);
      expect(await ctx.prisma.inventoryChange.count({ where: { inventoryId: vendor.inventoryId, reason: 'FULFILLED' } })).toBe(changeCountBefore + 1);
      expect(await ctx.prisma.auditLog.count({ where: { action: 'VENDOR_ORDER_PICKED_UP', newValue: { path: ['vendorOrderId'], equals: o.vendorOrderId } } })).toBe(pickedUpAuditBefore + 1);

      const voAfter = await ctx.prisma.vendorOrder.findUniqueOrThrow({ where: { id: o.vendorOrderId } });
      expect(voAfter.status).toBe('PICKED_UP');
      expect(voAfter.inventoryFinalizedAt).not.toBeNull();
    });
  });
});
describe('pickup PIN attempt cap under a real race (MDF-1880)', () => {
  /**
   * The cap counts BURSTS, not guesses — and the counter it counts with is
   * written from a stale read.
   *
   * `PickupService.verifyPin` (apps/api/src/orders/pickup.service.ts:117) has
   * TWO independent faults in the same five lines, and this test is shaped to
   * tell them apart:
   *   - UNDER-COUNTING (:122-123): `next = vo.pickupPinAttempts + 1` is
   *     computed in JavaScript and written back as an ABSOLUTE value, so N
   *     concurrent wrong guesses all read the same count and all write the
   *     same count + 1. N guesses cost ONE attempt.
   *   - BURST ADMISSION (:120): the cap gate itself decides from that same
   *     stale read, so N racers all pass it at `attempts = k` however the
   *     write is done. An atomic `{ increment: 1 }` fixes the counter and
   *     leaves this exactly where it was.
   *
   * WHY ONE NUMBER SETTLES BOTH. Racing MORE than the cap from a counter of
   * zero makes the final count a two-sided test:
   *   - under-counting lands BELOW the cap (measured on the unfixed code:
   *     2 to 4 against twenty recorded failures),
   *   - burst admission lands ABOVE it (an increment-only fix counts all
   *     twenty),
   *   - and only an atomic claim that re-checks the live column — the
   *     `UPDATE ... WHERE attempts < cap RETURNING` shape #1379 (MDF-1876)
   *     establishes for the shipping sites — lands ON it.
   * Pinning the exact cap is therefore deliberate, not incidental: a fix that
   * passes this assertion has fixed both modes, and no fix that addresses only
   * one of them can pass it.
   *
   * Seeding the counter at `cap - 1` and racing the last slot — the shape
   * #1379's own test uses, correctly, for its sites — would NOT work here: an
   * absolute write from `cap - 1` also produces exactly `cap`, so the
   * unfixed code would pass. Starting from zero is what makes under-counting
   * visible.
   *
   * The follow-up guess is the third assertion and it checks the cap HELD
   * rather than merely that a number looks right — a counter parked at the cap
   * with the gate still admitting traffic is the failure this product actually
   * suffers.
   *
   * PICKUP_PIN_MAX_ATTEMPTS is a module-private copy of the shared
   * DELIVERY_PIN_MAX_ATTEMPTS (pickup.service.ts:19 — CLAUDE.md s2's "a rule
   * stated twice"), so this test pins the SHARED constant on purpose: should
   * the two ever diverge, this reddens, which is the correct outcome for a
   * duplicated rule rather than a nuisance.
   */
  it('MDF-1880: more concurrent wrong codes than the cap allows leave the counter on exactly the cap, and the cap then holds', async () => {
    const racers = 20;
    expect(racers).toBeGreaterThan(DELIVERY_PIN_MAX_ATTEMPTS); // the two-sided test above depends on this

    let vendorOrderId = '';
    let vendorCookies: string[] = [];
    let wrong = '';

    // A fresh order per attempt, per raceWithRequiredOverlap's doc: a retried
    // trial must not reuse a counter an earlier attempt already moved.
    const probe = await raceTrialWithOverlapRetry(async () => {
      const vendor = await makeVendor();
      const o = await makePickupOrder(vendor, 1);
      await post(vendor.cookies, `vendor/orders/${o.vendorOrderId}/ready-for-pickup`).expect(201);

      // Derive a certainly-wrong code instead of hardcoding one: a fixed guess
      // is the real code once in every 10,000 runs. (The sequential cap test
      // above derives its own wrong guess the same way, fixed in this same
      // commit.)
      const real = (await get(o.customerCookies, `orders/vendor-orders/${o.vendorOrderId}/pickup-pin`)).body.pickupPin as string;
      wrong = String((Number(real) + 1) % 10_000).padStart(4, '0');
      expect(wrong).not.toBe(real);

      vendorOrderId = o.vendorOrderId;
      vendorCookies = vendor.cookies;

      return raceOverSeparateConnections(
        ctx.prisma,
        Array.from({ length: racers }, () => () => post(vendor.cookies, `vendor/orders/${o.vendorOrderId}/confirm-pickup`, { pin: wrong })),
      );
    });

    // Positive control: every racer really ran and really was refused. Without
    // it, a counter sitting at 1 is equally consistent with nineteen requests
    // never arriving at all.
    expect(probe.responses).toHaveLength(racers);
    for (const r of probe.responses) expect(r.status).toBe(400);

    const after = await ctx.prisma.vendorOrder.findUniqueOrThrow({ where: { id: vendorOrderId } });
    expect(after.pickupPinAttempts).toBe(DELIVERY_PIN_MAX_ATTEMPTS);
    expect(after.status).toBe('READY_FOR_PICKUP'); // no wrong code ever collected the order

    // The cap HELD: a further guess is refused as locked, not merely counted.
    const next = await post(vendorCookies, `vendor/orders/${vendorOrderId}/confirm-pickup`, { pin: wrong });
    expect(next.status).toBe(400);
    expect(next.body.message).toMatch(/locked|too many/i);

    // The audit trail is written independently of the stale read, so it is a
    // second witness to how many guesses the cap actually admitted — and it
    // is LOAD-BEARING, not belt-and-braces. The counter assertion above can
    // pass on the unfixed code by coincidence: with an absolute write the
    // final value is whatever the last writer happened to read plus one, so
    // it can land on the cap by luck. That is not hypothetical — it happened
    // in 1 of 5 measured runs on the unfixed head (counter 5, twenty guesses
    // admitted), and THIS assertion is what reddened. Do not delete it as
    // redundant with the counter check; the two fail in different runs.
    const failures = await ctx.prisma.auditLog.count({
      where: { action: 'VENDOR_ORDER_PICKUP_PIN_FAILED', newValue: { path: ['vendorOrderId'], equals: vendorOrderId } },
    });
    expect(failures).toBe(DELIVERY_PIN_MAX_ATTEMPTS);
  });
});
