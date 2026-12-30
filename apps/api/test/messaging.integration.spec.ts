/**
 * Messaging & Order Communication (Phase 4 · M17) — integration vs real Postgres +
 * MinIO. Context-scoped conversation creation + dedup, customer/vendor/driver/support
 * threads, participant isolation, reassignment (old driver loses read AND send,
 * MDF-1328), closed-thread policy, read/unread, notifications, private attachments +
 * namespace authorization, internal-note privacy, admin/support permissions,
 * suspended-user denial, XSS-safe text, and the no-side-effects invariant.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { bootApp, cookiesOf, resetDb, seedRoles, seedSuperAdmin, seedLimitedAdmin, putToPresigned, type TestContext } from './helpers';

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
  const reg = await request(ctx.server).post('/api/auth/register').send({ email, password: 'CustomerPass123', firstName: 'M', lastName: 'U', acceptedTerms: true });
  expect(reg.status).toBe(201);
  const user = await ctx.prisma.user.findUniqueOrThrow({ where: { email } });
  return { cookies: cookiesOf(reg), userId: user.id };
}

interface Vendor { vendorProfileId: string; vendorUserId: string; vendorCookies: string[]; productId: string; inventoryId: string }
async function makeVendor(): Promise<Vendor> {
  const s = uniq();
  const { userId, cookies } = await registerCustomer(`vend_${s}@example.bz`);
  await ctx.prisma.userRole.upsert({ where: { userId_roleCode: { userId, roleCode: 'VENDOR' } }, create: { userId, roleCode: 'VENDOR', status: 'APPROVED', approvedAt: new Date() }, update: { status: 'APPROVED' } });
  const vp = await ctx.prisma.vendorProfile.create({
    data: { userId, businessName: `Store ${s}`, slug: `store-${s}`, contactEmail: `v${s}@x.bz`, approvalStatus: 'APPROVED', storeStatus: 'OPEN', settings: { create: { deliveryEnabled: true, pickupEnabled: true } }, locations: { create: { label: 'Main', addressLine1: '1 St', city: 'Belize City', district: 'BELIZE', isPrimary: true } } },
  });
  const product = await ctx.prisma.product.create({ data: { vendorProfileId: vp.id, categoryId, title: `P ${s}`, slug: `p-${s}`, sku: `SKU-${s}`, status: 'PUBLISHED', priceMinor: 1000n, currency: 'BZD', inventory: { create: { quantity: 10, reserved: 0 } } } });
  const inv = await ctx.prisma.inventory.findFirstOrThrow({ where: { productId: product.id } });
  return { vendorProfileId: vp.id, vendorUserId: userId, vendorCookies: cookies, productId: product.id, inventoryId: inv.id };
}

interface DeliveryOrder { deliveryId: string; vendorOrderId: string; customerId: string; customerCookies: string[] }
async function makeDeliveryOrder(vendor: Vendor): Promise<DeliveryOrder> {
  const s = uniq();
  const { userId: customerId, cookies: customerCookies } = await registerCustomer(`cust_${s}@example.bz`);
  const num = `ORD-${s}`;
  const order = await ctx.prisma.order.create({
    data: {
      orderNumber: num, userId: customerId, status: 'PENDING', itemCount: 1, subtotalMinor: 1000n, deliveryFeeMinor: 500n, totalMinor: 1500n,
      addresses: { create: { type: 'SHIPPING', fullName: 'Cust', phone: '+501', addressLine1: '5 Ave', city: 'Belize City', district: 'BELIZE' } },
      vendorOrders: { create: { orderNumber: `${num}-1`, vendorProfileId: vendor.vendorProfileId, status: 'PENDING', deliveryMethod: 'DELIVERY', itemCount: 1, subtotalMinor: 1000n, items: { create: { productId: vendor.productId, productTitle: 'P', unitPriceMinor: 1000n, quantity: 1, subtotalMinor: 1000n } }, delivery: { create: { status: 'PENDING_ASSIGNMENT', feeMinor: 500n } } } },
    },
    include: { vendorOrders: { include: { delivery: true } } },
  });
  const vo = order.vendorOrders[0]!;
  return { deliveryId: vo.delivery!.id, vendorOrderId: vo.id, customerId, customerCookies };
}

interface Driver { cookies: string[]; userId: string; driverProfileId: string; vehicleId: string }
async function makeDriver(): Promise<Driver> {
  const s = uniq();
  const { cookies, userId } = await registerCustomer(`drv_${s}@example.bz`);
  await ctx.prisma.userRole.upsert({ where: { userId_roleCode: { userId, roleCode: 'DELIVERY_DRIVER' } }, create: { userId, roleCode: 'DELIVERY_DRIVER', status: 'APPROVED', approvedAt: new Date() }, update: { status: 'APPROVED' } });
  const p = await ctx.prisma.driverProfile.create({ data: { userId, legalName: 'D', displayName: `Drv${s}`, phone: '+501', homeDistrict: 'BELIZE', licenceNumber: `DL-${s}`, licenceExpiry: FUTURE, vehicleOwnership: 'OWNED', availability: 'ONLINE', isActive: true } });
  const v = await ctx.prisma.driverVehicle.create({ data: { driverProfileId: p.id, type: 'CAR', make: 'T', model: 'C', licencePlate: `BZ-${s}`.slice(0, 18), registrationExpiry: FUTURE, insuranceExpiry: FUTURE, isActive: true, isPrimary: true, approvalStatus: 'APPROVED' } });
  await ctx.prisma.driverServiceArea.create({ data: { driverProfileId: p.id, district: 'BELIZE', isActive: true } });
  return { cookies, userId, driverProfileId: p.id, vehicleId: v.id };
}
async function assign(deliveryId: string, driver: Driver) {
  expect((await post(adminCookies, `admin/deliveries/${deliveryId}/assign`, { driverProfileId: driver.driverProfileId, vehicleId: driver.vehicleId })).status).toBe(201);
}

beforeAll(async () => {
  ctx = await bootApp();
  await resetDb(ctx.prisma);
  await seedRoles(ctx.prisma);
  const admin = await seedSuperAdmin(ctx.prisma);
  adminCookies = await login(admin.email, admin.password);
  categoryId = (await ctx.prisma.category.create({ data: { name: 'Gen', slug: `gen-${uniq()}` } })).id;
});
afterAll(async () => {
  await ctx.app.close();
});

describe('conversation creation + isolation', () => {
  it('guest is 401', async () => {
    await request(ctx.server).get('/api/conversations').expect(401);
  });

  it('customer opens a vendor-order conversation; dedups; other customer + vendor isolated', async () => {
    const vendor = await makeVendor();
    const order = await makeDeliveryOrder(vendor);
    const c1 = await post(order.customerCookies, `conversations/vendor-order/${order.vendorOrderId}`);
    expect(c1.status).toBe(201);
    expect(c1.body.participants).toHaveLength(2);
    // dedup: same conversation id
    const c2 = await post(order.customerCookies, `conversations/vendor-order/${order.vendorOrderId}`);
    expect(c2.body.id).toBe(c1.body.id);
    // vendor can access
    expect((await get(vendor.vendorCookies, `conversations/${c1.body.id}`)).status).toBe(200);
    // another customer cannot
    const other = await registerCustomer(`other_${uniq()}@example.bz`);
    expect((await get(other.cookies, `conversations/${c1.body.id}`)).status).toBe(404);
    // another vendor cannot open/access it
    const vendor2 = await makeVendor();
    expect((await post(vendor2.vendorCookies, `conversations/vendor-order/${order.vendorOrderId}`)).status).toBe(404);
  });

  it('cannot open a delivery conversation before a driver is assigned', async () => {
    const vendor = await makeVendor();
    const order = await makeDeliveryOrder(vendor);
    expect((await post(order.customerCookies, `conversations/delivery/${order.deliveryId}`)).status).toBe(400);
  });
});

describe('messaging + read state + notifications', () => {
  it('customer↔vendor exchange, unread counts, mark read, ordering', async () => {
    const vendor = await makeVendor();
    const order = await makeDeliveryOrder(vendor);
    const conv = (await post(order.customerCookies, `conversations/vendor-order/${order.vendorOrderId}`)).body;
    await post(order.customerCookies, `conversations/${conv.id}/messages`, { body: 'Hello, where is my order?' });
    await post(vendor.vendorCookies, `conversations/${conv.id}/messages`, { body: 'Preparing it now.' });
    // vendor unread should include the customer message (not their own)
    const vendorConv = await get(vendor.vendorCookies, `conversations/${conv.id}`);
    const userMsgs = vendorConv.body.messages.filter((m: { type: string }) => m.type === 'USER');
    expect(userMsgs.map((m: { body: string }) => m.body)).toEqual(['Hello, where is my order?', 'Preparing it now.']);
    // customer has 1 unread (vendor's reply); mark read clears it
    const cnt1 = await get(order.customerCookies, 'conversations/unread-count');
    expect(cnt1.body.count).toBeGreaterThanOrEqual(1);
    await post(order.customerCookies, `conversations/${conv.id}/read`);
    expect((await get(order.customerCookies, 'conversations/unread-count')).body.count).toBe(0);
    // a MESSAGE notification was created for the recipient(s)
    expect(await ctx.prisma.notificationRecipient.count({ where: { notification: { category: 'MESSAGE' } } })).toBeGreaterThan(0);
  });

  it('message body is stored as text (control chars stripped; script not executed)', async () => {
    const vendor = await makeVendor();
    const order = await makeDeliveryOrder(vendor);
    const conv = (await post(order.customerCookies, `conversations/vendor-order/${order.vendorOrderId}`)).body;
    const res = await post(order.customerCookies, `conversations/${conv.id}/messages`, { body: '<script>alert(1)</script>  hi' });
    const last = res.body.messages.filter((m: { type: string }) => m.type === 'USER').pop();
    expect(last.body).toBe('<script>alert(1)</script> hi'); // null stripped, stored verbatim as text
  });
});

describe('getConversation returns the NEWEST 500 messages, not the oldest', () => {
  it('a thread past 500 messages shows the latest message, drops the oldest, and stays ascending', async () => {
    const vendor = await makeVendor();
    const order = await makeDeliveryOrder(vendor);
    const conv = (await post(order.customerCookies, `conversations/vendor-order/${order.vendorOrderId}`)).body;
    const total = 510;
    // Strictly after the automatic "Conversation started" SYSTEM message the POST above
    // already created, so that message is always the oldest row and never lands in the kept window.
    const base = Date.now() + 5_000;
    await ctx.prisma.message.createMany({
      data: Array.from({ length: total }, (_, i) => ({
        conversationId: conv.id,
        senderId: order.customerId,
        type: 'USER' as const,
        body: `msg-${i}`,
        createdAt: new Date(base + i * 1000),
      })),
    });
    const res = await get(order.customerCookies, `conversations/${conv.id}`);
    expect(res.status).toBe(200);
    const bodies: string[] = res.body.messages.map((m: { body: string }) => m.body);
    expect(bodies).toHaveLength(500);
    // the newest message (msg-509) must be present; a "first 500" bug would have dropped it
    expect(bodies[bodies.length - 1]).toBe('msg-509');
    // the oldest 10 must be dropped, not the newest 10
    expect(bodies[0]).toBe('msg-10');
    expect(bodies).not.toContain('msg-0');
    expect(bodies).not.toContain('msg-9');
    // still ascending (oldest-first) in the response, same contract as before the fix
    const createdAts: string[] = res.body.messages.map((m: { createdAt: string }) => m.createdAt);
    const sorted = [...createdAts].sort();
    expect(createdAts).toEqual(sorted);
  });
});

describe('MDF-1653: cursor paging past the 500 cap', () => {
  it('pages all the way back through a thread past the cap, every message exactly once', async () => {
    const vendor = await makeVendor();
    const order = await makeDeliveryOrder(vendor);
    const conv = (await post(order.customerCookies, `conversations/vendor-order/${order.vendorOrderId}`)).body;
    const total = 1200;
    const base = Date.now() + 5_000;
    await ctx.prisma.message.createMany({
      data: Array.from({ length: total }, (_, i) => ({
        conversationId: conv.id,
        senderId: order.customerId,
        type: 'USER' as const,
        body: `cur-${i}`,
        createdAt: new Date(base + i * 1000),
      })),
    });
    // The default (cursor-less) call must be untouched: still the newest 500, ascending,
    // but now carries nextCursor since this thread is past the cap.
    const first = await get(order.customerCookies, `conversations/${conv.id}`);
    expect(first.status).toBe(200);
    expect(first.body.messages).toHaveLength(500);
    expect(first.body.messages[499].body).toBe('cur-1199');
    expect(typeof first.body.nextCursor).toBe('string');

    const collected: string[] = first.body.messages.map((m: { body: string }) => m.body);
    let cursor: string | null = first.body.nextCursor;
    let pages = 1;
    while (cursor) {
      const res = await get(order.customerCookies, `conversations/${conv.id}?cursor=${encodeURIComponent(cursor)}`);
      expect(res.status).toBe(200);
      const bodies: string[] = res.body.messages.map((m: { body: string }) => m.body);
      // every older page must end immediately before the next-newer page begins
      expect(bodies[bodies.length - 1]).not.toBe(collected[0]);
      collected.unshift(...bodies);
      cursor = res.body.nextCursor ?? null;
      pages += 1;
      expect(pages).toBeLessThan(10); // guard against an infinite loop if nextCursor never terminates
    }
    // every inserted message, plus the one auto "Conversation started" SYSTEM message, exactly once
    expect(collected).toHaveLength(total + 1);
    expect(new Set(collected).size).toBe(collected.length);
    for (let i = 0; i < total; i++) expect(collected).toContain(`cur-${i}`);
    // the whole reconstructed thread is in strict chronological order
    expect(collected[0]).not.toBe('cur-0'); // oldest row is the SYSTEM message, not cur-0
    expect(collected[1]).toBe('cur-0');
    expect(collected[collected.length - 1]).toBe('cur-1199');
  });

  it('a tied createdAt straddling a page boundary is neither skipped nor repeated', async () => {
    const vendor = await makeVendor();
    const order = await makeDeliveryOrder(vendor);
    const conv = (await post(order.customerCookies, `conversations/vendor-order/${order.vendorOrderId}`)).body;
    const base = Date.now() + 5_000;
    // 6 distinct timestamps, each shared by exactly 2 messages — with limit=5 below, the
    // boundary between page 1 and page 2 is forced to land INSIDE one of the tied pairs.
    await ctx.prisma.message.createMany({
      data: Array.from({ length: 12 }, (_, i) => ({
        conversationId: conv.id,
        senderId: order.customerId,
        type: 'USER' as const,
        body: `tie-${i}`,
        createdAt: new Date(base + Math.floor(i / 2) * 1000),
      })),
    });
    const collected: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const res = await get(order.customerCookies, `conversations/${conv.id}?limit=5${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
      expect(res.status).toBe(200);
      collected.unshift(...res.body.messages.map((m: { body: string }) => m.body));
      cursor = res.body.nextCursor ?? null;
      pages += 1;
      expect(pages).toBeLessThan(10);
    } while (cursor);
    expect(collected).toHaveLength(13); // 12 tied messages + the auto SYSTEM message
    expect(new Set(collected).size).toBe(collected.length);
    for (let i = 0; i < 12; i++) expect(collected).toContain(`tie-${i}`);
  });

  it('a malformed cursor is a 400, not a silent empty page', async () => {
    const vendor = await makeVendor();
    const order = await makeDeliveryOrder(vendor);
    const conv = (await post(order.customerCookies, `conversations/vendor-order/${order.vendorOrderId}`)).body;
    const res = await get(order.customerCookies, `conversations/${conv.id}?cursor=not-a-real-cursor`);
    expect(res.status).toBe(400);
  });
});

describe('delivery conversations + reassignment', () => {
  it('customer↔driver works; reassigned driver loses BOTH read and send (MDF-1328); new driver reads and sends', async () => {
    const vendor = await makeVendor();
    const order = await makeDeliveryOrder(vendor);
    const driver1 = await makeDriver();
    await assign(order.deliveryId, driver1);
    const conv = (await post(order.customerCookies, `conversations/delivery/${order.deliveryId}`)).body;
    expect(conv.pairing).toBe('CUSTOMER_DRIVER');
    // driver1 can send
    expect((await post(driver1.cookies, `conversations/${conv.id}/messages`, { body: 'On my way' })).status).toBe(201);
    // reassign to driver2
    const driver2 = await makeDriver();
    expect((await post(adminCookies, `admin/deliveries/${order.deliveryId}/reassign`, { driverProfileId: driver2.driverProfileId, vehicleId: driver2.vehicleId, reason: 'swap' })).status).toBe(201);
    // MDF-1328: driver1 is off the job — no READ, no SEND. Not the customer's
    // personal conversation to keep watching once reassigned off the delivery.
    expect((await get(driver1.cookies, `conversations/${conv.id}`)).status).toBe(404);
    expect((await post(driver1.cookies, `conversations/${conv.id}/messages`, { body: 'still here?' })).status).toBe(403);
    // driver2 (current) can read and send
    expect((await get(driver2.cookies, `conversations/${conv.id}`)).status).toBe(200);
    expect((await post(driver2.cookies, `conversations/${conv.id}/messages`, { body: 'I took over' })).status).toBe(201);
  });

  it('MDF-1838: after a reassignment the replaced driver is not alerted about new messages', async () => {
    const vendor = await makeVendor();
    const order = await makeDeliveryOrder(vendor);
    const driver1 = await makeDriver();
    await assign(order.deliveryId, driver1);
    const conv = (await post(order.customerCookies, `conversations/delivery/${order.deliveryId}`)).body;
    const driver2 = await makeDriver();
    expect((await post(adminCookies, `admin/deliveries/${order.deliveryId}/reassign`, { driverProfileId: driver2.driverProfileId, vehicleId: driver2.vehicleId, reason: 'swap' })).status).toBe(201);
    const alertsFor = (userId: string) => ctx.prisma.notification.count({ where: { event: 'MESSAGE_RECEIVED', recipients: { some: { userId } } } });
    expect((await post(driver2.cookies, `driver/jobs/${order.deliveryId}/accept`)).status).toBe(201);
    const before = await alertsFor(driver1.userId);

    expect((await post(order.customerCookies, `conversations/${conv.id}/messages`, { body: 'Where are you?' })).status).toBe(201);

    expect(await alertsFor(driver1.userId)).toBe(before);
    expect(await alertsFor(driver2.userId)).toBe(1);
  });

  it('vendor↔driver pickup thread is not visible to the customer', async () => {
    const vendor = await makeVendor();
    const order = await makeDeliveryOrder(vendor);
    const driver = await makeDriver();
    await assign(order.deliveryId, driver);
    const vd = (await post(vendor.vendorCookies, `conversations/delivery/${order.deliveryId}`)).body;
    expect(vd.pairing).toBe('VENDOR_DRIVER');
    await post(vendor.vendorCookies, `conversations/${vd.id}/messages`, { body: 'Order ready at counter 3' });
    // the customer must NOT be able to read the vendor↔driver thread
    expect((await get(order.customerCookies, `conversations/${vd.id}`)).status).toBe(404);
  });
});

describe('delivery thread close/reopen after a driver is replaced', () => {
  /** Opens the delivery thread AS the first driver, so that driver is its creator; then reassigns to a second driver. */
  async function replacedDriverOpenedThread() {
    const vendor = await makeVendor();
    const order = await makeDeliveryOrder(vendor);
    const driver1 = await makeDriver();
    await assign(order.deliveryId, driver1);
    const conv = (await post(driver1.cookies, `conversations/delivery/${order.deliveryId}`)).body;
    expect(conv.pairing).toBe('CUSTOMER_DRIVER');
    const driver2 = await makeDriver();
    expect((await post(adminCookies, `admin/deliveries/${order.deliveryId}/reassign`, { driverProfileId: driver2.driverProfileId, vehicleId: driver2.vehicleId, reason: 'swap' })).status).toBe(201);
    return { conv, order, driver1, driver2 };
  }

  it('a replaced driver who opened the delivery thread is refused CLOSE', async () => {
    const { conv, driver1 } = await replacedDriverOpenedThread();
    expect((await post(driver1.cookies, `conversations/${conv.id}/close`, {})).status).toBe(403);
  });

  it('the current driver on a delivery CAN close a thread a replaced driver opened', async () => {
    const { conv, driver2 } = await replacedDriverOpenedThread();
    expect((await post(driver2.cookies, `conversations/${conv.id}/close`, {})).status).toBe(201);
  });

  it('a replaced driver who opened the delivery thread is refused REOPEN; the current driver can reopen a thread support closed', async () => {
    // Support closes it, so the closed state is not set by the control under test.
    // The 201 for the current driver is what makes the 403 for the replaced driver non-vacuous.
    const { conv, driver1, driver2 } = await replacedDriverOpenedThread();
    expect((await post(adminCookies, `conversations/${conv.id}/close`, {})).status).toBe(201);
    expect((await post(driver1.cookies, `conversations/${conv.id}/reopen`, {})).status).toBe(403);
    expect((await post(driver2.cookies, `conversations/${conv.id}/reopen`, {})).status).toBe(201);
  });

  it('TRAP: a customer who opened the delivery thread can still CLOSE and REOPEN it after the driver is replaced', async () => {
    const vendor = await makeVendor();
    const order = await makeDeliveryOrder(vendor);
    const driver1 = await makeDriver();
    await assign(order.deliveryId, driver1);
    const conv = (await post(order.customerCookies, `conversations/delivery/${order.deliveryId}`)).body;
    expect(conv.pairing).toBe('CUSTOMER_DRIVER');
    const driver2 = await makeDriver();
    expect((await post(adminCookies, `admin/deliveries/${order.deliveryId}/reassign`, { driverProfileId: driver2.driverProfileId, vehicleId: driver2.vehicleId, reason: 'swap' })).status).toBe(201);
    expect((await post(order.customerCookies, `conversations/${conv.id}/close`, {})).status).toBe(201);
    expect((await post(order.customerCookies, `conversations/${conv.id}/reopen`, {})).status).toBe(201);
    expect((await post(driver2.cookies, `conversations/${conv.id}/messages`, { body: 'back on' })).status).toBe(201);
  });

  it('TRAP: a customer who is ALSO a driver on the platform keeps CLOSE and REOPEN on a thread they opened as the customer', async () => {
    const vendor = await makeVendor();
    const order = await makeDeliveryOrder(vendor);
    // The customer holds the DELIVERY_DRIVER role at account level. Their DRIVER row
    // is never on their own customer thread, so the rule must not strip them.
    await ctx.prisma.userRole.upsert({
      where: { userId_roleCode: { userId: order.customerId, roleCode: 'DELIVERY_DRIVER' } },
      create: { userId: order.customerId, roleCode: 'DELIVERY_DRIVER', status: 'APPROVED', approvedAt: new Date() },
      update: { status: 'APPROVED' },
    });
    const driver1 = await makeDriver();
    await assign(order.deliveryId, driver1);
    const conv = (await post(order.customerCookies, `conversations/delivery/${order.deliveryId}`)).body;
    expect(conv.pairing).toBe('CUSTOMER_DRIVER');
    const driver2 = await makeDriver();
    expect((await post(adminCookies, `admin/deliveries/${order.deliveryId}/reassign`, { driverProfileId: driver2.driverProfileId, vehicleId: driver2.vehicleId, reason: 'swap' })).status).toBe(201);
    expect((await post(order.customerCookies, `conversations/${conv.id}/close`, {})).status).toBe(201);
    expect((await post(order.customerCookies, `conversations/${conv.id}/reopen`, {})).status).toBe(201);
  });

  it('TRAP: a vendor who opened the pickup thread can still CLOSE it after the driver is replaced', async () => {
    const vendor = await makeVendor();
    const order = await makeDeliveryOrder(vendor);
    const driver1 = await makeDriver();
    await assign(order.deliveryId, driver1);
    const vd = (await post(vendor.vendorCookies, `conversations/delivery/${order.deliveryId}`)).body;
    expect(vd.pairing).toBe('VENDOR_DRIVER');
    const driver2 = await makeDriver();
    expect((await post(adminCookies, `admin/deliveries/${order.deliveryId}/reassign`, { driverProfileId: driver2.driverProfileId, vehicleId: driver2.vehicleId, reason: 'swap' })).status).toBe(201);
    expect((await post(vendor.vendorCookies, `conversations/${vd.id}/close`, {})).status).toBe(201);
  });
});

describe('support + internal notes + close', () => {
  it('customer opens support, support joins + replies, internal note stays private, close blocks send', async () => {
    const s = uniq();
    const cust = await registerCustomer(`sup_${s}@example.bz`);
    const open = await post(cust.cookies, 'conversations/support', { subject: 'Where is my refund policy?', message: 'I have a question.' });
    expect(open.status).toBe(201);
    const convId = open.body.id;
    // super-admin has support.read + support.respond
    const list = await get(adminCookies, 'admin/support');
    expect(list.status).toBe(200);
    expect(list.body.some((c: { id: string }) => c.id === convId)).toBe(true);
    await post(adminCookies, `admin/support/${convId}/join`);
    await post(adminCookies, `admin/support/${convId}/messages`, { body: 'Happy to help!' });
    await post(adminCookies, `admin/support/${convId}/notes`, { body: 'INTERNAL: check tier-2 policy' });
    // customer sees the support reply but NOT the internal note
    const custView = await get(cust.cookies, `conversations/${convId}`);
    const bodies = custView.body.messages.map((m: { body: string }) => m.body);
    expect(bodies).toContain('Happy to help!');
    expect(custView.body.messages.some((m: { type: string }) => m.type === 'INTERNAL_NOTE')).toBe(false);
    expect(bodies.some((b: string) => b.includes('INTERNAL'))).toBe(false);
    // admin view DOES include the internal note
    const adminView = await get(adminCookies, `admin/support/${convId}`);
    expect(adminView.body.messages.some((m: { type: string }) => m.type === 'INTERNAL_NOTE')).toBe(true);
    // Snapshot the newest existing row for this user BEFORE close(), so the
    // assertion below can prove close() created a row (id greater than the
    // snapshot) rather than merely that a matching row exists somewhere in
    // this user's history (BMPL-237). Relies on NotificationRecipient.id
    // (cuid()) sorting in creation order — see workflows.integration.spec.ts
    // for why that holds.
    const before = await ctx.prisma.notificationRecipient.findFirst({
      where: { userId: cust.userId },
      orderBy: { id: 'desc' },
    });
    const sinceId = before?.id ?? '';

    // close → customer can no longer send
    await post(adminCookies, `admin/support/${convId}/close`);
    expect((await post(cust.cookies, `conversations/${convId}/messages`, { body: 'one more' })).status).toBe(403);
    // The 403 above only proves send is blocked — it was already correct
    // before BMPL-231. close() audited the closure but never told the other
    // participant, unlike sendMessage()'s notifyOthers() for every real
    // message. Assert the customer was actually notified, not just that the
    // thread is now closed — and assert it is NEW, not merely a match.
    const row = await ctx.prisma.notificationRecipient.findFirstOrThrow({
      where: { userId: cust.userId, notification: { event: 'CONVERSATION_CLOSED' }, id: { gt: sinceId } },
      include: { notification: true },
      orderBy: { id: 'asc' },
    });
    expect(row.notification.title).toBe('Conversation closed');
  });

  it('support endpoints require the support permission', async () => {
    const noPerm = await seedLimitedAdmin(ctx.prisma, `nosup_${uniq()}@example.bz`, ['orders.read']);
    const npCookies = await login(noPerm.email, noPerm.password);
    expect((await get(npCookies, 'admin/support')).status).toBe(403);
  });
});

describe('attachments + security invariants', () => {
  it('private attachment upload + view; foreign-namespace key rejected', async () => {
    const vendor = await makeVendor();
    const order = await makeDeliveryOrder(vendor);
    const conv = (await post(order.customerCookies, `conversations/vendor-order/${order.vendorOrderId}`)).body;
    // invalid MIME at presign
    expect((await post(order.customerCookies, 'conversations/attachments/presign', { fileName: 'x.exe', contentType: 'application/x-msdownload', sizeBytes: 10 })).status).toBe(400);
    // valid presign → PUT → send
    const presign = await post(order.customerCookies, 'conversations/attachments/presign', { fileName: 'issue.jpg', contentType: 'image/jpeg', sizeBytes: 4 });
    expect(presign.status).toBe(201);
    expect(await putToPresigned(presign.body.uploadUrl, Buffer.from([0xff, 0xd8, 0xff, 0xd9]), 'image/jpeg')).toBe(200);
    const sent = await post(order.customerCookies, `conversations/${conv.id}/messages`, { body: 'See photo', attachmentKeys: [presign.body.key] });
    expect(sent.status).toBe(201);
    const withAtt = sent.body.messages.find((m: { attachments: unknown[] }) => m.attachments.length > 0);
    expect(withAtt.attachments[0].url).toBeTruthy();
    // referencing another user's namespace is rejected
    expect((await post(vendor.vendorCookies, `conversations/${conv.id}/messages`, { body: 'x', attachmentKeys: [presign.body.key] })).status).toBe(400);
  });

  it('a photo with no caption is a complete message; an empty body with no attachment is still rejected', async () => {
    const vendor = await makeVendor();
    const order = await makeDeliveryOrder(vendor);
    const conv = (await post(order.customerCookies, `conversations/vendor-order/${order.vendorOrderId}`)).body;
    const presign = await post(order.customerCookies, 'conversations/attachments/presign', { fileName: 'issue.jpg', contentType: 'image/jpeg', sizeBytes: 4 });
    expect(await putToPresigned(presign.body.uploadUrl, Buffer.from([0xff, 0xd8, 0xff, 0xd9]), 'image/jpeg')).toBe(200);
    // Web's Composer deliberately allows this (no typed text, a file attached) —
    // the server must not disagree with its own client and bounce it.
    const sent = await post(order.customerCookies, `conversations/${conv.id}/messages`, { body: '', attachmentKeys: [presign.body.key] });
    expect(sent.status).toBe(201);
    const withAtt = sent.body.messages.find((m: { attachments: unknown[] }) => m.attachments.length > 0);
    expect(withAtt.body).toBe('');
    expect(withAtt.attachments[0].url).toBeTruthy();
    // No text AND no attachment is still refused, same message as before.
    const empty = await post(order.customerCookies, `conversations/${conv.id}/messages`, { body: '' });
    expect(empty.status).toBe(400);
  });

  it('suspended user cannot send; messaging changes no delivery/wallet state', async () => {
    const ledgerBefore = await ctx.prisma.walletLedgerEntry.count();
    const vendor = await makeVendor();
    const order = await makeDeliveryOrder(vendor);
    const driver = await makeDriver();
    await assign(order.deliveryId, driver);
    const conv = (await post(order.customerCookies, `conversations/delivery/${order.deliveryId}`)).body;
    await post(order.customerCookies, `conversations/${conv.id}/messages`, { body: 'hi' });
    // delivery status unchanged by messaging
    const d = await ctx.prisma.orderDelivery.findUniqueOrThrow({ where: { id: order.deliveryId } });
    expect(d.status).toBe('ASSIGNED');
    // no wallet movement
    expect(await ctx.prisma.walletLedgerEntry.count()).toBe(ledgerBefore);
    // suspend the customer → send denied
    await ctx.prisma.user.update({ where: { id: order.customerId }, data: { status: 'SUSPENDED' } });
    const res = await post(order.customerCookies, `conversations/${conv.id}/messages`, { body: 'blocked?' });
    expect([401, 403]).toContain(res.status);
    await ctx.prisma.user.update({ where: { id: order.customerId }, data: { status: 'ACTIVE' } });
  });
});

describe('ATT-2: a real attachment round-trips the uploader\'s filename', () => {
  const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
  const PDF = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF');

  const uploadRaw = (cookies: string[], buf: Buffer, contentType: string, fileName: string) =>
    request(ctx.server)
      .post(`/api/conversations/attachments/upload?filename=${encodeURIComponent(fileName)}`)
      .set('Cookie', cookies)
      .set('Content-Type', contentType)
      .send(buf);

  it('an image sent with no caption — the exact attachment-only shape that broke four of MSG-1\'s runs', async () => {
    const vendor = await makeVendor();
    const order = await makeDeliveryOrder(vendor);
    const conv = (await post(order.customerCookies, `conversations/vendor-order/${order.vendorOrderId}`)).body;
    // A name with a space and parentheses: proves this is the REAL uploaded
    // name, not the sanitized/truncated stem `buildKey` embeds in the
    // storage key (which would have replaced both with underscores).
    const upload = await uploadRaw(order.customerCookies, PNG, 'image/png', 'Delivery photo (front door).png');
    expect(upload.status).toBe(201);

    const sent = await post(order.customerCookies, `conversations/${conv.id}/messages`, { body: '', attachmentKeys: [upload.body.key] });
    expect(sent.status).toBe(201);
    const withAtt = sent.body.messages.find((m: { attachments: unknown[] }) => m.attachments.length > 0);
    expect(withAtt.attachments[0].fileName).toBe('Delivery photo (front door).png');

    // Not just the immediate response — the same conversation re-fetched
    // from scratch must serialize the same name, proving it is read back
    // from the persisted row, not carried only in the request/response pair.
    const reread = await get(order.customerCookies, `conversations/${conv.id}`);
    const rereadAtt = reread.body.messages.find((m: { attachments: unknown[] }) => m.attachments.length > 0);
    expect(rereadAtt.attachments[0].fileName).toBe('Delivery photo (front door).png');
  });

  it('a PDF sent WITH a caption also round-trips its filename', async () => {
    const vendor = await makeVendor();
    const order = await makeDeliveryOrder(vendor);
    const conv = (await post(order.customerCookies, `conversations/vendor-order/${order.vendorOrderId}`)).body;
    const upload = await uploadRaw(order.customerCookies, PDF, 'application/pdf', 'Invoice 2026-11.pdf');
    expect(upload.status).toBe(201);

    const sent = await post(order.customerCookies, `conversations/${conv.id}/messages`, { body: 'Here is the invoice', attachmentKeys: [upload.body.key] });
    expect(sent.status).toBe(201);
    const withAtt = sent.body.messages.find((m: { attachments: unknown[] }) => m.attachments.length > 0);
    expect(withAtt.attachments[0].fileName).toBe('Invoice 2026-11.pdf');
  });

  it('the deprecated presign path still leaves fileName null — no regression, nothing invented', async () => {
    const vendor = await makeVendor();
    const order = await makeDeliveryOrder(vendor);
    const conv = (await post(order.customerCookies, `conversations/vendor-order/${order.vendorOrderId}`)).body;
    const presign = await post(order.customerCookies, 'conversations/attachments/presign', { fileName: 'issue.jpg', contentType: 'image/jpeg', sizeBytes: 4 });
    expect(await putToPresigned(presign.body.uploadUrl, Buffer.from([0xff, 0xd8, 0xff, 0xd9]), 'image/jpeg')).toBe(200);
    const sent = await post(order.customerCookies, `conversations/${conv.id}/messages`, { body: '', attachmentKeys: [presign.body.key] });
    const withAtt = sent.body.messages.find((m: { attachments: unknown[] }) => m.attachments.length > 0);
    expect(withAtt.attachments[0].fileName).toBeNull();
  });
});

async function makeListing(): Promise<{ listingId: string; ownerUserId: string; ownerCookies: string[] }> {
  const s = uniq();
  const { userId: ownerUserId, cookies: ownerCookies } = await registerCustomer(`req7own_${s}@example.bz`);
  await ctx.prisma.userRole.upsert({
    where: { userId_roleCode: { userId: ownerUserId, roleCode: 'PROPERTY_OWNER' } },
    create: { userId: ownerUserId, roleCode: 'PROPERTY_OWNER', status: 'APPROVED', approvedAt: new Date() },
    update: { status: 'APPROVED' },
  });
  const owner = await ctx.prisma.propertyOwnerProfile.create({ data: { userId: ownerUserId, legalName: `Owner ${s}` } });
  const listing = await ctx.prisma.propertyListing.create({
    data: { ownerProfileId: owner.id, purpose: 'FOR_SALE', propertyType: 'HOUSE', title: `House ${s}`, slug: `house-${s}`, reference: `REF-${s}`, description: 'A house', priceMinor: 100000n, status: 'PUBLISHED' },
  });
  return { listingId: listing.id, ownerUserId, ownerCookies };
}

describe('REQ7: one unresolvable conversation degrades its own row, never the whole list', () => {
  it('a broken DELIVERY row does not blank a healthy PROPERTY_ENQUIRY conversation for the same user', async () => {
    const { userId: customerId, cookies: customerCookies } = await registerCustomer(`req7_${uniq()}@example.bz`);

    // A healthy PROPERTY_ENQUIRY conversation, created the ordinary way —
    // proves Real Estate messaging itself is unaffected by this fix.
    const { listingId } = await makeListing();
    const enq = await post(customerCookies, 'property-seeker/enquiries', { listingId, message: 'Is this still available?' });
    expect(enq.status).toBe(201);

    // The precondition REQ7 names directly: a DELIVERY conversation whose
    // contextId resolves to nothing. `orderDelivery.delete*` has zero matches
    // across apps/api/src, so no product path produces this — built by hand
    // to reproduce the shape Edward's account hit.
    const orphan = await ctx.prisma.conversation.create({
      data: {
        contextType: 'DELIVERY',
        contextId: `missing-${uniq()}`,
        pairing: 'CUSTOMER_DRIVER',
        lastMessageAt: new Date(),
        createdById: customerId,
        participants: { create: { userId: customerId, role: 'CUSTOMER' } },
      },
    });

    const list = await get(customerCookies, 'conversations');
    expect(list.status).toBe(200);
    expect(Array.isArray(list.body)).toBe(true);

    const propertyRow = list.body.find((c: { contextType: string }) => c.contextType === 'PROPERTY_ENQUIRY');
    expect(propertyRow).toBeTruthy();
    expect(propertyRow.contextLabel).toContain('Inquiry');
    expect(propertyRow.degraded).toBe(false);

    const brokenRow = list.body.find((c: { id: string }) => c.id === orphan.id);
    expect(brokenRow).toBeTruthy();
    expect(brokenRow.degraded).toBe(true);
    expect(brokenRow.contextLabel).toBe('Conversation unavailable');
    expect(brokenRow.lastMessage).toBeNull();
  });

  // MDF-1708 (Edward's report): the full round trip, not just the list
  // shape — a customer inquires, the agent (listing owner) replies, and the
  // customer must still be able to list, open, and reply, with an unrelated
  // broken DELIVERY row sitting in their list the whole time. Covers both
  // participants and both reads (list + detail), from fresh logins, so a
  // regression in either direction (either side's read, or dedup across
  // sessions) would fail this test, not just the list's shape.
  it('a property inquiry survives list + open + reply on both sides, with a broken DELIVERY row in the customer list throughout', async () => {
    const customerEmail = `req7e2e_${uniq()}@example.bz`;
    const { userId: customerId, cookies: customerCookies } = await registerCustomer(customerEmail);
    const { listingId, ownerCookies } = await makeListing();

    const enq = await post(customerCookies, 'property-seeker/enquiries', { listingId, message: 'Is this still available?' });
    expect(enq.status).toBe(201);
    const enquiryId = enq.body.id;

    // The same shape Edward's account hit: an unrelated, unresolvable
    // DELIVERY conversation sitting in the customer's own list the whole
    // time, alongside the inquiry.
    const orphan = await ctx.prisma.conversation.create({
      data: {
        contextType: 'DELIVERY',
        contextId: `missing-${uniq()}`,
        pairing: 'CUSTOMER_DRIVER',
        lastMessageAt: new Date(),
        createdById: customerId,
        participants: { create: { userId: customerId, role: 'CUSTOMER' } },
      },
    });

    // The agent (listing owner) replies through the dedicated endpoint.
    expect((await post(ownerCookies, `property-owner/enquiries/${enquiryId}/reply`, { message: 'Yes, still available!' })).status).toBe(201);

    // Customer returns to Messages: the list must still load (200), carry
    // the agent's reply, and degrade the unrelated broken row rather than
    // failing the whole response.
    const freshCustomerCookies = await login(customerEmail, 'CustomerPass123');
    const list1 = await get(freshCustomerCookies, 'conversations');
    expect(list1.status).toBe(200);
    const propertyRow = list1.body.find((c: { contextType: string }) => c.contextType === 'PROPERTY_ENQUIRY');
    expect(propertyRow).toBeTruthy();
    expect(propertyRow.degraded).toBe(false);
    expect(propertyRow.lastMessage.preview).toBe('Yes, still available!');
    expect(list1.body.find((c: { id: string }) => c.id === orphan.id)?.degraded).toBe(true);

    // Customer opens the conversation directly and sees the reply.
    const detail1 = await get(freshCustomerCookies, `conversations/${propertyRow.id}`);
    expect(detail1.status).toBe(200);
    expect(detail1.body.messages.some((m: { body: string }) => m.body === 'Yes, still available!')).toBe(true);

    // Customer replies back.
    expect((await post(freshCustomerCookies, `conversations/${propertyRow.id}/messages`, { body: 'Great, can I view it this weekend?' })).status).toBe(201);

    // The agent sees the customer's reply too, from their own fresh list and detail view.
    const listerList = await get(ownerCookies, 'conversations');
    expect(listerList.status).toBe(200);
    const listerRow = listerList.body.find((c: { contextType: string }) => c.contextType === 'PROPERTY_ENQUIRY');
    expect(listerRow).toBeTruthy();
    expect(listerRow.lastMessage.preview).toBe('Great, can I view it this weekend?');
    const listerDetail = await get(ownerCookies, `conversations/${propertyRow.id}`);
    expect(listerDetail.status).toBe(200);
    expect(listerDetail.body.messages.some((m: { body: string }) => m.body === 'Great, can I view it this weekend?')).toBe(true);
  });

  // The second context the client named alongside PROPERTY_ENQUIRY. The fix
  // itself is context-agnostic — this exists so both named contexts are
  // covered by a real test, not by an argument that the mechanism is uniform.
  async function makeJobEmployer(): Promise<{ cookies: string[] }> {
    const s = uniq();
    const { userId, cookies } = await registerCustomer(`req7emp_${s}@example.bz`);
    await ctx.prisma.userRole.create({ data: { userId, roleCode: 'EMPLOYER', status: 'APPROVED', approvedAt: new Date() } });
    const prof = await request(ctx.server).put('/api/employer/profile').set('Cookie', cookies).send({ companyName: `Acme ${s}`, contactEmail: `hr${s}@acme.bz` });
    expect(prof.status).toBe(200);
    return { cookies };
  }
  async function publishJobForReq7(emp: { cookies: string[] }): Promise<{ jobId: string; questionId: string }> {
    const create = await post(emp.cookies, 'employer/jobs', { title: `Engineer ${uniq()}`, employmentType: 'FULL_TIME', description: 'Build things. '.repeat(5), workArrangement: 'ONSITE', district: 'BELIZE' });
    expect(create.status).toBe(201);
    const jobId = create.body.id;
    const q = await post(emp.cookies, `employer/jobs/${jobId}/questions`, { prompt: 'Why you?', type: 'SHORT_TEXT', required: true });
    expect(q.status).toBe(201);
    const questionId = q.body.questions[0].id;
    expect((await post(emp.cookies, `employer/jobs/${jobId}/submit`)).body.status).toBe('SUBMITTED');
    expect((await post(adminCookies, `admin/jobs/${jobId}/moderate`, { action: 'APPROVE' })).status).toBe(201);
    return { jobId, questionId };
  }
  async function makeSeekerWithResumeForReq7(): Promise<{ cookies: string[]; userId: string; resumeId: string }> {
    const s = uniq();
    const { userId, cookies } = await registerCustomer(`req7seek_${s}@example.bz`);
    await request(ctx.server).put('/api/job-seeker/profile').set('Cookie', cookies).send({ preferredName: `Seeker ${s}` });
    const pdf = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF');
    const pre = await post(cookies, 'job-seeker/resumes/presign', { fileName: 'cv.pdf', contentType: 'application/pdf', sizeBytes: pdf.length });
    expect(pre.status).toBe(201);
    expect(await putToPresigned(pre.body.uploadUrl, pdf, 'application/pdf')).toBe(200);
    const conf = await post(cookies, 'job-seeker/resumes', { storageKey: pre.body.key, label: 'My CV' });
    expect(conf.status).toBe(201);
    return { userId, cookies, resumeId: conf.body.resumes[0].id };
  }

  it('a broken DELIVERY row does not blank a healthy JOB_APPLICATION conversation for the same user', async () => {
    const emp = await makeJobEmployer();
    const { jobId, questionId } = await publishJobForReq7(emp);
    const seeker = await makeSeekerWithResumeForReq7();

    // A healthy JOB_APPLICATION conversation, created the ordinary way —
    // submitting an application opens the employer↔applicant thread.
    const applied = await post(seeker.cookies, 'job-seeker/applications', { jobId, resumeId: seeker.resumeId, answers: [{ questionId, text: 'Because I fit.' }] });
    expect(applied.status).toBe(201);

    const orphan = await ctx.prisma.conversation.create({
      data: {
        contextType: 'DELIVERY',
        contextId: `missing-${uniq()}`,
        pairing: 'CUSTOMER_DRIVER',
        lastMessageAt: new Date(),
        createdById: seeker.userId,
        participants: { create: { userId: seeker.userId, role: 'CUSTOMER' } },
      },
    });

    const list = await get(seeker.cookies, 'conversations');
    expect(list.status).toBe(200);

    const jobRow = list.body.find((c: { contextType: string }) => c.contextType === 'JOB_APPLICATION');
    expect(jobRow).toBeTruthy();
    expect(jobRow.degraded).toBe(false);

    const brokenRow = list.body.find((c: { id: string }) => c.id === orphan.id);
    expect(brokenRow).toBeTruthy();
    expect(brokenRow.degraded).toBe(true);
    expect(brokenRow.contextLabel).toBe('Conversation unavailable');
    expect(brokenRow.lastMessage).toBeNull();
  });
});
