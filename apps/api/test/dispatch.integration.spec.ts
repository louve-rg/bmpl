/**
 * Dispatch & Delivery Execution (Phase 4 · M15) — integration vs real Postgres +
 * MinIO. Covers eligible/ineligible assignment, the strict state machine, driver
 * accept/decline, pickup & delivery PIN verification (success/failure/rate-limit/
 * idempotency), exactly-once inventory finalization, assignment isolation,
 * customer/vendor visibility, admin permissions, timeline/audit/notifications,
 * multi-vendor independence, and the NO-money invariant.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { bootApp, cookiesOf, findPinLeak, raceOverSeparateConnections, raceTrialWithOverlapRetry, resetDb, seedRoles, seedSuperAdmin, seedLimitedAdmin, putToPresigned, type TestContext } from './helpers';
import { DELIVERY_PIN_MAX_ATTEMPTS } from '@bmpl/shared';

let ctx: TestContext;
let adminCookies: string[];
let adminUserId: string;
let categoryId: string;
let seq = 0;
const uniq = () => `${(seq += 1).toString(36)}${Date.now().toString(36)}`;

const FUTURE = new Date(Date.now() + 365 * 24 * 3600 * 1000);
const PAST = new Date(Date.now() - 24 * 3600 * 1000);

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
  vendorUserId: string;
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
  return { vendorProfileId: vp.id, vendorUserId: userId, vendorCookies: cookies, productId: product.id, inventoryId: inv.id };
}

interface DeliveryOrder {
  deliveryId: string;
  customerId: string;
  customerCookies: string[];
}
async function makeDeliveryOrder(vendor: Vendor, opts: { qty?: number; district?: string; currency?: 'BZD' | 'USD' } = {}): Promise<DeliveryOrder> {
  const qty = opts.qty ?? 2;
  const district = opts.district ?? 'BELIZE';
  const currency = opts.currency ?? 'BZD';
  const s = uniq();
  const { userId: customerId, cookies: customerCookies } = await registerCustomer(`cust_${s}@example.bz`);
  // Simulate the checkout reservation (M10 reserves at order creation).
  await ctx.prisma.inventory.update({ where: { id: vendor.inventoryId }, data: { reserved: { increment: qty } } });
  const num = `ORD-${s}`;
  const order = await ctx.prisma.order.create({
    data: {
      orderNumber: num,
      userId: customerId,
      status: 'PENDING',
      itemCount: qty,
      subtotalMinor: BigInt(1000 * qty),
      deliveryFeeMinor: 500n,
      totalMinor: BigInt(1000 * qty + 500),
      addresses: { create: { type: 'SHIPPING', fullName: 'Cust Omer', phone: '+5017770000', addressLine1: '5 Ave', city: 'Belize City', district: district as never } },
      vendorOrders: {
        create: {
          orderNumber: `${num}-1`,
          vendorProfileId: vendor.vendorProfileId,
          status: 'PENDING',
          deliveryMethod: 'DELIVERY',
          currency,
          itemCount: qty,
          subtotalMinor: BigInt(1000 * qty),
          items: { create: { productId: vendor.productId, productTitle: 'Prod', unitPriceMinor: 1000n, quantity: qty, subtotalMinor: BigInt(1000 * qty) } },
          delivery: { create: { status: 'PENDING_ASSIGNMENT', feeMinor: 500n } },
        },
      },
    },
    include: { vendorOrders: { include: { delivery: true } } },
  });
  return { deliveryId: order.vendorOrders[0]!.delivery!.id, customerId, customerCookies };
}

interface Driver {
  cookies: string[];
  userId: string;
  driverProfileId: string;
  vehicleId: string;
}
async function makeDriver(
  opts: {
    roleStatus?: 'PENDING' | 'APPROVED' | 'SUSPENDED' | 'REVOKED';
    availability?: 'OFFLINE' | 'ONLINE' | 'UNAVAILABLE' | 'SUSPENDED';
    isActive?: boolean;
    licenceExpiry?: Date;
    registrationExpiry?: Date;
    insuranceExpiry?: Date;
    vehicleApproval?: 'PENDING' | 'APPROVED' | 'REJECTED';
    districts?: string[];
    displayName?: string;
  } = {},
): Promise<Driver> {
  const s = uniq();
  const { cookies, userId } = await registerCustomer(`drv_${s}@example.bz`);
  await ctx.prisma.userRole.upsert({
    where: { userId_roleCode: { userId, roleCode: 'DELIVERY_DRIVER' } },
    create: { userId, roleCode: 'DELIVERY_DRIVER', status: opts.roleStatus ?? 'APPROVED', approvedAt: new Date() },
    update: { status: opts.roleStatus ?? 'APPROVED', approvedAt: new Date() },
  });
  const profile = await ctx.prisma.driverProfile.create({
    data: {
      userId,
      legalName: 'D River',
      displayName: opts.displayName ?? `Drv${s}`,
      phone: '+5016000000',
      homeDistrict: 'BELIZE',
      licenceNumber: `DL-${s}`,
      licenceExpiry: opts.licenceExpiry ?? FUTURE,
      vehicleOwnership: 'OWNED',
      availability: opts.availability ?? 'ONLINE',
      isActive: opts.isActive ?? true,
    },
  });
  const vehicle = await ctx.prisma.driverVehicle.create({
    data: {
      driverProfileId: profile.id,
      type: 'CAR',
      make: 'Toyota',
      model: 'Corolla',
      licencePlate: `BZ-${s}`.slice(0, 18),
      registrationExpiry: opts.registrationExpiry ?? FUTURE,
      insuranceExpiry: opts.insuranceExpiry ?? FUTURE,
      isActive: true,
      isPrimary: true,
      approvalStatus: opts.vehicleApproval ?? 'APPROVED',
    },
  });
  for (const d of opts.districts ?? ['BELIZE']) {
    await ctx.prisma.driverServiceArea.create({ data: { driverProfileId: profile.id, district: d as never, isActive: true } });
  }
  return { cookies, userId, driverProfileId: profile.id, vehicleId: vehicle.id };
}

/** Drive a fresh delivery all the way to ASSIGNED with an eligible driver. */
async function assignedDelivery(district = 'BELIZE', currency?: 'BZD' | 'USD') {
  const vendor = await makeVendor();
  const order = await makeDeliveryOrder(vendor, { district, currency });
  const driver = await makeDriver({ districts: [district] });
  const res = await post(adminCookies, `admin/deliveries/${order.deliveryId}/assign`, { driverProfileId: driver.driverProfileId, vehicleId: driver.vehicleId });
  expect(res.status).toBe(201);
  return { vendor, order, driver };
}

/** A limited admin holding exactly `permissions` and nothing else (MDF-1815 tier 3). */
async function limitedDispatchAdmin(permissions: string[]): Promise<string[]> {
  const a = await seedLimitedAdmin(ctx.prisma, `disp_t3_${uniq()}@example.bz`, permissions);
  return login(a.email, a.password);
}

beforeAll(async () => {
  ctx = await bootApp();
  await resetDb(ctx.prisma);
  await seedRoles(ctx.prisma);
  const admin = await seedSuperAdmin(ctx.prisma);
  adminCookies = await login(admin.email, admin.password);
  adminUserId = admin.id;
  const cat = await ctx.prisma.category.create({ data: { name: 'General', slug: `gen-${uniq()}` } });
  categoryId = cat.id;
});
afterAll(async () => {
  await ctx.app.close();
});

describe('admin assignment + eligibility', () => {
  it('assigns an eligible driver → ASSIGNED with history + timeline', async () => {
    const { order, driver } = await assignedDelivery();
    const detail = await get(adminCookies, `admin/deliveries/${order.deliveryId}`);
    expect(detail.body.status).toBe('ASSIGNED');
    expect(detail.body.driver.displayName).toBe(await ctx.prisma.driverProfile.findUniqueOrThrow({ where: { id: driver.driverProfileId } }).then((p) => p.displayName));
    expect(detail.body.assignmentHistory).toHaveLength(1);
    expect(detail.body.timeline.map((t: { event: string }) => t.event)).toContain('ASSIGN');
    // a fresh pickup + delivery PIN were generated
    const row = await ctx.prisma.orderDelivery.findUniqueOrThrow({ where: { id: order.deliveryId } });
    expect(row.pickupPin).toMatch(/^\d{4}$/);
    expect(row.deliveryPin).toMatch(/^\d{4}$/);
  });

  it('two concurrent admin assignments for the same delivery resolve to exactly one winner (MDF-18)', async () => {
    // assignInternal used to read the delivery's status once and then write
    // with an UNCONDITIONAL update by id - no re-assertion of that status
    // inside the write itself. Two concurrent assignment attempts could both
    // pass the stale read and both reach the write; whichever committed LAST
    // silently overwrote the first (new PINs, new driver, no error, no
    // conflict). This fails on the pre-fix code: every one of the N calls
    // below returns 201, not just one.
    const vendor = await makeVendor();
    const order = await makeDeliveryOrder(vendor);
    const N = 6;
    const drivers = await Promise.all(Array.from({ length: N }, () => makeDriver()));

    const responses = await Promise.all(
      drivers.map((d) => post(adminCookies, `admin/deliveries/${order.deliveryId}/assign`, { driverProfileId: d.driverProfileId, vehicleId: d.vehicleId })),
    );

    const wins = responses.filter((r) => r.status === 201);
    const conflicts = responses.filter((r) => r.status === 409);
    // A racer can legitimately lose this race two different ways, not one —
    // same shape as driver-jobs.service.ts's claim() race (MDF-18, PR #488).
    // assignInternal (dispatch.service.ts) reads the delivery's status once
    // (assertAction's pre-check) and only reaches the status-conditioned
    // transaction after several more awaited calls. A racer whose own read
    // lands while the delivery is still PENDING_ASSIGNMENT loses INSIDE that
    // transaction (409, the CAS's `updateMany` matched zero rows). A racer
    // whose read happens to land after some other racer's whole pipeline has
    // already committed never reaches the transaction at all — its own read
    // already shows the delivery ASSIGNED, so the pre-check (assertAction)
    // rejects it first, as 400 "Cannot assign a delivery that is \"Driver
    // assigned\"." Both are the same business event — "someone else got it
    // first" — caught at a different point in the request lifecycle
    // depending on scheduling, not on business logic. Confirmed in CI, not
    // theoretical: run 41785692513 / job 119590524661, 2026-10-22T01:51:43Z,
    // this exact test, "expected [...] to have a length of 5 but got 4" —
    // one racer's 400 fell into neither bucket. Deliberately narrow: ANY
    // other status or message (500, a different 400 reason, 404, ...) still
    // falls into `unexpected` below and fails the test loudly.
    const lateRejections = responses.filter(
      (r) => r.status === 400 && typeof r.body?.message === 'string' && r.body.message.startsWith('Cannot assign a delivery that is "Driver assigned"'),
    );
    const losses = [...conflicts, ...lateRejections];
    // Richer failure message only — what counts as a legitimate loss is the
    // only thing that changed above; a bare length mismatch gives no way to
    // tell a 500 from an unrelated 400 from a 404 on whichever response
    // wasn't a clean win or a clean loss — the individual statuses are never
    // otherwise printed, so each occurrence destroyed its own evidence.
    const unexpected = responses.filter((r) => r.status !== 201 && !losses.includes(r));
    const detail =
      `status distribution: ${JSON.stringify(responses.map((r) => r.status))}` +
      (unexpected.length > 0 ? `; unexpected response(s): ${JSON.stringify(unexpected.map((r) => ({ status: r.status, body: r.body })))}` : '');
    expect(wins, detail).toHaveLength(1);
    expect(losses, detail).toHaveLength(N - 1);

    // The winner recorded in the database is the SAME one the HTTP response
    // named - not a different driver that happened to commit last underneath it.
    const row = await ctx.prisma.orderDelivery.findUniqueOrThrow({ where: { id: order.deliveryId } });
    expect(drivers.map((d) => d.driverProfileId)).toContain(row.assignedDriverProfileId);
    const winningProfile = await ctx.prisma.driverProfile.findUniqueOrThrow({ where: { id: row.assignedDriverProfileId! } });
    expect(wins[0]!.body.driver.displayName).toBe(winningProfile.displayName);

    // Exactly one ACTIVE assignment row exists - a losing call must never have
    // reached deliveryAssignment.create either.
    const active = await ctx.prisma.deliveryAssignment.findMany({ where: { orderDeliveryId: order.deliveryId, status: 'ACTIVE' } });
    expect(active).toHaveLength(1);
    expect(active[0]!.driverProfileId).toBe(row.assignedDriverProfileId);
  });

  it('two concurrent admin reassignments of an already-ASSIGNED delivery resolve to exactly one winner (MDF-18)', async () => {
    // The case the second WHERE column exists for, specifically. REASSIGN's
    // own legal `from` list includes 'ASSIGNED' and its `to` is also
    // 'ASSIGNED' (DELIVERY_ACTIONS.REASSIGN) - so a status-only conditional
    // update cannot tell two concurrent reassigns apart: before AND after a
    // winner commits, status is still 'ASSIGNED' either way, and the
    // guard's WHERE would keep matching for every loser too. Only
    // re-asserting assignedDriverProfileId - the specific driver this call
    // actually read as currently holding the delivery - closes it. This is
    // a DIFFERENT race than the ASSIGN-from-PENDING_ASSIGNMENT test above;
    // that one is caught by status alone (null -> non-null), this one is not.
    const { order, driver: original } = await assignedDelivery();
    const N = 4;
    const candidates = await Promise.all(Array.from({ length: N }, () => makeDriver()));

    const responses = await Promise.all(
      candidates.map((d) =>
        post(adminCookies, `admin/deliveries/${order.deliveryId}/reassign`, {
          driverProfileId: d.driverProfileId,
          vehicleId: d.vehicleId,
          reason: 'original driver unreachable',
        }),
      ),
    );

    const wins = responses.filter((r) => r.status === 201);
    const conflicts = responses.filter((r) => r.status === 409);
    // Same two-loss-mode shape as the ASSIGN race above and as claim()'s
    // (MDF-18, PR #488) — ported here for the same reason: a bare 409 filter
    // has no bucket for a racer whose read landed late enough that the
    // pre-check (assertAction) rejected it before the transaction, and any
    // such response today falls out of both `wins` and `losses` as a
    // confusing length mismatch instead of a loud, printed failure. REASSIGN's
    // legal `from` is 'ASSIGNED' and stays 'ASSIGNED' throughout this race, so
    // assertAction does not reject on status here the way it does for ASSIGN
    // from PENDING_ASSIGNMENT — but the CAS and the pre-check are the same
    // mechanism, and `unexpected` below is what actually matters: it turns
    // any status this race was not written to anticipate, for either test,
    // into a loud, detailed failure instead of a silent gap in the oracle.
    const lateRejections = responses.filter(
      (r) => r.status === 400 && typeof r.body?.message === 'string' && r.body.message.startsWith('Cannot reassign a delivery that is "Driver assigned"'),
    );
    const losses = [...conflicts, ...lateRejections];
    const unexpected = responses.filter((r) => r.status !== 201 && !losses.includes(r));
    const detail =
      `status distribution: ${JSON.stringify(responses.map((r) => r.status))}` +
      (unexpected.length > 0 ? `; unexpected response(s): ${JSON.stringify(unexpected.map((r) => ({ status: r.status, body: r.body })))}` : '');
    expect(wins, detail).toHaveLength(1);
    expect(losses, detail).toHaveLength(N - 1);

    const row = await ctx.prisma.orderDelivery.findUniqueOrThrow({ where: { id: order.deliveryId } });
    expect(row.assignedDriverProfileId).not.toBe(original.driverProfileId);
    expect(candidates.map((d) => d.driverProfileId)).toContain(row.assignedDriverProfileId);
    const winningProfile = await ctx.prisma.driverProfile.findUniqueOrThrow({ where: { id: row.assignedDriverProfileId! } });
    expect(wins[0]!.body.driver.displayName).toBe(winningProfile.displayName);

    // Exactly one ACTIVE assignment row for the winner; the original's row
    // and every losing attempt's non-event ended up REASSIGNED/untouched,
    // never duplicated into a second live row.
    const active = await ctx.prisma.deliveryAssignment.findMany({ where: { orderDeliveryId: order.deliveryId, status: 'ACTIVE' } });
    expect(active).toHaveLength(1);
    expect(active[0]!.driverProfileId).toBe(row.assignedDriverProfileId);
  });

  it('lists eligible drivers for the delivery district', async () => {
    const vendor = await makeVendor();
    const order = await makeDeliveryOrder(vendor);
    const driver = await makeDriver({ displayName: 'Eligible One' });
    const res = await get(adminCookies, `admin/deliveries/${order.deliveryId}/eligible-drivers`);
    expect(res.status).toBe(200);
    expect(res.body.some((d: { driverProfileId: string }) => d.driverProfileId === driver.driverProfileId)).toBe(true);
  });

  it('reports how many live jobs each eligible driver is already carrying', async () => {
    // Without this number an operator assigning by hand has no way to spread
    // work, and every job lands on whoever sorts first.
    const vendor = await makeVendor();
    const busy = await makeDriver({ displayName: 'Already Busy' });

    const first = await makeDeliveryOrder(vendor);
    const assigned = await post(adminCookies, `admin/deliveries/${first.deliveryId}/assign`, {
      driverProfileId: busy.driverProfileId,
      vehicleId: busy.vehicleId,
    });
    expect(assigned.status).toBe(201);

    const next = await makeDeliveryOrder(vendor);
    const res = await get(adminCookies, `admin/deliveries/${next.deliveryId}/eligible-drivers`);
    expect(res.status).toBe(200);

    const row = res.body.find((d: { driverProfileId: string }) => d.driverProfileId === busy.driverProfileId);
    expect(row).toBeDefined();
    expect(row.activeJobs).toBe(1);

    // A driver holding nothing reports zero rather than omitting the field.
    const idle = await makeDriver({ displayName: 'Idle One' });
    const after = await get(adminCookies, `admin/deliveries/${next.deliveryId}/eligible-drivers`);
    const idleRow = after.body.find((d: { driverProfileId: string }) => d.driverProfileId === idle.driverProfileId);
    expect(idleRow.activeJobs).toBe(0);
  });

  it('a delivered job stops counting against the driver', async () => {
    // Workload has to mean "carrying right now". Counting finished work would
    // push the busiest-ever driver to the bottom of the list forever.
    const vendor = await makeVendor();
    const driver = await makeDriver({ displayName: 'Finisher' });
    const done = await makeDeliveryOrder(vendor);
    await post(adminCookies, `admin/deliveries/${done.deliveryId}/assign`, {
      driverProfileId: driver.driverProfileId,
      vehicleId: driver.vehicleId,
    });
    await ctx.prisma.orderDelivery.update({ where: { id: done.deliveryId }, data: { status: 'DELIVERED' } });

    const next = await makeDeliveryOrder(vendor);
    const res = await get(adminCookies, `admin/deliveries/${next.deliveryId}/eligible-drivers`);
    const row = res.body.find((d: { driverProfileId: string }) => d.driverProfileId === driver.driverProfileId);
    expect(row.activeJobs).toBe(0);
  });

  it('the assignment mode is a platform setting an operator can flip both ways', async () => {
    // MANUAL is only useful if it can be turned back off. `?? undefined` in the
    // settings update is easy to get wrong in a way that makes `false` unwritable.
    const off = await request(ctx.server).patch('/api/admin/ops/settings').set('Cookie', adminCookies).send({ dispatchAutomatic: false });
    expect(off.status).toBe(200);
    expect(off.body.dispatchAutomatic).toBe(false);

    const read = await get(adminCookies, 'admin/ops/settings');
    expect(read.body.dispatchAutomatic).toBe(false);

    const on = await request(ctx.server).patch('/api/admin/ops/settings').set('Cookie', adminCookies).send({ dispatchAutomatic: true });
    expect(on.body.dispatchAutomatic).toBe(true);
  });

  it('changing the assignment mode leaves the rest of the settings alone', async () => {
    // The settings endpoint is a partial update shared with the announcement
    // banner; flipping dispatch must not reset a live maintenance notice.
    await request(ctx.server)
      .patch('/api/admin/ops/settings')
      .set('Cookie', adminCookies)
      .send({ announcementActive: true, announcementMessage: 'Scheduled maintenance Sunday.' });

    const after = await request(ctx.server).patch('/api/admin/ops/settings').set('Cookie', adminCookies).send({ dispatchAutomatic: false });
    expect(after.body.announcementActive).toBe(true);
    expect(after.body.announcementMessage).toBe('Scheduled maintenance Sunday.');

    await request(ctx.server).patch('/api/admin/ops/settings').set('Cookie', adminCookies).send({ dispatchAutomatic: true, announcementActive: false });
  });

  it('rejects an OFFLINE driver', async () => {
    const vendor = await makeVendor();
    const order = await makeDeliveryOrder(vendor);
    const driver = await makeDriver({ availability: 'OFFLINE' });
    const res = await post(adminCookies, `admin/deliveries/${order.deliveryId}/assign`, { driverProfileId: driver.driverProfileId, vehicleId: driver.vehicleId });
    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/not online/i);
  });

  it('rejects a district mismatch', async () => {
    const vendor = await makeVendor();
    const order = await makeDeliveryOrder(vendor, { district: 'BELIZE' });
    const driver = await makeDriver({ districts: ['CAYO'] });
    const res = await post(adminCookies, `admin/deliveries/${order.deliveryId}/assign`, { driverProfileId: driver.driverProfileId, vehicleId: driver.vehicleId });
    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/does not serve/i);
  });

  it('rejects an unapproved driver role', async () => {
    const vendor = await makeVendor();
    const order = await makeDeliveryOrder(vendor);
    const driver = await makeDriver({ roleStatus: 'PENDING' });
    const res = await post(adminCookies, `admin/deliveries/${order.deliveryId}/assign`, { driverProfileId: driver.driverProfileId, vehicleId: driver.vehicleId });
    expect(res.status).toBe(400);
  });

  it('rejects an expired licence and a non-approved vehicle', async () => {
    const vendor = await makeVendor();
    const order1 = await makeDeliveryOrder(vendor);
    const expired = await makeDriver({ licenceExpiry: PAST });
    expect((await post(adminCookies, `admin/deliveries/${order1.deliveryId}/assign`, { driverProfileId: expired.driverProfileId, vehicleId: expired.vehicleId })).status).toBe(400);
    const order2 = await makeDeliveryOrder(vendor);
    const pendingVeh = await makeDriver({ vehicleApproval: 'PENDING' });
    expect((await post(adminCookies, `admin/deliveries/${order2.deliveryId}/assign`, { driverProfileId: pendingVeh.driverProfileId, vehicleId: pendingVeh.vehicleId })).status).toBe(400);
    const order3 = await makeDeliveryOrder(vendor);
    const expiredReg = await makeDriver({ registrationExpiry: PAST });
    expect((await post(adminCookies, `admin/deliveries/${order3.deliveryId}/assign`, { driverProfileId: expiredReg.driverProfileId, vehicleId: expiredReg.vehicleId })).status).toBe(400);
  });

  it('reassigns to a new driver (requires a reason) and preserves history', async () => {
    const { order, driver: first } = await assignedDelivery();
    const second = await makeDriver({ displayName: 'Second Driver' });
    // reason required
    expect((await post(adminCookies, `admin/deliveries/${order.deliveryId}/reassign`, { driverProfileId: second.driverProfileId, vehicleId: second.vehicleId })).status).toBe(400);
    const res = await post(adminCookies, `admin/deliveries/${order.deliveryId}/reassign`, { driverProfileId: second.driverProfileId, vehicleId: second.vehicleId, reason: 'first was unreachable' });
    expect(res.status).toBe(201);
    const history = await get(adminCookies, `admin/deliveries/${order.deliveryId}/history`);
    expect(history.body).toHaveLength(2);
    expect(history.body.find((h: { status: string }) => h.status === 'REASSIGNED')).toBeTruthy();
    const detail = await get(adminCookies, `admin/deliveries/${order.deliveryId}`);
    expect(detail.body.status).toBe('ASSIGNED');
    expect(detail.body.driver.displayName).toBe('Second Driver');
    void first;
  });

  it('cancels a pre-pickup assignment; cannot cancel after pickup', async () => {
    const { order } = await assignedDelivery();
    const res = await post(adminCookies, `admin/deliveries/${order.deliveryId}/cancel`, { reason: 'customer cancelled' });
    expect(res.status).toBe(201);
    expect(res.body.status).toBe('CANCELLED');
    // a delivered delivery cannot be cancelled
    const flow = await deliverFully();
    expect((await post(adminCookies, `admin/deliveries/${flow.order.deliveryId}/cancel`, { reason: 'too late' })).status).toBe(400);
  });

  it('a missing delivery returns 404 (admin + customer)', async () => {
    expect((await get(adminCookies, 'admin/deliveries/nonexistentid')).status).toBe(404);
    const cust = await registerCustomer(`nf_${uniq()}@example.bz`);
    expect((await get(cust.cookies, 'deliveries/nonexistentid')).status).toBe(404);
  });

  it('auto-assign preview never assigns', async () => {
    const { order } = await assignedDelivery();
    const before = await get(adminCookies, `admin/deliveries/${order.deliveryId}`);
    const historyBefore = await get(adminCookies, `admin/deliveries/${order.deliveryId}/history`);

    const res = await get(adminCookies, `admin/deliveries/${order.deliveryId}/auto-assign-preview`);
    expect(res.status).toBe(200);
    // `implemented` reported whether an auto-assignment engine EXISTED. It was
    // false while the endpoint was a stub; M26.3 built the engine, so asserting
    // false here would now assert that automatic dispatch is missing.
    expect(res.body.implemented).toBe(true);
    expect(typeof res.body.candidateCount).toBe('number');

    // The invariant this test is NAMED for — previously never actually checked,
    // since the stub flag was its only assertion. Preview is a read: it may
    // report who would be offered the job, and change nothing while doing so.
    const after = await get(adminCookies, `admin/deliveries/${order.deliveryId}`);
    expect(after.body.status).toBe(before.body.status);
    expect(after.body.driver?.displayName).toBe(before.body.driver?.displayName);
    expect(after.body.timestamps.assignedAt).toBe(before.body.timestamps.assignedAt);

    // No new assignment row, and no extra timeline event.
    const historyAfter = await get(adminCookies, `admin/deliveries/${order.deliveryId}/history`);
    expect(historyAfter.body).toHaveLength(historyBefore.body.length);
    const timeline = await get(adminCookies, `admin/deliveries/${order.deliveryId}/timeline`);
    expect(timeline.body.some((t: { event: string }) => t.event === 'ASSIGN')).toBe(true);
    expect(timeline.body.filter((t: { event: string }) => t.event === 'ASSIGN')).toHaveLength(1);
  });
});

describe('driver job workflow + verification', () => {
  it('driver sees only their own jobs; another driver is 404', async () => {
    const { order, driver } = await assignedDelivery();
    const other = await makeDriver();
    expect((await get(driver.cookies, `driver/jobs/${order.deliveryId}`)).status).toBe(200);
    expect((await get(other.cookies, `driver/jobs/${order.deliveryId}`)).status).toBe(404);
    expect((await post(other.cookies, `driver/jobs/${order.deliveryId}/accept`)).status).toBe(404);
  });

  it('accept → pickup(PIN) → in-transit → arriving → deliver(PIN)', async () => {
    const { vendor, order, driver } = await assignedDelivery();
    expect((await post(driver.cookies, `driver/jobs/${order.deliveryId}/accept`)).body.status).toBe('DRIVER_ACCEPTED');
    // wrong pickup PIN fails
    expect((await post(driver.cookies, `driver/jobs/${order.deliveryId}/confirm-pickup`, { pin: '0000' })).status).toBe(400);
    // vendor reveals the pickup PIN
    const pinRes = await get(vendor.vendorCookies, `vendor/deliveries/${order.deliveryId}/pickup-pin`);
    expect(pinRes.status).toBe(200);
    const okPickup = await post(driver.cookies, `driver/jobs/${order.deliveryId}/confirm-pickup`, { pin: pinRes.body.pickupPin });
    expect(okPickup.body.status).toBe('PICKUP_CONFIRMED');
    // cannot skip states
    expect((await post(driver.cookies, `driver/jobs/${order.deliveryId}/arriving`)).status).toBe(400);
    expect((await post(driver.cookies, `driver/jobs/${order.deliveryId}/in-transit`)).body.status).toBe('IN_TRANSIT');
    expect((await post(driver.cookies, `driver/jobs/${order.deliveryId}/arriving`)).body.status).toBe('ARRIVING');
    // delivery PIN from the customer
    const dpin = await get(order.customerCookies, `deliveries/${order.deliveryId}/pin`);
    expect((await post(driver.cookies, `driver/jobs/${order.deliveryId}/confirm-delivery`, { pin: '9999', recipientName: 'X' })).status).toBe(400);
    const done = await post(driver.cookies, `driver/jobs/${order.deliveryId}/confirm-delivery`, { pin: dpin.body.deliveryPin, recipientName: 'Jane Recipient' });
    expect(done.body.status).toBe('DELIVERED');
    expect(done.body.recipientName).toBe('Jane Recipient');
    // driver completed-deliveries incremented
    const p = await ctx.prisma.driverProfile.findUniqueOrThrow({ where: { id: driver.driverProfileId } });
    expect(p.completedDeliveries).toBe(1);
  });

  it('admin cancel racing the assigned driver confirming pickup resolves to exactly one winner, never a mixed state (MDF-18)', async () => {
    // CANCEL's own legal `from` list includes DRIVER_ACCEPTED - the same
    // status CONFIRM_PICKUP's only legal `from` is - so an admin and the
    // assigned driver can both legally act on this exact row at the same
    // instant. Before the fix, both unconditional writes could each commit:
    // this test fires 5 of each concurrently and fails on the pre-fix code
    // (more than one 201, or a mixed DB state - CANCELLED with inventory
    // finalized, or PICKUP_CONFIRMED with cancelledAt set).
    const { vendor, order, driver } = await assignedDelivery();
    expect((await post(driver.cookies, `driver/jobs/${order.deliveryId}/accept`)).body.status).toBe('DRIVER_ACCEPTED');
    const pinRes = await get(vendor.vendorCookies, `vendor/deliveries/${order.deliveryId}/pickup-pin`);
    const pin = pinRes.body.pickupPin;

    const N = 5;
    const responses = await Promise.all([
      ...Array.from({ length: N }, () => post(adminCookies, `admin/deliveries/${order.deliveryId}/cancel`, { reason: 'race test' })),
      ...Array.from({ length: N }, () => post(driver.cookies, `driver/jobs/${order.deliveryId}/confirm-pickup`, { pin })),
    ]);

    // The invariant that matters is ONE winner and a coherent final row
    // (checked below) - not a fixed tally of one particular refusal code.
    // Both confirmPickup and cancel() read status, then assert, THEN open
    // the conditional-write transaction (see their own comments). Losing
    // can be observed at either point, and which one is pure scheduling
    // luck, confirmed empirically across repeated real-DB runs:
    //  - lost at the conditional write (the race this test targets): 409.
    //  - this call's own pre-transaction read already saw the terminal
    //    status the winner had already committed: assertAction's 400
    //    ("Cannot cancel/confirm pickup a delivery that is \"...\"").
    // A fixed count of 409s over-specifies the shape of losing and breaks
    // on harmless timing variance (observed on CI: 4 of 9 losses were 400,
    // not 409 - same invariant, different checkpoint). Anything outside
    // this set (2xx beyond the one winner, 5xx, any other 4xx) is real.
    const wins = responses.filter((r) => r.status === 201);
    expect(wins).toHaveLength(1);
    const losses = responses.filter((r) => r !== wins[0]);
    expect(losses).toHaveLength(2 * N - 1);
    for (const r of losses) {
      if (r.status === 409) continue;
      expect(r.status).toBe(400);
      expect(r.body.message).toMatch(/^Cannot (cancel|confirm pickup) a delivery that is ".+"\.$/);
    }

    const row = await ctx.prisma.orderDelivery.findUniqueOrThrow({ where: { id: order.deliveryId } });
    if (row.status === 'CANCELLED') {
      // The cancel won - nothing from the losing confirm-pickup attempts
      // leaked through: no inventory finalized, no pickup timestamp set.
      expect(row.inventoryFinalizedAt).toBeNull();
      expect(row.pickupConfirmedAt).toBeNull();
    } else {
      // A confirm-pickup won - nothing from the losing cancel attempts
      // leaked through: never cancelled, inventory genuinely finalized.
      expect(row.status).toBe('PICKUP_CONFIRMED');
      expect(row.cancelledAt).toBeNull();
      expect(row.inventoryFinalizedAt).not.toBeNull();
    }
  });

  it('invalid transition returns a clear error (in-transit before pickup)', async () => {
    const { order, driver } = await assignedDelivery();
    await post(driver.cookies, `driver/jobs/${order.deliveryId}/accept`);
    const res = await post(driver.cookies, `driver/jobs/${order.deliveryId}/in-transit`);
    expect(res.status).toBe(400);
  });

  it('driver decline requires a reason and returns the job to the pool', async () => {
    const { order, driver } = await assignedDelivery();
    expect((await post(driver.cookies, `driver/jobs/${order.deliveryId}/decline`)).status).toBe(400); // no reason
    const res = await post(driver.cookies, `driver/jobs/${order.deliveryId}/decline`, { reason: 'too far' });
    expect(res.status).toBe(201);
    const detail = await get(adminCookies, `admin/deliveries/${order.deliveryId}`);
    expect(detail.body.status).toBe('DRIVER_DECLINED');
    expect(detail.body.driver).toBeNull();
  });

  it('pickup PIN locks after too many attempts (rate-limit)', async () => {
    const { order, driver } = await assignedDelivery();
    await post(driver.cookies, `driver/jobs/${order.deliveryId}/accept`);
    for (let i = 0; i < 5; i += 1) {
      await post(driver.cookies, `driver/jobs/${order.deliveryId}/confirm-pickup`, { pin: '0001' });
    }
    const locked = await post(driver.cookies, `driver/jobs/${order.deliveryId}/confirm-pickup`, { pin: '0001' });
    expect(locked.status).toBe(400);
    expect(locked.body.message).toMatch(/locked|too many/i);
    const row = await ctx.prisma.orderDelivery.findUniqueOrThrow({ where: { id: order.deliveryId } });
    expect(row.pickupVerificationStatus).toBe('FAILED');
  });
});

/**
 * Notification event codes (BMPL-219): DeliveryCoreService.notify() and every
 * one of its callers passed title/body but never an event, so the entire
 * delivery lifecycle emitted notifications with no event code at all — a
 * gap, not a wrong reuse, but the same family of defect as BMPL-149/BMPL-214.
 * The protected state is the stored `event` column, asserted directly.
 */
describe('notification event codes cover the whole delivery lifecycle, not just DELIVER (BMPL-219)', () => {
  // LATEST-ROW ASSUMPTION (BMPL-243): filtered by userId only, no event or
  // action scope -- "latest for this user" stands in for "the row this
  // specific step created". The first test below calls this SIX times in a
  // row for the same order.customerId, once per lifecycle step. It is safe
  // today only because every expected code in that chain (DELIVERY_DRIVER_
  // ASSIGNED/ACCEPTED, PICKUP_CONFIRMED, IN_TRANSIT, ARRIVING, DELIVERED)
  // differs from every other -- a missing notification at any step surfaces
  // as a WRONG value, not a silent pass. WHAT WOULD BREAK IT: two adjacent
  // steps in this chain (or a new step inserted between them) ever emitting
  // the SAME event code to the same customer -- at that point a missing
  // notification for the later step would be masked by the earlier step's
  // leftover row. Not hypothetical: realestate.integration.spec.ts's
  // APPROVE/SUSPEND case (BMPL-242) is exactly this happening for real, on
  // the sibling helper in that file -- two adjacent actions sharing one
  // event code for the same user.
  async function latestEvent(userId: string) {
    const row = await ctx.prisma.notificationRecipient.findFirstOrThrow({
      where: { userId },
      include: { notification: true },
      orderBy: { id: 'desc' },
    });
    return row.notification.event;
  }

  it('assign, accept, pickup, in-transit, arriving and deliver each carry their own event', async () => {
    const { vendor, order, driver } = await assignedDelivery();
    expect(await latestEvent(order.customerId)).toBe('DELIVERY_DRIVER_ASSIGNED');

    expect((await post(driver.cookies, `driver/jobs/${order.deliveryId}/accept`)).status).toBe(201);
    expect(await latestEvent(order.customerId)).toBe('DELIVERY_DRIVER_ACCEPTED');

    const pinRes = await get(vendor.vendorCookies, `vendor/deliveries/${order.deliveryId}/pickup-pin`);
    expect((await post(driver.cookies, `driver/jobs/${order.deliveryId}/confirm-pickup`, { pin: pinRes.body.pickupPin })).status).toBe(201);
    expect(await latestEvent(order.customerId)).toBe('DELIVERY_PICKUP_CONFIRMED');

    expect((await post(driver.cookies, `driver/jobs/${order.deliveryId}/in-transit`)).status).toBe(201);
    expect(await latestEvent(order.customerId)).toBe('DELIVERY_IN_TRANSIT');

    expect((await post(driver.cookies, `driver/jobs/${order.deliveryId}/arriving`)).status).toBe(201);
    expect(await latestEvent(order.customerId)).toBe('DELIVERY_ARRIVING');

    const dpin = await get(order.customerCookies, `deliveries/${order.deliveryId}/pin`);
    expect((await post(driver.cookies, `driver/jobs/${order.deliveryId}/confirm-delivery`, { pin: dpin.body.deliveryPin, recipientName: 'Jane Recipient' })).status).toBe(201);
    expect(await latestEvent(order.customerId)).toBe('DELIVERY_DELIVERED');
  });

  it('a decline tells the vendor with its own event, a reassignment tells the customer with its own, and so does a cancellation', async () => {
    // Decline notifies the assigner + vendor, not the customer — DeliveryCoreService.notify's
    // recipient list for DECLINE is [assignedByUserId, vendorProfile.userId].
    const { vendor: declineVendor, order: declineOrder, driver: declineDriver } = await assignedDelivery();
    expect((await post(declineDriver.cookies, `driver/jobs/${declineOrder.deliveryId}/decline`, { reason: 'too far' })).status).toBe(201);
    expect(await latestEvent(declineVendor.vendorUserId)).toBe('DRIVER_ASSIGNMENT_CANCELLED');

    const { order: reassignOrder } = await assignedDelivery();
    const secondDriver = await makeDriver({ displayName: `Second ${uniq()}` });
    expect((await post(adminCookies, `admin/deliveries/${reassignOrder.deliveryId}/reassign`, { driverProfileId: secondDriver.driverProfileId, vehicleId: secondDriver.vehicleId, reason: 'first was unreachable' })).status).toBe(201);
    expect(await latestEvent(reassignOrder.customerId)).toBe('DRIVER_REASSIGNED');

    const { order: cancelOrder } = await assignedDelivery();
    expect((await post(adminCookies, `admin/deliveries/${cancelOrder.deliveryId}/cancel`, { reason: 'customer cancelled' })).status).toBe(201);
    expect(await latestEvent(cancelOrder.customerId)).toBe('DELIVERY_CANCELLED');
  });

  it('attaching proof of delivery ahead of confirm-delivery carries its own event', async () => {
    const { vendor, order, driver } = await assignedDelivery();
    await post(driver.cookies, `driver/jobs/${order.deliveryId}/accept`);
    const ppin = (await get(vendor.vendorCookies, `vendor/deliveries/${order.deliveryId}/pickup-pin`)).body.pickupPin;
    await post(driver.cookies, `driver/jobs/${order.deliveryId}/confirm-pickup`, { pin: ppin });
    const presign = await post(driver.cookies, `driver/jobs/${order.deliveryId}/pod/presign`, { fileName: 'pod.jpg', contentType: 'image/jpeg', sizeBytes: 4 });
    expect(presign.status).toBe(201);
    await putToPresigned(presign.body.uploadUrl, Buffer.from([0xff, 0xd8, 0xff, 0xd9]), 'image/jpeg');
    expect((await post(driver.cookies, `driver/jobs/${order.deliveryId}/pod/confirm`, { photoKeys: [presign.body.key] })).status).toBe(201);
    expect(await latestEvent(order.customerId)).toBe('DELIVERY_PROOF_AVAILABLE');
  });
});

describe('inventory finalization (exactly once)', () => {
  it('pickup deducts reserved+quantity once; repeated pickup is idempotent', async () => {
    const { vendor, order, driver } = await assignedDelivery();
    const before = await ctx.prisma.inventory.findUniqueOrThrow({ where: { id: vendor.inventoryId } });
    expect(before.reserved).toBe(2); // reserved at order creation
    await post(driver.cookies, `driver/jobs/${order.deliveryId}/accept`);
    const pin = (await get(vendor.vendorCookies, `vendor/deliveries/${order.deliveryId}/pickup-pin`)).body.pickupPin;
    await post(driver.cookies, `driver/jobs/${order.deliveryId}/confirm-pickup`, { pin });
    const after = await ctx.prisma.inventory.findUniqueOrThrow({ where: { id: vendor.inventoryId } });
    expect(after.quantity).toBe(before.quantity - 2); // real deduction
    expect(after.reserved).toBe(before.reserved - 2); // reservation cleared
    const fulfilled = await ctx.prisma.inventoryChange.findMany({ where: { inventoryId: vendor.inventoryId, reason: 'FULFILLED' } });
    expect(fulfilled).toHaveLength(1);
    // idempotent re-confirm — no second deduction
    const again = await post(driver.cookies, `driver/jobs/${order.deliveryId}/confirm-pickup`, { pin });
    expect(again.body.status).toBe('PICKUP_CONFIRMED');
    const after2 = await ctx.prisma.inventory.findUniqueOrThrow({ where: { id: vendor.inventoryId } });
    expect(after2.quantity).toBe(after.quantity);
    expect(await ctx.prisma.inventoryChange.count({ where: { inventoryId: vendor.inventoryId, reason: 'FULFILLED' } })).toBe(1);
  });
});

describe('visibility, proof, permissions', () => {
  it('customer sees their delivery; a different customer is 404; driver docs are not exposed', async () => {
    const { order } = await assignedDelivery();
    const view = await get(order.customerCookies, `deliveries/${order.deliveryId}`);
    expect(view.status).toBe(200);
    expect(view.body.driver.displayName).toBeTruthy();
    // BMPL-373: named at the select (DELIVERY_INCLUDE), not just absent from
    // the response — the same convention as shipping's courierSummary
    // (shipping-driver.integration.spec.ts:1246's not.toHaveProperty('phone')).
    // Every field the owner named explicitly, not just the two this test
    // already checked.
    expect(view.body.driver).not.toHaveProperty('legalName');
    expect(view.body.driver).not.toHaveProperty('phone');
    expect(view.body.driver).not.toHaveProperty('homeAddress');
    expect(view.body.driver).not.toHaveProperty('emergencyContactName');
    expect(view.body.driver).not.toHaveProperty('emergencyContactPhone');
    expect(view.body.driver).not.toHaveProperty('licenceNumber');
    // BMPL-377: same reasoning, the vehicle's own documents. The owner's
    // requirement-7 instruction names "insurance documents" and "licence
    // documents" explicitly.
    expect(view.body.vehicle.licencePlate).toBeTruthy();
    expect(view.body.vehicle).not.toHaveProperty('registrationNumber');
    expect(view.body.vehicle).not.toHaveProperty('insuranceProvider');
    expect(view.body.vehicle).not.toHaveProperty('insurancePolicyNumber');
    expect(view.body.vehicle).not.toHaveProperty('photoKeys');
    const other = await registerCustomer(`other_${uniq()}@example.bz`);
    expect((await get(other.cookies, `deliveries/${order.deliveryId}`)).status).toBe(404);
  });

  it('vendor sees their delivery; proof upload is viewable by customer + vendor', async () => {
    const { vendor, order, driver } = await assignedDelivery();
    await post(driver.cookies, `driver/jobs/${order.deliveryId}/accept`);
    const ppin = (await get(vendor.vendorCookies, `vendor/deliveries/${order.deliveryId}/pickup-pin`)).body.pickupPin;
    await post(driver.cookies, `driver/jobs/${order.deliveryId}/confirm-pickup`, { pin: ppin });
    await post(driver.cookies, `driver/jobs/${order.deliveryId}/in-transit`);
    await post(driver.cookies, `driver/jobs/${order.deliveryId}/arriving`);
    // upload a POD photo through the real presign → MinIO round-trip
    const presign = await post(driver.cookies, `driver/jobs/${order.deliveryId}/pod/presign`, { fileName: 'pod.jpg', contentType: 'image/jpeg', sizeBytes: 4 });
    expect(presign.status).toBe(201);
    const uploadStatus = await putToPresigned(presign.body.uploadUrl, Buffer.from([0xff, 0xd8, 0xff, 0xd9]), 'image/jpeg');
    expect(uploadStatus).toBe(200);
    const dpin = (await get(order.customerCookies, `deliveries/${order.deliveryId}/pin`)).body.deliveryPin;
    const done = await post(driver.cookies, `driver/jobs/${order.deliveryId}/confirm-delivery`, { pin: dpin, recipientName: 'R', podPhotoKeys: [presign.body.key] });
    expect(done.body.status).toBe('DELIVERED');
    const custProof = await get(order.customerCookies, `deliveries/${order.deliveryId}/proof`);
    expect(custProof.body.podPhotoUrls).toHaveLength(1);
    const vendProof = await get(vendor.vendorCookies, `vendor/deliveries/${order.deliveryId}/proof`);
    expect(vendProof.body.podPhotoUrls).toHaveLength(1);
  });

  it('admin dispatch requires the delivery permissions', async () => {
    const { order } = await assignedDelivery();
    const noPerms = await seedLimitedAdmin(ctx.prisma, `disp_none_${uniq()}@example.bz`, ['orders.read']);
    const npCookies = await login(noPerms.email, noPerms.password);
    expect((await get(npCookies, `admin/deliveries/${order.deliveryId}`)).status).toBe(403);
    const readOnly = await seedLimitedAdmin(ctx.prisma, `disp_read_${uniq()}@example.bz`, ['deliveries.read']);
    const roCookies = await login(readOnly.email, readOnly.password);
    expect((await get(roCookies, `admin/deliveries/${order.deliveryId}`)).status).toBe(200);
    // read-only admin cannot assign or reveal PINs
    const drv = await makeDriver();
    expect((await post(roCookies, `admin/deliveries/${order.deliveryId}/reassign`, { driverProfileId: drv.driverProfileId, vehicleId: drv.vehicleId, reason: 'x' })).status).toBe(403);
    expect((await get(roCookies, `admin/deliveries/${order.deliveryId}/pins`)).status).toBe(403);
  });

  // MDF-758: deliveries.manage (cancel) and proof_of_delivery.read (proof) had
  // no refusal test anywhere — the pair above only exercises deliveries.read/
  // assign/verify. seedLimitedAdmin's own ['deliveries.read'] grant above is
  // not reused here on purpose: these two routes need their own distinct
  // not-enough-permission actor, proving it's THIS permission gating THIS
  // route rather than deliveries.read happening to be absent too.
  it('MDF-758: admin/deliveries cancel requires deliveries.manage, not deliveries.read', async () => {
    const { order } = await assignedDelivery();
    const readOnly = await seedLimitedAdmin(ctx.prisma, `disp_cancel_ro_${uniq()}@example.bz`, ['deliveries.read']);
    const roCookies = await login(readOnly.email, readOnly.password);
    expect((await post(roCookies, `admin/deliveries/${order.deliveryId}/cancel`, { reason: 'no permission' })).status).toBe(403);

    const granted = await seedLimitedAdmin(ctx.prisma, `disp_cancel_ok_${uniq()}@example.bz`, ['deliveries.read', 'deliveries.manage']);
    const gCookies = await login(granted.email, granted.password);
    const res = await post(gCookies, `admin/deliveries/${order.deliveryId}/cancel`, { reason: 'permission granted' });
    expect(res.status).toBe(201);
    expect(res.body.status).toBe('CANCELLED');
  });

  it('MDF-758: admin/deliveries/:id/proof requires proof_of_delivery.read, not deliveries.read', async () => {
    const { order } = await assignedDelivery();
    const readOnly = await seedLimitedAdmin(ctx.prisma, `disp_proof_ro_${uniq()}@example.bz`, ['deliveries.read']);
    const roCookies = await login(readOnly.email, readOnly.password);
    expect((await get(roCookies, `admin/deliveries/${order.deliveryId}/proof`)).status).toBe(403);

    const granted = await seedLimitedAdmin(ctx.prisma, `disp_proof_ok_${uniq()}@example.bz`, ['deliveries.read', 'proof_of_delivery.read']);
    const gCookies = await login(granted.email, granted.password);
    const res = await get(gCookies, `admin/deliveries/${order.deliveryId}/proof`);
    expect(res.status).toBe(200);
  });

  // MDF-1815 tier 3: deliveries.verify and deliveries.assign had the REFUSAL
  // side only (the ['deliveries.read'] actor above proves a wrong permission
  // does not open /pins or /reassign). Neither had a scoped GRANT, so their
  // happy path ran only through adminCookies - a super admin holding every
  // permission string there is. hasPermission is a plain Array.includes with
  // no hierarchy and no wildcard (packages/authorization/src/index.ts:42-48),
  // so a typo'd or swapped decorator still opens for that fixture.
  //
  // The cross-checks below are the load-bearing part. These two permissions
  // are siblings in one controller, eight lines apart
  // (admin-dispatch.controller.ts:98 and :110) - a decorator swapped between
  // them is the realistic defect, and a deliveries.read refusal cannot see it
  // because deliveries.read is absent from both actors either way.
  it('MDF-1815: admin/deliveries/:id/pins is opened by deliveries.verify ALONE, and not by its sibling deliveries.assign', async () => {
    const { order } = await assignedDelivery();

    const assignOnly = await limitedDispatchAdmin(['deliveries.assign']);
    expect(
      (await get(assignOnly, `admin/deliveries/${order.deliveryId}/pins`)).status,
      'deliveries.assign must not reveal custody PINs',
    ).toBe(403);

    const verifyOnly = await limitedDispatchAdmin(['deliveries.verify']);
    const res = await get(verifyOnly, `admin/deliveries/${order.deliveryId}/pins`);
    expect(res.status, 'deliveries.verify alone must open the PIN reveal').toBe(200);
    // Reachable AND productive: a 200 carrying no PIN would pass a
    // status-only assertion while proving nothing about the route.
    expect(res.body.pickupPin).toBeTruthy();
    expect(res.body.deliveryPin).toBeTruthy();
  });

  it('MDF-1815: assign AND reassign are each opened by deliveries.assign ALONE, and not by its sibling deliveries.verify', async () => {
    // assign needs an UNASSIGNED delivery and reassign an assigned one, so the
    // two decorators (l110 and l116) are proven on one delivery in sequence
    // rather than assuming one stands for the other.
    const vendor = await makeVendor();
    const fresh = await makeDeliveryOrder(vendor);
    const first = await makeDriver({ districts: ['BELIZE'] });

    const verifyOnly = await limitedDispatchAdmin(['deliveries.verify']);
    expect(
      (await post(verifyOnly, `admin/deliveries/${fresh.deliveryId}/assign`, { driverProfileId: first.driverProfileId, vehicleId: first.vehicleId })).status,
      'deliveries.verify must not assign a driver',
    ).toBe(403);

    const assignOnly = await limitedDispatchAdmin(['deliveries.assign']);
    const assigned = await post(assignOnly, `admin/deliveries/${fresh.deliveryId}/assign`, { driverProfileId: first.driverProfileId, vehicleId: first.vehicleId });
    expect(assigned.status, 'deliveries.assign alone must open assign').toBe(201);

    const second = await makeDriver({ districts: ['BELIZE'] });
    const reassigned = await post(assignOnly, `admin/deliveries/${fresh.deliveryId}/reassign`, { driverProfileId: second.driverProfileId, vehicleId: second.vehicleId, reason: 'MDF-1815 scoped-grant proof.' });
    expect(reassigned.status, 'the same grant must open reassign, which carries its own decorator').toBe(201);
    expect(await ctx.prisma.orderDelivery.findUniqueOrThrow({ where: { id: fresh.deliveryId }, select: { assignedDriverProfileId: true } })).toEqual({
      assignedDriverProfileId: second.driverProfileId,
    });
  });

  it('a PIN reveal writes an audit row naming the actor and the delivery — never the PIN itself (ADMIN-PINS-NO-AUDIT)', async () => {
    const { order } = await assignedDelivery();
    const before = await ctx.prisma.auditLog.count({ where: { action: 'DELIVERY_PINS_REVEALED' } });

    const res = await get(adminCookies, `admin/deliveries/${order.deliveryId}/pins`);
    expect(res.status).toBe(200);
    expect(res.body.pickupPin).toBeTruthy(); // the reveal itself is unchanged

    const rows = await ctx.prisma.auditLog.findMany({ where: { action: 'DELIVERY_PINS_REVEALED' }, orderBy: { createdAt: 'desc' } });
    expect(rows).toHaveLength(before + 1);
    const row = rows[0]!;
    expect(row.actorId).toBe(adminUserId);
    expect(row.newValue).toEqual({ deliveryId: order.deliveryId });
    expect(row.previousValue).toBeNull();
    expect(row.reason).toBeNull();
    // API-PINS-REVEAL-NO-IP: a secret-disclosure event recording WHO without
    // WHERE FROM is half a trace. The controller's actor() already builds
    // both for every other write in this file — this route must reuse it.
    expect(row.ipAddress).not.toBeNull();
    expect(row.sessionId).not.toBeNull();

    // THE NON-NEGOTIABLE: no PIN-shaped value anywhere in the row, in any
    // field. findPinLeak (BMPL-348 / SEC-1) walks the parsed row rather than
    // scanning one flattened string, so a digit run inside an unrelated
    // field (a cuid, a timestamp, a session id) cannot falsely trip this on
    // correct code the way `JSON.stringify(row).not.toContain(pin)` can.
    expect(findPinLeak(row, res.body.pickupPin)).toBeNull();
    if (res.body.deliveryPin) expect(findPinLeak(row, res.body.deliveryPin)).toBeNull();
  });

  it('a second PIN reveal writes a second audit row — each read is its own record, not deduplicated', async () => {
    const { order } = await assignedDelivery();
    await get(adminCookies, `admin/deliveries/${order.deliveryId}/pins`).expect(200);
    await get(adminCookies, `admin/deliveries/${order.deliveryId}/pins`).expect(200);
    const rows = (await ctx.prisma.auditLog.findMany({ where: { action: 'DELIVERY_PINS_REVEALED' } })).filter(
      (row) => (row.newValue as { deliveryId?: string } | null)?.deliveryId === order.deliveryId,
    );
    expect(rows).toHaveLength(2);
  });

  it('a non-driver (customer) cannot reach the driver job feed', async () => {
    const { order } = await assignedDelivery();
    const cust = await registerCustomer(`plain_${uniq()}@example.bz`);
    expect((await get(cust.cookies, `driver/jobs/${order.deliveryId}`)).status).toBe(403);
  });
});

describe('audit, notifications, and the no-money invariant', () => {
  it('full lifecycle writes audit + timeline + notifications and moves NO money', async () => {
    const ledgerBefore = await ctx.prisma.walletLedgerEntry.count();
    const txBefore = await ctx.prisma.walletTransaction.count();
    const { order, driver, vendor } = await deliverFully();
    // timeline has every transition
    const timeline = await get(adminCookies, `admin/deliveries/${order.deliveryId}/timeline`);
    const events = timeline.body.map((t: { event: string }) => t.event);
    expect(events).toEqual(expect.arrayContaining(['ASSIGN', 'ACCEPT', 'CONFIRM_PICKUP', 'IN_TRANSIT', 'ARRIVING', 'DELIVER']));
    // audit rows for the dispatch actions
    const actions = await ctx.prisma.auditLog.findMany({ where: { action: { in: ['DELIVERY_ASSIGNED', 'DELIVERY_PICKUP_CONFIRMED', 'DELIVERY_COMPLETED', 'INVENTORY_FULFILLED'] } }, select: { action: true } });
    for (const a of ['DELIVERY_ASSIGNED', 'DELIVERY_PICKUP_CONFIRMED', 'DELIVERY_COMPLETED', 'INVENTORY_FULFILLED']) {
      expect(actions.some((x) => x.action === a)).toBe(true);
    }
    // customer got at least one delivery notification
    expect(await ctx.prisma.notificationRecipient.count({ where: { userId: order.customerId, notification: { category: 'DELIVERY' } } })).toBeGreaterThan(0);
    // NO wallet movement occurred during the entire dispatch lifecycle
    expect(await ctx.prisma.walletLedgerEntry.count()).toBe(ledgerBefore);
    expect(await ctx.prisma.walletTransaction.count()).toBe(txBefore);
    void driver;
    void vendor;
  });

  it('multi-vendor deliveries are independent', async () => {
    const vendorA = await makeVendor();
    const vendorB = await makeVendor();
    const orderA = await makeDeliveryOrder(vendorA);
    const orderB = await makeDeliveryOrder(vendorB);
    // complete A only
    const driverA = await makeDriver();
    await post(adminCookies, `admin/deliveries/${orderA.deliveryId}/assign`, { driverProfileId: driverA.driverProfileId, vehicleId: driverA.vehicleId });
    await post(driverA.cookies, `driver/jobs/${orderA.deliveryId}/accept`);
    const ppin = (await get(vendorA.vendorCookies, `vendor/deliveries/${orderA.deliveryId}/pickup-pin`)).body.pickupPin;
    await post(driverA.cookies, `driver/jobs/${orderA.deliveryId}/confirm-pickup`, { pin: ppin });
    // B untouched
    const bDetail = await get(adminCookies, `admin/deliveries/${orderB.deliveryId}`);
    expect(bDetail.body.status).toBe('PENDING_ASSIGNMENT');
    const bInv = await ctx.prisma.inventory.findUniqueOrThrow({ where: { id: vendorB.inventoryId } });
    expect(bInv.reserved).toBe(2); // still reserved, not finalized
  });
});

/** Assign → accept → pickup → in-transit → arriving → deliver, returning context. */
async function deliverFully() {
  const { vendor, order, driver } = await assignedDelivery();
  await post(driver.cookies, `driver/jobs/${order.deliveryId}/accept`);
  const ppin = (await get(vendor.vendorCookies, `vendor/deliveries/${order.deliveryId}/pickup-pin`)).body.pickupPin;
  await post(driver.cookies, `driver/jobs/${order.deliveryId}/confirm-pickup`, { pin: ppin });
  await post(driver.cookies, `driver/jobs/${order.deliveryId}/in-transit`);
  await post(driver.cookies, `driver/jobs/${order.deliveryId}/arriving`);
  const dpin = (await get(order.customerCookies, `deliveries/${order.deliveryId}/pin`)).body.deliveryPin;
  await post(driver.cookies, `driver/jobs/${order.deliveryId}/confirm-delivery`, { pin: dpin, recipientName: 'Recipient' });
  return { vendor, order, driver };
}

/**
 * The Issue 2 regression walk (Edward UAT round 2, added in review by
 * bmpl-qa). One REAL order through the whole marketplace dispatch lifecycle,
 * exactly as production runs it: product-path checkout, automatic dispatch
 * OFF, an eligible ONLINE driver watching an empty feed until an operator
 * assigns by hand, and the simulation boundary refusing a test driver on the
 * way. The tests above each pin one seam in isolation; Edward's stuck orders
 * lived in the seams BETWEEN them, so this file gets the one walk that
 * crosses them all in order.
 */
describe('marketplace dispatch lifecycle — the round-2 walk', () => {
  it('checkout → awaiting vendor → ready (engine SKIPPED, feed empty) → isTest refusal → manual assign → feed shows it → accept', async () => {
    const { DispatchEngineService } = await import('../src/dispatch/dispatch-engine.service');
    const engine = ctx.app.get(DispatchEngineService);

    // Deterministic mode: OFF — production's live value. (An earlier test in
    // this file deliberately leaves the setting ON; never inherit it.)
    await request(ctx.server).patch('/api/admin/ops/settings').set('Cookie', adminCookies).send({ dispatchAutomatic: false }).expect(200);

    const vendor = await makeVendor();
    // The product-path checkout must PRICE the delivery: flat base fee.
    await ctx.prisma.vendorSettings.updateMany({ where: { vendorProfileId: vendor.vendorProfileId }, data: { baseDeliveryFeeMinor: 500n } });
    const driver = await makeDriver(); // fully eligible: APPROVED, ONLINE, BELIZE, approved vehicle
    const testDriver = await makeDriver(); // equally eligible — then flagged, so any refusal is the flag's alone
    await ctx.prisma.driverProfile.update({ where: { id: testDriver.driverProfileId }, data: { isTest: true } });

    // 1. A real customer checks out through the product path (cart → checkout),
    //    not a hand-built order row — the walk must start where Edward did.
    const { cookies: customer } = await registerCustomer(`walk_${uniq()}@example.bz`);
    await post(customer, 'cart/items', { productId: vendor.productId, quantity: 1 }).expect(201);
    const placed = await post(customer, 'checkout', {
      vendors: [{ vendorProfileId: vendor.vendorProfileId, deliveryMethod: 'DELIVERY' }],
      deliveryAddress: { fullName: 'Walk Customer', phone: '+5017770001', addressLine1: '7 Ave', city: 'Belize City', district: 'BELIZE' },
    }).expect(201);
    const vo = placed.body.vendorOrders[0];
    const deliveryId = vo.delivery.id as string;
    const vendorOrderId = vo.id as string;

    const stageOf = async () => (await get(customer, `orders/${placed.body.id}`).expect(200)).body.vendorOrders[0].delivery;
    const availableTab = async (whose: Driver) => (await get(whose.cookies, 'driver/jobs?scope=available').expect(200)).body as { id: string }[];

    // 2. Fresh checkout: the store is the gate, and no driver can see anything.
    let d = await stageOf();
    expect(d.status).toBe('PENDING_ASSIGNMENT');
    expect(d.stage).toBe('AWAITING_VENDOR');
    expect(await availableTab(driver)).toEqual([]); // an ELIGIBLE online driver exists — this emptiness is a claim, not a vacuity

    // 3. The vendor marks it ready. Automatic dispatch is off, so the engine
    //    itself refuses in its own words and the sweeper finds nothing to do…
    await post(vendor.vendorCookies, `vendor/orders/${vendorOrderId}/ready`).expect(201);
    expect(await engine.dispatch(deliveryId)).toEqual({ result: 'SKIPPED', reason: 'automatic dispatch is disabled' });
    expect(await engine.sweepUndispatched()).toBe(0);
    //    …the order truly waits for a human, and there is NO open job pool an
    //    unassigned delivery could leak into.
    d = await stageOf();
    expect(d.stage).toBe('AWAITING_DISPATCH');
    expect((await ctx.prisma.orderDelivery.findUniqueOrThrow({ where: { id: deliveryId } })).assignedDriverProfileId).toBeNull();
    expect(await availableTab(driver)).toEqual([]);
    expect((await get(driver.cookies, 'driver/jobs/counts').expect(200)).body.available).toBe(0);

    // 4. Simulation boundary: a test driver on a real order is refused in words,
    //    and the refusal changes nothing.
    const refused = await post(adminCookies, `admin/deliveries/${deliveryId}/assign`, { driverProfileId: testDriver.driverProfileId, vehicleId: testDriver.vehicleId });
    expect(refused.status).toBe(400);
    expect(refused.body.message).toContain('a test driver cannot be assigned a real customer delivery');
    expect((await ctx.prisma.orderDelivery.findUniqueOrThrow({ where: { id: deliveryId } })).assignedDriverProfileId).toBeNull();

    // 5. Admin manual assignment — the only path to a driver in this mode.
    await post(adminCookies, `admin/deliveries/${deliveryId}/assign`, { driverProfileId: driver.driverProfileId, vehicleId: driver.vehicleId }).expect(201);
    d = await stageOf();
    expect(d.status).toBe('ASSIGNED');
    expect(d.stage).toBe('OFFERED');

    // 6. NOW the driver's Available tab shows the job — and only that driver's.
    expect((await availableTab(driver)).map((j) => j.id)).toContain(deliveryId);
    expect((await get(driver.cookies, 'driver/jobs/counts').expect(200)).body.available).toBe(1);
    expect(await availableTab(testDriver)).toEqual([]);

    // 7. Accept through the real endpoint: the stage steps aside — the status
    //    label is the truth from here, and the offer leaves the Available tab.
    expect((await post(driver.cookies, `driver/jobs/${deliveryId}/accept`)).body.status).toBe('DRIVER_ACCEPTED');
    d = await stageOf();
    expect(d.status).toBe('DRIVER_ACCEPTED');
    expect(d.stage).toBeNull();
    expect((await availableTab(driver)).map((j) => j.id)).not.toContain(deliveryId);
  });
});

describe('MDF-646 / DISPATCH-5: a sweep tick that read a now-stale driver must not overwrite a fresher reassignment (marketplace mirror)', () => {
  // Exact mirror of the shipping-side regression
  // (shipment-dispatch-starvation.integration.spec.ts) — same gap, same fix,
  // in DispatchEngineService.expireOffer instead of
  // ShipmentDispatchService.expireOffer. DispatchService.assignInternal's
  // REASSIGN leaves a delivery ASSIGNED/acceptedAt-null, the identical shape
  // a genuinely-lapsed offer has, so a sweep tick holding the PRE-reassignment
  // driver id would (before this fix) still match expireOffer's WHERE after
  // the reassignment committed and silently revert it.
  it('a stale expireOffer(deliveryId, oldDriver) is a no-op once the delivery has been reassigned to a new driver', async () => {
    const { DispatchEngineService } = await import('../src/dispatch/dispatch-engine.service');
    const engine = ctx.app.get(DispatchEngineService) as unknown as {
      expireOffer: (deliveryId: string, driverProfileId: string | null) => Promise<boolean>;
    };

    const { order, driver: driverX } = await assignedDelivery();
    const driverY = await makeDriver({ districts: ['BELIZE'] });

    const reassignRes = await post(adminCookies, `admin/deliveries/${order.deliveryId}/reassign`, {
      driverProfileId: driverY.driverProfileId,
      vehicleId: driverY.vehicleId,
      reason: 'Driver X went offline; reassigning to Y.',
    });
    expect(reassignRes.status).toBe(201);

    let delivery = await ctx.prisma.orderDelivery.findUniqueOrThrow({ where: { id: order.deliveryId } });
    expect(delivery.assignedDriverProfileId).toBe(driverY.driverProfileId);
    expect(delivery.status).toBe('ASSIGNED');
    expect(delivery.acceptedAt).toBeNull();

    // The stale sweep call: it read driver X before the reassignment, and is
    // only now trying to commit the expiry it decided on back then.
    const staleExpired = await engine.expireOffer(order.deliveryId, driverX.driverProfileId);
    expect(staleExpired).toBe(false);

    delivery = await ctx.prisma.orderDelivery.findUniqueOrThrow({ where: { id: order.deliveryId } });
    expect(delivery.assignedDriverProfileId).toBe(driverY.driverProfileId);
    expect(delivery.status).toBe('ASSIGNED');
    expect(delivery.acceptedAt).toBeNull();
    expect(delivery.declineReason).toBeNull();

    // Sanity: expireOffer still works when given the driver the delivery is
    // ACTUALLY currently assigned to.
    const freshExpired = await engine.expireOffer(order.deliveryId, driverY.driverProfileId);
    expect(freshExpired).toBe(true);
    delivery = await ctx.prisma.orderDelivery.findUniqueOrThrow({ where: { id: order.deliveryId } });
    expect(delivery.assignedDriverProfileId).toBeNull();
    expect(delivery.status).toBe('DRIVER_DECLINED');
  });
});

describe('MDF-1757: a delivery fee reports its own currency, one hop from vendorOrderId', () => {
  it('the driver job feed and the single-job detail carry a USD vendor order\'s real currency, not BZD', async () => {
    const { order, driver } = await assignedDelivery('BELIZE', 'USD');

    const feed = await get(driver.cookies, 'driver/jobs?scope=all');
    const row = (feed.body as Array<{ id: string; currency: string | null }>).find((j) => j.id === order.deliveryId);
    expect(row).toBeDefined();
    expect(row!.currency).toBe('USD');

    const detail = await get(driver.cookies, `driver/jobs/${order.deliveryId}`);
    expect(detail.body.currency).toBe('USD');
  });

  it('claimable carries the same USD currency for a dispatch-exhausted delivery', async () => {
    const vendor = await makeVendor();
    const order = await makeDeliveryOrder(vendor, { district: 'BELIZE', currency: 'USD' });
    const driver = await makeDriver({ districts: ['BELIZE'] });
    await ctx.prisma.orderDelivery.update({ where: { id: order.deliveryId }, data: { dispatchExhaustedAt: new Date() } });

    const claimable = await get(driver.cookies, 'driver/jobs/claimable');
    const row = (claimable.body as Array<{ id: string; currency: string | null }>).find((j) => j.id === order.deliveryId);
    expect(row).toBeDefined();
    expect(row!.currency).toBe('USD');
  });
});

describe('delivery PIN attempt cap under a real race (MDF-1880)', () => {
  /**
   * `DriverJobsService.verifyPinOrThrow` (apps/api/src/dispatch/driver-jobs.service.ts:889)
   * carries ALL THREE failure modes of this class in one block, and this test
   * is shaped to separate them:
   *   - UNDER-COUNTING (:904-912): `const nextAttempts = attempts + 1` is
   *     computed in JavaScript from a read taken at :891 and written back as an
   *     ABSOLUTE value, so N concurrent wrong guesses all write the same number
   *     and N guesses cost ONE attempt.
   *   - BURST ADMISSION (:900): the cap gate decides from that same stale read,
   *     so every racer passes it however the write is done. An atomic
   *     `{ increment: 1 }` fixes the counting and leaves this untouched.
   *   - MISSED LOCK TRANSITION (:906): `locked` is derived from the stale
   *     `nextAttempts`, so in a burst every racer computes 1, nobody sets
   *     `pickupVerificationStatus: 'FAILED'`, and the durable lock signal never
   *     flips even once the real counter has passed the cap. The gate
   *     self-corrects on a later request; the status does not. (MDF-1880's card
   *     records this mode only at shipment.service.ts:4436-4442 — it is here
   *     too, and the FAILED assertion below is what catches it.)
   *
   * WHY ONE NUMBER SETTLES THE FIRST TWO. Racing MORE than the cap from a
   * counter of zero makes the final count a two-sided test: under-counting
   * lands BELOW the cap, burst admission lands ABOVE it, and only an atomic
   * claim re-checking the live column — the `UPDATE ... WHERE attempts < cap
   * RETURNING` shape #1379 (MDF-1876) establishes for the shipping sites —
   * lands ON it. Seeding at `cap - 1` and racing the last slot (#1379's own
   * shape, correct for its sites) would NOT redden this one: an absolute write
   * from `cap - 1` also produces exactly `cap`.
   *
   * The status assertion is independent of the counter and catches the third
   * mode on its own: a counter parked on the cap with the row still PENDING is
   * precisely the state an admin never gets told about.
   *
   * MEASURED, AND IT DECIDES WHICH ASSERTIONS MAY BE REMOVED. At THIS site the
   * counter assertion and the status assertion both PASS on the unfixed code,
   * in 5 of 5 runs: with twenty racers all reading a value below the cap, the
   * last absolute write lands on exactly the cap often enough to look correct,
   * and whichever racer read cap-1 computes `locked` and does flip FAILED. All
   * five runs reddened ONLY on the audit count (20, 19, 20, 13, 14 guesses
   * admitted against a cap of 5). A ceiling check on the counter
   * (`toBeLessThanOrEqual(cap)`) would likewise have passed all five.
   * Conversely, an atomic increment that reads the post-update value but leaves
   * the gate stale — the shape that fixes counting and not admission — reddens
   * on the COUNTER assertion (measured: 8) and not on the trail.
   * So the two assertions catch different wrong states and NEITHER is
   * redundant. Burst admission is only measurable by counting the guesses the
   * cap actually admitted, because the counter is the very thing the defect
   * corrupts. Do not simplify this pair down to one.
   */
  it('MDF-1880: more concurrent wrong pickup codes than the cap allows leave the counter on exactly the cap, flip the row to FAILED, and keep the cap held', async () => {
    const racers = 20;
    expect(racers).toBeGreaterThan(DELIVERY_PIN_MAX_ATTEMPTS); // the two-sided test above depends on this

    let deliveryId = '';
    let driverCookies: string[] = [];
    let wrong = '';

    // A fresh delivery per attempt: a retried trial must not reuse a counter an
    // earlier attempt already moved (raceWithRequiredOverlap's own doc).
    const probe = await raceTrialWithOverlapRetry(async () => {
      const { vendor, order, driver } = await assignedDelivery();
      expect((await post(driver.cookies, `driver/jobs/${order.deliveryId}/accept`)).body.status).toBe('DRIVER_ACCEPTED');

      // Derive a certainly-wrong code rather than hardcoding one: a fixed
      // four-digit guess is the real code once in every 10,000 runs.
      const real = (await get(vendor.vendorCookies, `vendor/deliveries/${order.deliveryId}/pickup-pin`)).body.pickupPin as string;
      wrong = String((Number(real) + 1) % 10_000).padStart(4, '0');
      expect(wrong).not.toBe(real);

      deliveryId = order.deliveryId;
      driverCookies = driver.cookies;

      return raceOverSeparateConnections(
        ctx.prisma,
        Array.from({ length: racers }, () => () => post(driver.cookies, `driver/jobs/${order.deliveryId}/confirm-pickup`, { pin: wrong })),
      );
    });

    // Positive control: every racer really ran and really was refused. Without
    // it, a counter sitting at 1 is equally consistent with nineteen requests
    // never arriving at all.
    expect(probe.responses).toHaveLength(racers);
    for (const r of probe.responses) expect(r.status).toBe(400);

    const after = await ctx.prisma.orderDelivery.findUniqueOrThrow({ where: { id: deliveryId } });
    expect(after.pickupPinAttempts).toBe(DELIVERY_PIN_MAX_ATTEMPTS);
    // The durable lock signal actually flipped — not merely a counter that
    // looks right while the row still reads PENDING to every admin screen.
    expect(after.pickupVerificationStatus).toBe('FAILED');
    expect(after.status).toBe('DRIVER_ACCEPTED'); // no wrong code ever confirmed the pickup

    // The cap HELD: a further guess is refused as locked, not merely counted.
    const next = await post(driverCookies, `driver/jobs/${deliveryId}/confirm-pickup`, { pin: wrong });
    expect(next.status).toBe(400);
    expect(next.body.message).toMatch(/locked|too many/i);

    // The audit trail is written independently of the stale read, so it is a
    // second witness to how many guesses the cap actually admitted — and it is
    // LOAD-BEARING, not belt-and-braces. With an absolute write the final count
    // is whatever the last writer happened to read plus one, so it can land on
    // the cap by luck; that happened in 1 of 5 measured runs at the sibling
    // vendor-order site, where only this assertion reddened. Do not delete it as
    // redundant with the counter check: the two fail in different runs.
    const failures = await ctx.prisma.auditLog.count({
      where: { action: 'DELIVERY_PICKUP_PIN_FAILED', newValue: { path: ['deliveryId'], equals: deliveryId } },
    });
    expect(failures).toBe(DELIVERY_PIN_MAX_ATTEMPTS);
  });

  // Every assertion above submits only wrong codes, so none of them can
  // observe a regression in the match branch of verifyPinOrThrow's atomic
  // claim (the `CASE WHEN ${codeMatches} THEN ... ELSE ... + 1` that routes a
  // correct guess through the same statement, per #1379's own precedent).
  // Below-cap is the case that matters: the WHERE clause is `attempts < cap`,
  // not `attempts = 0`, so a correct guess must still succeed after some
  // prior wrong ones, not only on a clean first try (already covered by the
  // accept→pickup→deliver happy-path test above, with exactly one prior
  // wrong guess each). This pins the counter too: a match must not itself
  // consume an attempt, or a driver who mistypes once then gets it right
  // would be charged for a guess that actually worked.
  it('MDF-1880: a correct pickup/delivery code still succeeds after some wrong guesses, below the cap', async () => {
    const { vendor, order, driver } = await assignedDelivery();
    await post(driver.cookies, `driver/jobs/${order.deliveryId}/accept`).expect(201);

    const realPickup = (await get(vendor.vendorCookies, `vendor/deliveries/${order.deliveryId}/pickup-pin`)).body.pickupPin as string;
    const wrongPickup = String((Number(realPickup) + 1) % 10_000).padStart(4, '0');
    const priorWrongGuesses = 3;
    expect(priorWrongGuesses).toBeLessThan(DELIVERY_PIN_MAX_ATTEMPTS);
    for (let i = 0; i < priorWrongGuesses; i += 1) {
      expect((await post(driver.cookies, `driver/jobs/${order.deliveryId}/confirm-pickup`, { pin: wrongPickup })).status).toBe(400);
    }
    const okPickup = await post(driver.cookies, `driver/jobs/${order.deliveryId}/confirm-pickup`, { pin: realPickup });
    expect(okPickup.status).toBe(201);
    expect(okPickup.body.status).toBe('PICKUP_CONFIRMED');

    const afterPickup = await ctx.prisma.orderDelivery.findUniqueOrThrow({ where: { id: order.deliveryId } });
    expect(afterPickup.pickupVerificationStatus).toBe('VERIFIED');
    // The match itself must not consume an attempt on top of the real wrong
    // guesses -- an off-by-one here would still pass every assertion above.
    expect(afterPickup.pickupPinAttempts).toBe(priorWrongGuesses);

    await post(driver.cookies, `driver/jobs/${order.deliveryId}/in-transit`).expect(201);
    await post(driver.cookies, `driver/jobs/${order.deliveryId}/arriving`).expect(201);

    const realDelivery = (await get(order.customerCookies, `deliveries/${order.deliveryId}/pin`)).body.deliveryPin as string;
    const wrongDelivery = String((Number(realDelivery) + 1) % 10_000).padStart(4, '0');
    for (let i = 0; i < priorWrongGuesses; i += 1) {
      expect((await post(driver.cookies, `driver/jobs/${order.deliveryId}/confirm-delivery`, { pin: wrongDelivery, recipientName: 'X' })).status).toBe(400);
    }
    const okDelivery = await post(driver.cookies, `driver/jobs/${order.deliveryId}/confirm-delivery`, { pin: realDelivery, recipientName: 'Jane Recipient' });
    expect(okDelivery.status).toBe(201);
    expect(okDelivery.body.status).toBe('DELIVERED');

    const afterDelivery = await ctx.prisma.orderDelivery.findUniqueOrThrow({ where: { id: order.deliveryId } });
    expect(afterDelivery.deliveryVerificationStatus).toBe('VERIFIED');
    expect(afterDelivery.deliveryPinAttempts).toBe(priorWrongGuesses);
  });
});
