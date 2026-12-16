/**
 * Payments & wallet holds (Phase 3 · M11 — foundation) — integration vs real Postgres.
 * Checkout creates a Payment (CREATED→PENDING) + soft WalletHold (HELD) + a PENDING
 * LedgerReference, idempotently. NO money moves: no wallet ledger entries, no balance
 * change. Release cancels the payment + releases the hold. Plus authz/ownership/audit.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { bootApp, cookiesOf, raceWithRequiredOverlap, resetDb, seedLimitedAdmin, seedRoles, seedSuperAdmin, type TestContext } from './helpers';

let ctx: TestContext;
let adminCookies: string[];
let categoryId: string;

async function login(email: string, password: string): Promise<string[]> {
  const res = await request(ctx.server).post('/api/auth/login').send({ email, password });
  expect(res.status).toBe(201);
  return cookiesOf(res);
}
async function registerCustomer(email: string): Promise<string[]> {
  const reg = await request(ctx.server).post('/api/auth/register').send({ email, password: 'CustomerPass123', firstName: 'C', lastName: 'U', acceptedTerms: true });
  expect(reg.status).toBe(201);
  return cookiesOf(reg);
}
async function makeVendor(email: string, business: string) {
  const cookies = await registerCustomer(email);
  const user = await ctx.prisma.user.findUniqueOrThrow({ where: { email } });
  await ctx.prisma.userRole.create({ data: { userId: user.id, roleCode: 'VENDOR', status: 'APPROVED', approvedAt: new Date() } });
  const profile = await request(ctx.server).post('/api/vendor/profile').set('Cookie', cookies).send({ businessName: business, contactEmail: email });
  const vpId = profile.body.profile.id;
  await request(ctx.server).post('/api/vendor/profile/submit').set('Cookie', cookies).expect(201);
  await request(ctx.server).post(`/api/admin/vendors/${vpId}/approve`).set('Cookie', adminCookies).send({}).expect(201);
  await request(ctx.server).patch('/api/vendor/profile').set('Cookie', cookies).send({ storeStatus: 'OPEN' }).expect(200);
  return { cookies, vpId };
}
async function createProduct(cookies: string[], fields: Record<string, unknown>) {
  const res = await request(ctx.server).post('/api/vendor/products').set('Cookie', cookies).send({ categoryId, ...fields });
  expect(res.status).toBe(201);
  return res.body.id as string;
}
const setStock = (cookies: string[], productId: string, delta: number) =>
  request(ctx.server).post(`/api/vendor/products/${productId}/inventory/adjust`).set('Cookie', cookies).send({ delta, reason: 'RESTOCK' }).expect(201);
const addToCart = (cookies: string[], body: Record<string, unknown>) =>
  request(ctx.server).post('/api/cart/items').set('Cookie', cookies).send(body);
function checkout(cookies: string[], body: Record<string, unknown> = {}, idempotencyKey?: string) {
  const req = request(ctx.server).post('/api/checkout').set('Cookie', cookies);
  if (idempotencyKey) req.set('Idempotency-Key', idempotencyKey);
  return req.send(body);
}

beforeAll(async () => {
  ctx = await bootApp();
  await resetDb(ctx.prisma);
  await seedRoles(ctx.prisma);
  const admin = await seedSuperAdmin(ctx.prisma);
  adminCookies = await login(admin.email, admin.password);
  const cat = await request(ctx.server).post('/api/admin/categories').set('Cookie', adminCookies).send({ name: 'General' });
  categoryId = cat.body.id;
});
afterAll(async () => {
  await ctx.app.close();
});

describe('payment + wallet hold created at checkout (no money moved)', () => {
  let customer: string[];
  let paymentId: string;

  it('creates a PENDING payment, a HELD wallet hold, and a PENDING ledger reference', async () => {
    customer = await registerCustomer('pay_c1@example.bz');
    const vendor = await makeVendor('pay_v1@example.bz', 'PayShop');
    const productId = await createProduct(vendor.cookies, { title: 'Payable', sku: 'PAY', priceMinor: 1000 });
    await setStock(vendor.cookies, productId, 5);
    await addToCart(customer, { productId, quantity: 2 }).expect(201);
    await checkout(customer).expect(201);

    const list = await request(ctx.server).get('/api/payments').set('Cookie', customer).expect(200);
    expect(list.body).toHaveLength(1);
    expect(list.body[0]).toMatchObject({ status: 'PENDING', methodType: 'WALLET', amountMinor: 2000, holdStatus: 'HELD' });
    paymentId = list.body[0].id;

    const detail = await request(ctx.server).get(`/api/payments/${paymentId}`).set('Cookie', customer).expect(200);
    expect(detail.body.status).toBe('PENDING');
    expect(detail.body.holds[0]).toMatchObject({ status: 'HELD', amountMinor: 2000 });
    expect(detail.body.ledgerReferences[0]).toMatchObject({ purpose: 'CUSTOMER_PAYMENT', direction: 'DEBIT', status: 'PENDING' });
    const eventTypes = detail.body.events.map((e: { type: string }) => e.type);
    expect(eventTypes).toEqual(expect.arrayContaining(['CREATED', 'HOLD_CREATED', 'STATE_CHANGED']));
    // status endpoint
    const st = await request(ctx.server).get(`/api/payments/${paymentId}/status`).set('Cookie', customer).expect(200);
    expect(st.body.status).toBe('PENDING');
  });

  it('moved NO money — no wallet ledger entries, wallet balance unchanged', async () => {
    expect(await ctx.prisma.walletLedgerEntry.count()).toBe(0);
    expect(await ctx.prisma.walletTransaction.count()).toBe(0);
    const wallet = await ctx.prisma.walletAccount.findFirstOrThrow({ where: { user: { email: 'pay_c1@example.bz' }, type: 'USER' } });
    expect(wallet.cachedBalanceMinor).toBe(0n);
  });

  it('wrote payment + hold + state-change audit rows', async () => {
    for (const action of ['PAYMENT_CREATED', 'WALLET_HOLD_CREATED', 'PAYMENT_STATE_CHANGED'] as const) {
      expect(await ctx.prisma.auditLog.count({ where: { action } })).toBeGreaterThan(0);
    }
  });
});

describe('multi-vendor order relationship', () => {
  it('one payment references the whole order and its vendor-order split', async () => {
    const customer = await registerCustomer('pay_c2@example.bz');
    const a = await makeVendor('pay_v2a@example.bz', 'Alpha');
    const b = await makeVendor('pay_v2b@example.bz', 'Beta');
    const pa = await createProduct(a.cookies, { title: 'A Item', sku: 'A1', priceMinor: 1000 });
    const pb = await createProduct(b.cookies, { title: 'B Item', sku: 'B1', priceMinor: 2000 });
    await setStock(b.cookies, pb, 5);
    await addToCart(customer, { productId: pa, quantity: 1 }).expect(201);
    await addToCart(customer, { productId: pb, quantity: 1 }).expect(201);
    await checkout(customer).expect(201);

    const list = await request(ctx.server).get('/api/payments').set('Cookie', customer).expect(200);
    expect(list.body).toHaveLength(1);
    const detail = await request(ctx.server).get(`/api/payments/${list.body[0].id}`).set('Cookie', customer).expect(200);
    expect(detail.body.amountMinor).toBe(3000);
    expect(detail.body.order.vendorOrders).toHaveLength(2);
  });
});

describe('idempotent checkout — duplicate requests never create duplicate payments', () => {
  it('replays the original order/payment for the same Idempotency-Key', async () => {
    const customer = await registerCustomer('pay_idem@example.bz');
    const vendor = await makeVendor('pay_videm@example.bz', 'IdemShop');
    const productId = await createProduct(vendor.cookies, { title: 'Idem', sku: 'IDEM', priceMinor: 1000 });
    await setStock(vendor.cookies, productId, 5);
    await addToCart(customer, { productId, quantity: 1 }).expect(201);

    const first = await checkout(customer, {}, 'key-abc').expect(201);
    const orderId = first.body.id;
    expect(first.body.replayed).toBeUndefined(); // WS1-CHECKOUT-INTEGRITY: a fresh create never carries the flag
    // Cart is now empty; a second call with the SAME key replays (does not 400 or duplicate).
    const second = await checkout(customer, {}, 'key-abc').expect(201);
    expect(second.body.id).toBe(orderId);
    expect(second.body.replayed).toBe(true); // WS1-CHECKOUT-INTEGRITY: same name/semantics as TransferReceipt.replayed

    const userId = (await ctx.prisma.user.findUniqueOrThrow({ where: { email: 'pay_idem@example.bz' } })).id;
    expect(await ctx.prisma.payment.count({ where: { userId } })).toBe(1); // exactly one payment
    expect(await ctx.prisma.order.count({ where: { userId } })).toBe(1); // exactly one order
    expect(await ctx.prisma.auditLog.count({ where: { action: 'IDEMPOTENCY_KEY_REPLAYED' } })).toBeGreaterThan(0);
  });

  // WS1-CHECKOUT-INTEGRITY: identity (userId, scope, key) alone is not enough
  // — a reused key with a DIFFERENT cart/body must be refused, not silently
  // replayed as the older order. Mirrors
  // shipping-idempotency-key.integration.spec.ts's identical case.
  it('refuses the replay when the same key is sent with a DIFFERENT request body', async () => {
    const customer = await registerCustomer('pay_idem_mismatch@example.bz');
    const vendor = await makeVendor('pay_videm_mismatch@example.bz', 'IdemMismatchShop');
    const productId = await createProduct(vendor.cookies, { title: 'IdemMismatch', sku: 'IDEMM', priceMinor: 1000 });
    await setStock(vendor.cookies, productId, 5);

    await addToCart(customer, { productId, quantity: 1 }).expect(201);
    const first = await checkout(customer, { vendors: [{ vendorProfileId: vendor.vpId, deliveryMethod: 'PICKUP', customerNotes: 'A' }] }, 'key-mismatch').expect(201);
    const orderId = first.body.id;

    await addToCart(customer, { productId, quantity: 1 }).expect(201);
    const second = await checkout(customer, { vendors: [{ vendorProfileId: vendor.vpId, deliveryMethod: 'PICKUP', customerNotes: 'B' }] }, 'key-mismatch');
    expect(second.status).toBe(409);
    expect(JSON.stringify(second.body)).toMatch(/already used with a different request/i);

    const userId = (await ctx.prisma.user.findUniqueOrThrow({ where: { email: 'pay_idem_mismatch@example.bz' } })).id;
    expect(await ctx.prisma.order.count({ where: { userId } })).toBe(1); // still just the first order
    expect(await ctx.prisma.order.findUniqueOrThrow({ where: { id: orderId } })).toBeTruthy();
  });

  // The actual field case — a dropped connection or a double-tap sends the
  // SAME request twice before either has a response. Both must succeed with
  // the SAME order; never a 500, never two orders, never two charges.
  it('two real concurrent checkouts on a brand-new key succeed with the SAME order', async () => {
    const customer = await registerCustomer('pay_idem_race@example.bz');
    const vendor = await makeVendor('pay_videm_race@example.bz', 'IdemRaceShop');
    const productId = await createProduct(vendor.cookies, { title: 'IdemRace', sku: 'IDEMR', priceMinor: 1000 });
    await setStock(vendor.cookies, productId, 5);
    await addToCart(customer, { productId, quantity: 1 }).expect(201);

    const [a, b] = await Promise.all([checkout(customer, {}, 'key-race'), checkout(customer, {}, 'key-race')]);
    expect([a.status, b.status]).toEqual([201, 201]);
    expect(a.body.id).toBe(b.body.id);
    // Exactly one of the two is the creator (no flag), the other replayed the winner's result.
    expect([a.body.replayed, b.body.replayed].filter(Boolean)).toHaveLength(1);

    const userId = (await ctx.prisma.user.findUniqueOrThrow({ where: { email: 'pay_idem_race@example.bz' } })).id;
    expect(await ctx.prisma.order.count({ where: { userId } })).toBe(1);
    expect(await ctx.prisma.payment.count({ where: { userId } })).toBe(1);
    const row = await ctx.prisma.idempotencyKey.findFirstOrThrow({ where: { userId, scope: 'checkout', key: 'key-race' } });
    expect(row.status).toBe('COMPLETED');
    expect(row.resultOrderId).toBe(a.body.id);
  });

  it('two concurrent checkouts on a brand-new key with DIFFERENT bodies: one succeeds, the other is refused', async () => {
    const customer = await registerCustomer('pay_idem_race_mismatch@example.bz');
    const vendor = await makeVendor('pay_videm_race_mismatch@example.bz', 'IdemRaceMismatchShop');
    const productId = await createProduct(vendor.cookies, { title: 'IdemRaceMismatch', sku: 'IDEMRM', priceMinor: 1000 });
    await setStock(vendor.cookies, productId, 5);
    await addToCart(customer, { productId, quantity: 1 }).expect(201);

    const [a, b] = await Promise.all([
      checkout(customer, { vendors: [{ vendorProfileId: vendor.vpId, deliveryMethod: 'PICKUP', customerNotes: 'A' }] }, 'key-race-mismatch'),
      checkout(customer, { vendors: [{ vendorProfileId: vendor.vpId, deliveryMethod: 'PICKUP', customerNotes: 'B' }] }, 'key-race-mismatch'),
    ]);

    const statuses = [a.status, b.status].sort();
    expect(statuses).toEqual([201, 409]);
    const refused = a.status === 409 ? a : b;
    expect(JSON.stringify(refused.body)).toMatch(/already used with a different request/i);

    const userId = (await ctx.prisma.user.findUniqueOrThrow({ where: { email: 'pay_idem_race_mismatch@example.bz' } })).id;
    expect(await ctx.prisma.order.count({ where: { userId } })).toBe(1); // whichever body won, only one order
  });

  it('two real concurrent checkouts of the SAME cart from DIFFERENT browser sessions (no shared key) still yield exactly ONE order (WS1-CHECKOUT-INTEGRITY)', async () => {
    // An idempotency key cannot catch this one: two independent tabs supply
    // two DIFFERENT keys, both well-formed, so a key-scoped mechanism is
    // right to allow both through. Only the cart-row lock in runCheckout
    // stops this — reproduces Dwight's live finding (MDF-1 cart race).
    const customer = await registerCustomer('pay_cart_race@example.bz');
    const vendor = await makeVendor('pay_vcart_race@example.bz', 'CartRaceShop');
    const productId = await createProduct(vendor.cookies, { title: 'CartRace', sku: 'CARTR', priceMinor: 1000 });
    await setStock(vendor.cookies, productId, 5);
    await addToCart(customer, { productId, quantity: 1 }).expect(201);

    const [a, b] = await Promise.all([checkout(customer, {}, 'tab-a-key'), checkout(customer, {}, 'tab-b-key')]);
    expect([a.status, b.status]).toEqual([201, 201]);
    expect(a.body.id).toBe(b.body.id);
    // Exactly one of the two is the creator (no flag); the other lost the
    // cart-row lock race and must be told honestly — same order, replayed.
    expect([a.body.replayed, b.body.replayed].filter(Boolean)).toHaveLength(1);

    const userId = (await ctx.prisma.user.findUniqueOrThrow({ where: { email: 'pay_cart_race@example.bz' } })).id;
    expect(await ctx.prisma.order.count({ where: { userId } })).toBe(1);
    expect(await ctx.prisma.payment.count({ where: { userId } })).toBe(1);
    expect((await ctx.prisma.cart.findUniqueOrThrow({ where: { userId } })).lastOrderId).toBe(a.body.id);
  });
});

describe('wallet hold release + payment cancel (via order reservation release)', () => {
  it('releases the HELD hold and cancels the payment', async () => {
    const customer = await registerCustomer('pay_rel@example.bz');
    const vendor = await makeVendor('pay_vrel@example.bz', 'RelPayShop');
    const productId = await createProduct(vendor.cookies, { title: 'RelPay', sku: 'RELP', priceMinor: 1000 });
    await setStock(vendor.cookies, productId, 5);
    await addToCart(customer, { productId, quantity: 1 }).expect(201);
    const order = (await checkout(customer).expect(201)).body;
    const paymentId = (await request(ctx.server).get('/api/payments').set('Cookie', customer)).body[0].id;

    await request(ctx.server).post(`/api/admin/orders/${order.id}/release-reservations`).set('Cookie', adminCookies).send({ reason: 'Release fixture.' }).expect(201);

    const detail = await request(ctx.server).get(`/api/payments/${paymentId}`).set('Cookie', customer).expect(200);
    expect(detail.body.status).toBe('CANCELLED');
    expect(detail.body.holds[0].status).toBe('RELEASED');
    expect(detail.body.ledgerReferences[0].status).toBe('VOID');
    const eventTypes = detail.body.events.map((e: { type: string }) => e.type);
    expect(eventTypes).toContain('HOLD_RELEASED');
    expect(await ctx.prisma.auditLog.count({ where: { action: 'WALLET_HOLD_RELEASED' } })).toBeGreaterThan(0);
    // still no money moved
    expect(await ctx.prisma.walletLedgerEntry.count()).toBe(0);
  });
});

describe('authorization + ownership', () => {
  let owner: string[];
  let other: string[];
  let paymentId: string;

  beforeAll(async () => {
    owner = await registerCustomer('pay_own@example.bz');
    other = await registerCustomer('pay_other@example.bz');
    const vendor = await makeVendor('pay_vown@example.bz', 'OwnShop');
    const productId = await createProduct(vendor.cookies, { title: 'Own', sku: 'OWN', priceMinor: 1000 });
    await setStock(vendor.cookies, productId, 5);
    await addToCart(owner, { productId, quantity: 1 }).expect(201);
    await checkout(owner).expect(201);
    paymentId = (await request(ctx.server).get('/api/payments').set('Cookie', owner)).body[0].id;
  });

  it('keeps payments private to their owner', async () => {
    await request(ctx.server).get(`/api/payments/${paymentId}`).set('Cookie', other).expect(404);
    expect((await request(ctx.server).get('/api/payments').set('Cookie', other).expect(200)).body).toEqual([]);
  });

  it('requires authentication', async () => {
    await request(ctx.server).get('/api/payments').expect(401);
    await request(ctx.server).get('/api/admin/payments').expect(401);
  });

  it('gates admin payment views on payments.read', async () => {
    await request(ctx.server).get('/api/admin/payments').set('Cookie', owner).expect(403); // customer
    await request(ctx.server).get('/api/admin/payments').set('Cookie', adminCookies).expect(200); // super-admin
    const ro = await seedLimitedAdmin(ctx.prisma, 'pay_ro@example.bz', ['payments.read']);
    const roCookies = await login(ro.email, ro.password);
    const res = await request(ctx.server).get('/api/admin/payments').set('Cookie', roCookies).expect(200);
    expect(res.body.length).toBeGreaterThan(0);
    const detail = await request(ctx.server).get(`/api/admin/payments/${paymentId}`).set('Cookie', roCookies).expect(200);
    expect(detail.body.customer.email).toBe('pay_own@example.bz');
    // a limited admin WITHOUT payments.read cannot read payments
    const noPerm = await seedLimitedAdmin(ctx.prisma, 'pay_noperm@example.bz', ['orders.read']);
    const npCookies = await login(noPerm.email, noPerm.password);
    await request(ctx.server).get('/api/admin/payments').set('Cookie', npCookies).expect(403);
  });
});

describe('ORD-RELEASE-NO-CAS, second site: concurrent authorize failures on one order (MDF-1823)', () => {
  /**
   * failAuthorization (payments.service.ts:467) guards itself by READING
   * `payment.status` (:485) and `order.reservationsReleasedAt` (:496),
   * releases the order's inventory (:505-:509), and only then writes the
   * flag (:513). Two concurrent callers both read the pre-write values, both
   * pass, and both release — the same read-then-branch defect MDF-1821 was,
   * on the same flag, in a different file.
   *
   * WHAT THIS TEST CLAIMS, as a property: an order's inventory reservation
   * is released AT MOST ONCE, however many authorize attempts fail at the
   * same instant. It does NOT claim anything about the wallet hold, which
   * survives a double release on its own (setting a HELD hold to RELEASED
   * twice writes the same value twice) — asserting on hold status here would
   * be a test that passes against the broken code.
   *
   * WHY A SECOND ORDER IS IN THE FIXTURE, and why the test is worthless
   * without it: inventory.service.ts:296/:392 clamp with
   * `Math.max(0, reserved - qty)`. One order holding 100% of the reserved
   * stock goes 2 -> 0 whether the release ran once or twice, so the floor
   * hides the double entirely. Order B's live, untouched reservation is the
   * only thing that can expose it: correct is 4 -> 2, the defect drives it
   * to 0 and eats stock order B still holds — which
   * inventory.service.ts:259/:360 then treat as available, the oversell
   * path.
   *
   * WHY raceWithRequiredOverlap RATHER THAN Promise.all: if the attempts
   * happen to serialize, every one after the first reads status FAILED,
   * returns early, and the assertions below pass against the broken code —
   * a green that measured nothing. The helper throws instead, loudly, so an
   * inconclusive run cannot be mistaken for a proof. A throw here means
   * rerun, not defect.
   */
  it("releases an order's reservation at most once, so a concurrent failed authorize cannot eat the OTHER order's stock", async () => {
    const customerA = await registerCustomer('pay_race_a@example.bz');
    const customerB = await registerCustomer('pay_race_b@example.bz');
    const vendor = await makeVendor('pay_race_v@example.bz', 'RaceEscrow');
    const productId = await createProduct(vendor.cookies, { title: 'Contested Payable', sku: 'PAYRACE1', priceMinor: 1000 });
    await setStock(vendor.cookies, productId, 10);

    await addToCart(customerA, { productId, quantity: 2 }).expect(201);
    const orderA = (await checkout(customerA).expect(201)).body;
    await addToCart(customerB, { productId, quantity: 2 }).expect(201);
    const orderB = (await checkout(customerB).expect(201)).body;

    const reservedFor = async () =>
      (await ctx.prisma.inventory.findFirstOrThrow({ where: { productId, variantId: null } })).reserved;
    // Both orders reserve the same row. Released correctly, order A's two
    // come off and order B's two stay; released twice, all four go.
    expect(await reservedFor()).toBe(4);

    const list = await request(ctx.server).get('/api/payments').set('Cookie', customerA).expect(200);
    expect(list.body).toHaveLength(1);
    const paymentA = list.body[0].id as string;
    expect(list.body[0].status).toBe('PENDING');

    // Neither customer has funded a wallet, so every attempt fails wallet
    // validation and every attempt reaches failAuthorization. This is a
    // customer double-clicking Pay with no money in the wallet, not an
    // exotic interleaving.
    const N = 5;
    const probe = await raceWithRequiredOverlap(
      ctx.prisma,
      Array.from({ length: N }, () => async () =>
        request(ctx.server).post(`/api/payments/${paymentA}/authorize`).set('Cookie', customerA).send({}),
      ),
    );
    // Every attempt is refused — that part was never in doubt and is not
    // what this test is about.
    for (const r of probe.responses) expect(r.status).toBe(409);

    // THE PROPERTY. Correct is 2: only order A's own reservation came back.
    expect(await reservedFor()).toBe(2);

    // Order B is untouched — stated separately, because "reserved is 2"
    // alone would also hold if the code had released B's and kept A's.
    const orderBRow = await ctx.prisma.order.findUniqueOrThrow({ where: { id: orderB.id } });
    expect(orderBRow.reservationsReleasedAt).toBeNull();
    expect(orderBRow.status).toBe('PENDING');

    // Order A released exactly once, counted on the two records the method
    // writes per release rather than on the flag it sets last.
    const releaseAudits = await ctx.prisma.auditLog.count({
      where: { action: 'ORDER_RESERVATION_RELEASED', newValue: { path: ['orderId'], equals: orderA.id } },
    });
    expect(releaseAudits).toBe(1);
    const holdReleasedEvents = await ctx.prisma.paymentEvent.count({ where: { paymentId: paymentA, type: 'HOLD_RELEASED' } });
    expect(holdReleasedEvents).toBe(1);

    // A PER-ATTEMPT fact must not be collapsed by a PER-ORDER claim.
    // WALLET_VALIDATION_FAILED (payments.service.ts:487, the only writer in
    // the repo) records that THIS attempt failed wallet validation, which is
    // true of every attempt; the hold and inventory releases above are facts
    // about the ORDER and must happen once. Moving the claim above that audit
    // line would dedupe it too, and the audit log would then report one
    // refusal where several happened - a correctness fix quietly thinning an
    // audit trail, with every other assertion in this file still green.
    //
    // Asserted as an INEQUALITY against releaseAudits, deliberately, and not
    // as a count or as equality with the number of 409s: equality holds only
    // while one 409 means exactly one failAuthorization call, so a future
    // retry or cache layer answering 409 without entering the service would
    // redden this test while the invariant it guards still held. An assertion
    // that fails on correct code gets deleted, and takes the real coverage
    // with it.
    const refusalAudits = await ctx.prisma.auditLog.count({
      where: { action: 'WALLET_VALIDATION_FAILED', newValue: { path: ['paymentId'], equals: paymentA } },
    });
    expect(refusalAudits).toBeGreaterThan(releaseAudits);
  });
});
