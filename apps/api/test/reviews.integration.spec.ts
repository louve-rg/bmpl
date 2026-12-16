/**
 * Reviews & Ratings (Phase 4 · M19) — integration vs real Postgres. Verified reviews
 * tied to completed transactions (product/vendor/driver), variant snapshot, eligibility
 * (delivery DELIVERED / pickup PICKED_UP), duplicate prevention, rating bounds,
 * aggregate correctness + recompute on moderation, vendor response ownership, reports,
 * helpful votes, suspended-user denial, and driver self-review prevention.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { bootApp, cookiesOf, resetDb, seedLimitedAdmin, seedRoles, seedSuperAdmin, type TestContext } from './helpers';
import { ReviewsService } from '../src/reviews/reviews.service';
import { StorageService } from '../src/storage/storage.service';

let ctx: TestContext;
let adminCookies: string[];
let adminUserId: string;
let categoryId: string;
let seq = 0;
const uniq = () => `${(seq += 1).toString(36)}${Date.now().toString(36)}`;
const FUTURE = new Date(Date.now() + 365 * 24 * 3600 * 1000);

const get = (c: string[], p: string) => request(ctx.server).get(`/api/${p}`).set('Cookie', c);
const post = (c: string[], p: string, b: object | string = {}) => request(ctx.server).post(`/api/${p}`).set('Cookie', c).send(b);
const patch = (c: string[], p: string, b: object | string = {}) => request(ctx.server).patch(`/api/${p}`).set('Cookie', c).send(b);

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

interface Seed { customerCookies: string[]; customerId: string; vendorUserId: string; vendorCookies: string[]; vendorProfileId: string; productId: string; variantId: string; orderItemId: string; vendorOrderId: string; deliveryId: string; driverProfileId: string; driverUserId: string }
/** opts.isTest builds the graph on the SIMULATION side of the boundary. Set at
 *  creation because that is the only honest way here: the product-path flip
 *  (admin test-mode) rightly refuses a vendor with opposite-side order
 *  history, which this fixture's vendor always has. */
async function seedFulfilled(method: 'DELIVERY' | 'PICKUP' = 'DELIVERY', opts: { isTest?: boolean } = {}): Promise<Seed> {
  const s = uniq();
  const vend = await register(`vend_${s}@example.bz`);
  const vendorCookies = await login(`vend_${s}@example.bz`, 'CustomerPass123');
  await ctx.prisma.userRole.create({ data: { userId: vend.userId, roleCode: 'VENDOR', status: 'APPROVED', approvedAt: new Date() } });
  const vp = await ctx.prisma.vendorProfile.create({ data: { userId: vend.userId, businessName: `Store ${s}`, slug: `store-${s}`, contactEmail: `v${s}@x.bz`, approvalStatus: 'APPROVED', storeStatus: 'OPEN', isTest: opts.isTest ?? false } });
  const product = await ctx.prisma.product.create({
    data: {
      vendorProfileId: vp.id, categoryId, title: `Body Lotion ${s}`, slug: `p-${s}`, sku: `SKU-${s}`, status: 'PUBLISHED', priceMinor: 1000n, currency: 'BZD',
      options: { create: { name: 'Fragrance', values: { create: [{ value: 'Perfect in Pink' }] } } },
    },
    include: { options: { include: { values: true } } },
  });
  const variant = await ctx.prisma.productVariant.create({ data: { productId: product.id, displayName: 'Perfect in Pink', sku: `V-${s}`, optionValues: { create: { productOptionValueId: product.options[0]!.values[0]!.id } } } });
  const drv = await register(`drv_${s}@example.bz`);
  const dp = await ctx.prisma.driverProfile.create({ data: { userId: drv.userId, legalName: 'D', displayName: `Drv${s}`, phone: '+501', homeDistrict: 'BELIZE', licenceNumber: `DL${s}`, licenceExpiry: FUTURE, vehicleOwnership: 'OWNED', isTest: opts.isTest ?? false } });
  const cust = await register(`cust_${s}@example.bz`);
  const num = `ORD-${s}`;
  const order = await ctx.prisma.order.create({
    data: {
      orderNumber: num, userId: cust.userId, status: 'PENDING', itemCount: 1, subtotalMinor: 1000n, deliveryFeeMinor: method === 'DELIVERY' ? 500n : 0n, totalMinor: method === 'DELIVERY' ? 1500n : 1000n,
      vendorOrders: {
        create: {
          orderNumber: `${num}-1`, vendorProfileId: vp.id, deliveryMethod: method, itemCount: 1, subtotalMinor: 1000n,
          status: method === 'PICKUP' ? 'PICKED_UP' : 'PENDING',
          ...(method === 'PICKUP' ? { pickedUpAt: new Date() } : {}),
          items: { create: { productId: product.id, variantId: variant.id, productTitle: `Body Lotion ${s}`, variantTitle: 'Perfect in Pink', sku: variant.sku, unitPriceMinor: 1000n, quantity: 1, subtotalMinor: 1000n } },
          ...(method === 'DELIVERY' ? { delivery: { create: { status: 'DELIVERED', feeMinor: 500n, deliveredAt: new Date(), assignedDriverProfileId: dp.id } } } : {}),
        },
      },
    },
    include: { vendorOrders: { include: { items: true, delivery: true } } },
  });
  const vo = order.vendorOrders[0]!;
  return { customerCookies: cust.cookies, customerId: cust.userId, vendorUserId: vend.userId, vendorCookies, vendorProfileId: vp.id, productId: product.id, variantId: variant.id, orderItemId: vo.items[0]!.id, vendorOrderId: vo.id, deliveryId: vo.delivery?.id ?? '', driverProfileId: dp.id, driverUserId: drv.userId };
}

beforeAll(async () => {
  ctx = await bootApp();
  await resetDb(ctx.prisma);
  await seedRoles(ctx.prisma);
  const admin = await seedSuperAdmin(ctx.prisma);
  adminCookies = await login(admin.email, admin.password);
  adminUserId = admin.id;
  categoryId = (await post(adminCookies, 'admin/categories', { name: `Cat ${uniq()}` })).body.id;
});
afterAll(async () => {
  await ctx.app.close();
});

describe('verified reviews + eligibility', () => {
  it('customer reviews a delivered product; variant snapshot preserved; aggregate updates', async () => {
    const o = await seedFulfilled('DELIVERY');
    const res = await post(o.customerCookies, 'reviews', { subjectType: 'PRODUCT', contextId: o.orderItemId, rating: 5, title: 'Great', body: 'Loved the Perfect in Pink scent.' });
    expect(res.status).toBe(201);
    expect(res.body.rating).toBe(5);
    expect(res.body.variantName).toBe('Perfect in Pink'); // exact variant preserved
    expect(res.body.verifiedPurchase).toBe(true);
    // aggregate cached on the product + exposed publicly
    const prod = await ctx.prisma.product.findUniqueOrThrow({ where: { id: o.productId } });
    expect(prod.ratingCount).toBe(1);
    expect(prod.ratingAverage).toBe(5);
    const pub = await get([], `marketplace/reviews/PRODUCT/${o.productId}`);
    expect(pub.status).toBe(200);
    expect(pub.body.aggregate).toMatchObject({ average: 5, count: 1 });
    expect(pub.body.reviews[0].variantName).toBe('Perfect in Pink');
  });

  it('vendor + driver reviews for a completed order; driver self-review blocked', async () => {
    const o = await seedFulfilled('DELIVERY');
    expect((await post(o.customerCookies, 'reviews', { subjectType: 'VENDOR', contextId: o.vendorOrderId, rating: 4, body: 'Good store' })).status).toBe(201);
    expect((await post(o.customerCookies, 'reviews', { subjectType: 'DRIVER', contextId: o.deliveryId, rating: 5, body: 'Fast driver' })).status).toBe(201);
    // driver cannot review themselves
    const driverCookies = await login((await ctx.prisma.user.findUniqueOrThrow({ where: { id: o.driverUserId } })).email, 'CustomerPass123');
    expect((await post(driverCookies, 'reviews', { subjectType: 'DRIVER', contextId: o.deliveryId, rating: 5, body: 'self' })).status).toBeGreaterThanOrEqual(400);
    // driver rating aggregate cached
    expect((await ctx.prisma.driverProfile.findUniqueOrThrow({ where: { id: o.driverProfileId } })).ratingCount).toBe(1);
  });

  it('pickup product is reviewable only after PICKED_UP', async () => {
    const o = await seedFulfilled('PICKUP');
    expect((await post(o.customerCookies, 'reviews', { subjectType: 'PRODUCT', contextId: o.orderItemId, rating: 4, body: 'Nice' })).status).toBe(201);
  });

  it('rejects incomplete orders, cross-customer access, duplicates, and bad ratings', async () => {
    const o = await seedFulfilled('DELIVERY');
    // not fulfilled → 403
    await ctx.prisma.orderDelivery.update({ where: { id: o.deliveryId }, data: { status: 'IN_TRANSIT' } });
    expect((await post(o.customerCookies, 'reviews', { subjectType: 'PRODUCT', contextId: o.orderItemId, rating: 5, body: 'x' })).status).toBe(403);
    await ctx.prisma.orderDelivery.update({ where: { id: o.deliveryId }, data: { status: 'DELIVERED' } });
    // cross-customer → 404
    const other = await register(`other_${uniq()}@example.bz`);
    expect((await post(other.cookies, 'reviews', { subjectType: 'PRODUCT', contextId: o.orderItemId, rating: 5, body: 'x' })).status).toBe(404);
    // valid, then duplicate → 400
    expect((await post(o.customerCookies, 'reviews', { subjectType: 'PRODUCT', contextId: o.orderItemId, rating: 5, body: 'first' })).status).toBe(201);
    expect((await post(o.customerCookies, 'reviews', { subjectType: 'PRODUCT', contextId: o.orderItemId, rating: 4, body: 'again' })).status).toBe(400);
    // rating bounds (0 and 6) → validation 400
    const o2 = await seedFulfilled('DELIVERY');
    expect((await post(o2.customerCookies, 'reviews', { subjectType: 'PRODUCT', contextId: o2.orderItemId, rating: 6, body: 'x' })).status).toBe(400);
    expect((await post(o2.customerCookies, 'reviews', { subjectType: 'PRODUCT', contextId: o2.orderItemId, rating: 0, body: 'x' })).status).toBe(400);
  });

  it('suspended users cannot review', async () => {
    const o = await seedFulfilled('DELIVERY');
    await ctx.prisma.user.update({ where: { id: o.customerId }, data: { status: 'SUSPENDED' } });
    const res = await post(o.customerCookies, 'reviews', { subjectType: 'PRODUCT', contextId: o.orderItemId, rating: 5, body: 'x' });
    expect([401, 403]).toContain(res.status);
    await ctx.prisma.user.update({ where: { id: o.customerId }, data: { status: 'ACTIVE' } });
  });
});

describe('aggregates, responses, moderation, reports, helpful', () => {
  it('aggregate is correct across multiple reviews and recomputes on moderation', async () => {
    // two customers review the same product 5 + 3
    const a = await seedFulfilled('DELIVERY');
    // second buyer of the same product
    const s = uniq();
    const buyer2 = await register(`b2_${s}@example.bz`);
    const num = `ORD2-${s}`;
    const order2 = await ctx.prisma.order.create({
      data: { orderNumber: num, userId: buyer2.userId, status: 'PENDING', itemCount: 1, subtotalMinor: 1000n, deliveryFeeMinor: 500n, totalMinor: 1500n,
        vendorOrders: { create: { orderNumber: `${num}-1`, vendorProfileId: a.vendorProfileId, deliveryMethod: 'DELIVERY', itemCount: 1, subtotalMinor: 1000n, items: { create: { productId: a.productId, variantId: a.variantId, productTitle: 'x', variantTitle: 'Perfect in Pink', sku: 'v', unitPriceMinor: 1000n, quantity: 1, subtotalMinor: 1000n } }, delivery: { create: { status: 'DELIVERED', feeMinor: 500n, deliveredAt: new Date() } } } } },
      include: { vendorOrders: { include: { items: true } } } });
    const item2 = order2.vendorOrders[0]!.items[0]!.id;
    const r1 = await post(a.customerCookies, 'reviews', { subjectType: 'PRODUCT', contextId: a.orderItemId, rating: 5, body: 'excellent' });
    await post(buyer2.cookies, 'reviews', { subjectType: 'PRODUCT', contextId: item2, rating: 3, body: 'ok' });
    let prod = await ctx.prisma.product.findUniqueOrThrow({ where: { id: a.productId } });
    expect(prod.ratingCount).toBe(2);
    expect(prod.ratingAverage).toBe(4); // (5+3)/2
    const pub = await get([], `marketplace/reviews/PRODUCT/${a.productId}`);
    expect(pub.body.aggregate.distribution).toMatchObject({ 5: 1, 3: 1 });

    // admin hides the 5-star → aggregate recomputes to 3
    expect((await post(adminCookies, `admin/reviews/${r1.body.id}/moderate`, { action: 'HIDE', reason: 'test' })).status).toBe(201);
    prod = await ctx.prisma.product.findUniqueOrThrow({ where: { id: a.productId } });
    expect(prod.ratingCount).toBe(1);
    expect(prod.ratingAverage).toBe(3);
    // hidden review not in public list
    const pub2 = await get([], `marketplace/reviews/PRODUCT/${a.productId}`);
    expect(pub2.body.reviews.some((x: { id: string }) => x.id === r1.body.id)).toBe(false);
  });

  it('vendor responds only to reviews of its own store; reports + helpful votes work', async () => {
    const o = await seedFulfilled('DELIVERY');
    const rev = await post(o.customerCookies, 'reviews', { subjectType: 'PRODUCT', contextId: o.orderItemId, rating: 4, body: 'nice' });
    const reviewId = rev.body.id;
    // owning vendor responds
    expect((await post(o.vendorCookies, `vendor/reviews/${reviewId}/response`, { body: 'Thanks for your feedback!' })).status).toBe(201);
    // a DIFFERENT vendor cannot respond
    const other = await seedFulfilled('DELIVERY');
    expect((await post(other.vendorCookies, `vendor/reviews/${reviewId}/response`, { body: 'hijack' })).status).toBe(403);
    // response visible publicly
    const pub = await get([], `marketplace/reviews/PRODUCT/${o.productId}`);
    expect(pub.body.reviews.find((x: { id: string }) => x.id === reviewId)?.response?.body).toBe('Thanks for your feedback!');
    // helpful vote toggle
    expect((await post(other.customerCookies, `reviews/${reviewId}/helpful`)).body.helpful).toBe(true);
    expect((await post(other.customerCookies, `reviews/${reviewId}/helpful`)).body.helpful).toBe(false);
    // report → admin sees it; admin permission required
    expect((await post(other.customerCookies, `reviews/${reviewId}/report`, { reason: 'SPAM' })).status).toBe(201);
    const reports = await get(adminCookies, 'admin/reviews/reports');
    expect(reports.body.some((r: { reviewId: string }) => r.reviewId === reviewId)).toBe(true);
    // a customer cannot access admin moderation
    expect((await get(o.customerCookies, 'admin/reviews')).status).toBe(403);
  });

  it('exposes review-eligible contexts for the customer', async () => {
    const o = await seedFulfilled('DELIVERY');
    const eligible = await get(o.customerCookies, 'reviews/eligible');
    expect(eligible.status).toBe(200);
    const types = eligible.body.map((e: { subjectType: string }) => e.subjectType);
    expect(types).toEqual(expect.arrayContaining(['PRODUCT', 'VENDOR', 'DRIVER']));
    // after reviewing the product, it drops from eligible
    await post(o.customerCookies, 'reviews', { subjectType: 'PRODUCT', contextId: o.orderItemId, rating: 5, body: 'x' });
    const after = await get(o.customerCookies, 'reviews/eligible');
    expect(after.body.some((e: { subjectType: string; contextId: string }) => e.subjectType === 'PRODUCT' && e.contextId === o.orderItemId)).toBe(false);
  });
});

// Permission-coverage sweep (MDF-758 follow-up): "a customer cannot access
// admin moderation" above proves an ordinary customer is refused, but every
// admin/reviews caller in this file used the full super-admin session --
// nothing proved an ADMIN holding some OTHER permission is refused these
// two specific gates.
describe('permission boundary: reviews.read / reviews.moderate', () => {
  it('forbids an admin WITHOUT reviews.read from listing reviews', async () => {
    const limited = await seedLimitedAdmin(ctx.prisma, `norevread_${uniq()}@example.bz`, ['users.read']);
    const limitedCookies = await login(limited.email, limited.password);
    expect((await get(limitedCookies, 'admin/reviews')).status).toBe(403);
  });

  it('succeeds for the same kind of administrator once reviews.read is granted', async () => {
    const o = await seedFulfilled('DELIVERY');
    const rev = await post(o.customerCookies, 'reviews', { subjectType: 'PRODUCT', contextId: o.orderItemId, rating: 5, body: 'solid' });
    expect(rev.status).toBe(201);
    const granted = await seedLimitedAdmin(ctx.prisma, `withrevread_${uniq()}@example.bz`, ['users.read', 'reviews.read']);
    const grantedCookies = await login(granted.email, granted.password);
    const res = await get(grantedCookies, 'admin/reviews');
    expect(res.status).toBe(200);
    expect(res.body.some((r: { id: string }) => r.id === rev.body.id)).toBe(true);
  });

  it('forbids an admin WITHOUT reviews.moderate from hiding a review', async () => {
    const o = await seedFulfilled('DELIVERY');
    const rev = await post(o.customerCookies, 'reviews', { subjectType: 'PRODUCT', contextId: o.orderItemId, rating: 5, body: 'solid' });
    const limited = await seedLimitedAdmin(ctx.prisma, `norevmod_${uniq()}@example.bz`, ['reviews.read']);
    const limitedCookies = await login(limited.email, limited.password);
    const res = await post(limitedCookies, `admin/reviews/${rev.body.id}/moderate`, { action: 'HIDE', reason: 'should not work' });
    expect(res.status).toBe(403);
    const after = await ctx.prisma.review.findUniqueOrThrow({ where: { id: rev.body.id } });
    expect(after.status).toBe('PUBLISHED');
  });

  it('succeeds for the same kind of administrator once reviews.moderate is granted', async () => {
    const o = await seedFulfilled('DELIVERY');
    const rev = await post(o.customerCookies, 'reviews', { subjectType: 'PRODUCT', contextId: o.orderItemId, rating: 5, body: 'solid' });
    const granted = await seedLimitedAdmin(ctx.prisma, `withrevmod_${uniq()}@example.bz`, ['reviews.read', 'reviews.moderate']);
    const grantedCookies = await login(granted.email, granted.password);
    const res = await post(grantedCookies, `admin/reviews/${rev.body.id}/moderate`, { action: 'HIDE', reason: 'should work' });
    expect(res.status).toBe(201);
    const after = await ctx.prisma.review.findUniqueOrThrow({ where: { id: rev.body.id } });
    expect(after.status).toBe('HIDDEN');
  });
});

describe('the simulation boundary', () => {
  it('a test-side subject answers a guessed id with an empty page, byte-identical to a subject that does not exist', async () => {
    const live = await seedFulfilled('DELIVERY');
    const sim = await seedFulfilled('DELIVERY', { isTest: true });
    // Reviews genuinely exist on BOTH sides — the guard must hide content,
    // never merely coincide with its absence.
    expect((await post(live.customerCookies, 'reviews', { subjectType: 'PRODUCT', contextId: live.orderItemId, rating: 5, body: 'Real and lovely' })).status).toBe(201);
    expect((await post(sim.customerCookies, 'reviews', { subjectType: 'PRODUCT', contextId: sim.orderItemId, rating: 1, body: 'Rehearsal grumble' })).status).toBe(201);
    expect((await post(sim.customerCookies, 'reviews', { subjectType: 'VENDOR', contextId: sim.vendorOrderId, rating: 2, body: 'Rehearsal store' })).status).toBe(201);
    expect((await post(sim.customerCookies, 'reviews', { subjectType: 'DRIVER', contextId: sim.deliveryId, rating: 3, body: 'Rehearsal driver' })).status).toBe(201);
    expect(await ctx.prisma.review.count({ where: { subjectId: { in: [sim.productId, sim.vendorProfileId, sim.driverProfileId] }, status: 'PUBLISHED' } })).toBe(3);

    // The live side still serves normally.
    const livePub = await get([], `marketplace/reviews/PRODUCT/${live.productId}`);
    expect(livePub.status).toBe(200);
    expect(livePub.body.total).toBe(1);

    // Every test-side subject type answers exactly like nothing: same status,
    // same body, no exists/doesn't distinction for an enumerator to read.
    const unknown = await get([], `marketplace/reviews/PRODUCT/nonexistent-${uniq()}`);
    expect(unknown.status).toBe(200);
    expect(unknown.body.total).toBe(0);
    expect(unknown.body.reviews).toEqual([]);
    for (const [type, id] of [
      ['PRODUCT', sim.productId],
      ['VENDOR', sim.vendorProfileId],
      ['DRIVER', sim.driverProfileId],
    ] as const) {
      const r = await get([], `marketplace/reviews/${type}/${id}`);
      expect(r.status).toBe(200);
      expect(r.body).toEqual(unknown.body);
    }
  });
});

/**
 * Notification event codes (BMPL-149): a new review and a seller's response to
 * it both used to reuse the marketplace's PRODUCT_MODERATED. The protected
 * state is the stored `event` column, asserted directly.
 */
describe('notification event codes are review-specific, not PRODUCT_MODERATED (BMPL-149)', () => {
  it('a new review tells the seller, and a response tells the reviewer, each with its own event', async () => {
    const o = await seedFulfilled('PICKUP');
    const created = await post(o.customerCookies, 'reviews', { subjectType: 'VENDOR', contextId: o.vendorOrderId, rating: 4, body: 'Good store' });
    expect(created.status).toBe(201);
    const vendorRow = await ctx.prisma.notificationRecipient.findFirstOrThrow({
      where: { userId: o.vendorUserId },
      include: { notification: true },
      orderBy: { id: 'desc' },
    });
    expect(vendorRow.notification.event).toBe('REVIEW_RECEIVED');

    const reviewId = created.body.id;
    expect((await post(o.vendorCookies, `vendor/reviews/${reviewId}/response`, { body: 'Thanks for your feedback!' })).status).toBe(201);
    const reviewerRow = await ctx.prisma.notificationRecipient.findFirstOrThrow({
      where: { userId: o.customerId },
      include: { notification: true },
      orderBy: { id: 'desc' },
    });
    expect(reviewerRow.notification.event).toBe('REVIEW_RESPONSE_RECEIVED');
  });

  it('a reported review tells admins under its own event, not the settlement-failure code (BMPL-214)', async () => {
    const o = await seedFulfilled('PICKUP');
    const created = await post(o.customerCookies, 'reviews', { subjectType: 'VENDOR', contextId: o.vendorOrderId, rating: 2, body: 'Not great' });
    expect(created.status).toBe(201);
    const other = await register(`reporter_${uniq()}@example.bz`);
    expect((await post(other.cookies, `reviews/${created.body.id}/report`, { reason: 'SPAM' })).status).toBe(201);
    const adminRow = await ctx.prisma.notificationRecipient.findFirstOrThrow({
      where: { userId: adminUserId },
      include: { notification: true },
      orderBy: { id: 'desc' },
    });
    expect(adminRow.notification.event).toBe('REVIEW_REPORTED');
  });
});

describe('ROLE-AUTHZ-VERDICT: review interactions only on published reviews', () => {
  it('no response or helpful vote on a hidden review; no helpful vote on your own review', async () => {
    const o = await seedFulfilled('DELIVERY');
    const other = await seedFulfilled('DELIVERY');
    const rev = await post(o.customerCookies, 'reviews', { subjectType: 'PRODUCT', contextId: o.orderItemId, rating: 4, body: 'nice' });
    const reviewId = rev.body.id;
    expect((await post(o.customerCookies, `reviews/${reviewId}/helpful`)).status).toBe(400); // own review
    expect((await post(adminCookies, `admin/reviews/${reviewId}/moderate`, { action: 'HIDE', reason: 'test' })).status).toBe(201);
    expect((await post(o.vendorCookies, `vendor/reviews/${reviewId}/response`, { body: 'reply to hidden' })).status).toBe(400);
    expect((await post(other.customerCookies, `reviews/${reviewId}/helpful`)).status).toBe(404);
    expect((await post(adminCookies, `admin/reviews/${reviewId}/moderate`, { action: 'UNHIDE' })).status).toBe(201);
    expect((await post(o.vendorCookies, `vendor/reviews/${reviewId}/response`, { body: 'thanks' })).status).toBe(201);
    expect((await post(other.customerCookies, `reviews/${reviewId}/helpful`)).body.helpful).toBe(true);
  });
});

/**
 * REVIEW-MEDIA-UPLOAD — the review-photo journey was blocked on one missing
 * route: presign existed but the browser PUT to the presigned URL fails
 * ("Load failed" / "Failed to fetch" — the storage bucket has no CORS for the
 * custom domain). `media/upload` mirrors the server-side raw-bytes pattern
 * already used by messaging attachments and vendor logo/banner uploads: the
 * key it mints must survive `resolveMedia` (the EXACT same validator every
 * other review-media path already uses) unchanged, or the two halves are not
 * actually joined.
 */
describe('REVIEW-MEDIA-UPLOAD: server-side review-photo upload', () => {
  const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9]);

  const uploadRaw = (cookies: string[], buf: Buffer, contentType: string, fileName = 'photo.jpg') =>
    request(ctx.server)
      .post(`/api/reviews/media/upload?filename=${encodeURIComponent(fileName)}`)
      .set('Cookie', cookies)
      .set('Content-Type', contentType)
      .send(buf);

  it('a real JPEG uploads, and the minted key survives the real review-create path (resolveMedia unchanged)', async () => {
    const o = await seedFulfilled('DELIVERY');
    const upload = await uploadRaw(o.customerCookies, JPEG, 'image/jpeg');
    expect(upload.status).toBe(201);
    expect(typeof upload.body.key).toBe('string');

    const review = await post(o.customerCookies, 'reviews', {
      subjectType: 'PRODUCT',
      contextId: o.orderItemId,
      rating: 5,
      body: 'Photo attached, exactly as it arrived.',
      mediaKeys: [upload.body.key],
    });
    expect(review.status).toBe(201);
    expect(review.body.media).toHaveLength(1);
    expect(review.body.media[0].url).toBeTruthy();
  });

  it('rejects a key minted for another user — assertKeyInNamespace, not the content of the key', async () => {
    const o = await seedFulfilled('DELIVERY');
    const upload = await uploadRaw(o.customerCookies, JPEG, 'image/jpeg');
    expect(upload.status).toBe(201);
    const other = await register(`otherphoto_${uniq()}@example.bz`);
    const stolen = await post(other.cookies, 'reviews', {
      subjectType: 'PRODUCT',
      contextId: o.orderItemId,
      rating: 3,
      body: 'Trying to attach someone else\'s photo.',
      mediaKeys: [upload.body.key],
    });
    // Not eligible for this context anyway, but the namespace check must refuse
    // first regardless — assert it never silently attaches the stolen key.
    expect(stolen.status).toBeGreaterThanOrEqual(400);
    const persisted = await ctx.prisma.review.findMany({ where: { reviewerId: other.userId } });
    expect(persisted).toHaveLength(0);
  });

  it('sniffs the real bytes, not the declared Content-Type — a JPEG header claim over non-image bytes is refused', async () => {
    const o = await seedFulfilled('DELIVERY');
    const notActuallyAnImage = Buffer.from('this is plain text, not a JPEG, no matter what the header says');
    const upload = await uploadRaw(o.customerCookies, notActuallyAnImage, 'image/jpeg');
    expect(upload.status).toBe(400);
  });

  it('refuses an oversize upload against the real buffer length, not a self-reported size', async () => {
    const o = await seedFulfilled('DELIVERY');
    const oversize = Buffer.concat([JPEG, Buffer.alloc(8 * 1024 * 1024 + 1)]);
    const upload = await uploadRaw(o.customerCookies, oversize, 'image/jpeg');
    expect(upload.status).toBe(400);
  });

  it('the deprecated presign path is untouched — still mints a key under the same namespace', async () => {
    const o = await seedFulfilled('DELIVERY');
    const presign = await post(o.customerCookies, 'reviews/media/presign', { fileName: 'legacy.jpg', contentType: 'image/jpeg', sizeBytes: 4 });
    expect(presign.status).toBe(201);
    expect(typeof presign.body.key).toBe('string');
  });
});

/**
 * ORPHANED-STORAGE-CLEANUP — a photo uploaded via `media/upload` but never
 * attached to a review (draft abandoned, photo removed before submitting)
 * leaves bytes in the private bucket with no `ReviewMedia` row. Not a leak —
 * the bucket is private, download URLs are only signed for an existing
 * `ReviewMedia` row, and the key carries an unguessable UUID — so this is
 * wasted storage, cleaned up by `ReviewsService.sweepOrphanedMedia`.
 */
describe('ORPHANED-STORAGE-CLEANUP: sweeping review photos never attached to a review', () => {
  let reviews: ReviewsService;
  let storage: StorageService;
  beforeAll(() => {
    reviews = ctx.app.get(ReviewsService);
    storage = ctx.app.get(StorageService);
  });

  const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9]);
  const uploadRaw = (cookies: string[], fileName: string) =>
    request(ctx.server)
      .post(`/api/reviews/media/upload?filename=${encodeURIComponent(fileName)}`)
      .set('Cookie', cookies)
      .set('Content-Type', 'image/jpeg')
      .send(JPEG);

  it('deletes an orphaned object and spares one a real ReviewMedia row still owns, proven against the real bucket (not a mocked clock)', async () => {
    const o = await seedFulfilled('DELIVERY');
    const orphan = await uploadRaw(o.customerCookies, 'orphan.jpg');
    expect(orphan.status).toBe(201);
    const orphanKey = orphan.body.key as string;

    const attached = await uploadRaw(o.customerCookies, 'attached.jpg');
    expect(attached.status).toBe(201);
    const attachedKey = attached.body.key as string;
    const review = await post(o.customerCookies, 'reviews', {
      subjectType: 'PRODUCT',
      contextId: o.orderItemId,
      rating: 5,
      body: 'Keeper photo, do not sweep this one.',
      mediaKeys: [attachedKey],
    });
    expect(review.status).toBe(201);

    // Both objects are real in storage before the sweep runs.
    expect(await storage.headObject(orphanKey, 'private')).not.toBeNull();
    expect(await storage.headObject(attachedKey, 'private')).not.toBeNull();

    // olderThanHours: 0 — both uploads already happened, so the real
    // storage-side LastModified is before "now" with no clock mocking needed.
    const result = await reviews.sweepOrphanedMedia(0);
    expect(result.deleted).toContain(orphanKey);
    expect(result.deleted).not.toContain(attachedKey);

    expect(await storage.headObject(orphanKey, 'private')).toBeNull();
    expect(await storage.headObject(attachedKey, 'private')).not.toBeNull();
  });

  it('the real 24h staleness window never catches a photo that just finished uploading', async () => {
    const o = await seedFulfilled('DELIVERY');
    const fresh = await uploadRaw(o.customerCookies, 'fresh.jpg');
    expect(fresh.status).toBe(201);
    const freshKey = fresh.body.key as string;

    const result = await reviews.sweepOrphanedMedia(24); // the real production threshold
    expect(result.deleted).not.toContain(freshKey);
    expect(await storage.headObject(freshKey, 'private')).not.toBeNull();
  });

  it('with chunkSize forced to 1, an attached photo in a later chunk than an orphan still survives — the owned-key set is a UNION across chunks, not whichever chunk ran last', async () => {
    const o = await seedFulfilled('DELIVERY');

    // Crafted keys so sort order (ListObjectsV2 returns keys in ascending
    // byte order) is known regardless of the real cuid/UUID segments
    // everything else in this suite uses: '!' (0x21) sorts before any
    // digit/lowercase letter, '~' (0x7e) sorts after all of them.
    const earlyOrphanKey = `reviews/!!!chunk-test-early-orphan/orphan.jpg`;
    const lateOrphanKey = `reviews/~~~chunk-test-late-orphan/orphan.jpg`;
    await storage.putObject(earlyOrphanKey, JPEG, 'image/jpeg', 'private');
    await storage.putObject(lateOrphanKey, JPEG, 'image/jpeg', 'private');

    // The attached photo must go through the real upload + create path so
    // its ReviewMedia row is real; its cuid/UUID-based key sorts strictly
    // between the two crafted orphan keys above.
    const attached = await uploadRaw(o.customerCookies, 'attached.jpg');
    expect(attached.status).toBe(201);
    const attachedKey = attached.body.key as string;
    const review = await post(o.customerCookies, 'reviews', {
      subjectType: 'PRODUCT',
      contextId: o.orderItemId,
      rating: 4,
      body: 'Sits between two chunks; must not be swept.',
      mediaKeys: [attachedKey],
    });
    expect(review.status).toBe(201);
    expect(earlyOrphanKey < attachedKey && attachedKey < lateOrphanKey).toBe(true);

    // chunkSize: 1 forces every listed object — including the two crafted
    // orphans and the attached photo — into its own single-key ownership
    // query, so the attached photo's own chunk is neither the first nor
    // the last processed.
    const result = await reviews.sweepOrphanedMedia(0, 1);
    expect(result.deleted).toContain(earlyOrphanKey);
    expect(result.deleted).toContain(lateOrphanKey);
    expect(result.deleted).not.toContain(attachedKey);
    expect(await storage.headObject(attachedKey, 'private')).not.toBeNull();
  });
});
