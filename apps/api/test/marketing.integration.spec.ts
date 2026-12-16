/**
 * Marketing & Business Promotion (Phase 6 · M26) — integration + security vs real
 * Postgres + MinIO. Covers promotion CRUD, target OWNERSHIP verification, submit →
 * admin moderation → public serving, SERVING-TIME suppression (pause / expire /
 * suspended target), cross-owner isolation, coupon validation policy, metric tracking
 * → analytics, abuse reports, admin permission gating, and the additive (no-regression)
 * nature of the module.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { bootApp, cookiesOf, raceOverSeparateConnections, raceWithRequiredOverlap, resetDb, seedLimitedAdmin, seedRoles, seedSuperAdmin, type TestContext } from './helpers';
import { CouponsService } from '../src/marketing/coupons.service';

let ctx: TestContext;
let admin: string[];
let adminUserId: string;
let categoryId: string;
let seq = 0;
const uniq = () => `${(seq += 1).toString(36)}${Date.now().toString(36)}`;
/** A valid coupon code fragment (A–Z/0–9 only — no underscores). */
const couponCode = (prefix: string) => `${prefix}${uniq().replace(/_/g, '')}`.slice(0, 24).toUpperCase();

const get = (c: string[], p: string) => request(ctx.server).get(`/api/${p}`).set('Cookie', c);
const post = (c: string[], p: string, b: object | string = {}) => request(ctx.server).post(`/api/${p}`).set('Cookie', c).send(b);
const patch = (c: string[], p: string, b: object | string = {}) => request(ctx.server).patch(`/api/${p}`).set('Cookie', c).send(b);
const put = (c: string[], p: string, b: object | string = {}) => request(ctx.server).put(`/api/${p}`).set('Cookie', c).send(b);
const guest = (p: string) => request(ctx.server).get(`/api/${p}`);

async function login(email: string, pw: string) {
  const r = await request(ctx.server).post('/api/auth/login').send({ email, password: pw });
  expect(r.status).toBe(201);
  return cookiesOf(r);
}
async function makeApprovedVendor() {
  const email = `v_${uniq()}@ex.bz`;
  const reg = await request(ctx.server).post('/api/auth/register').send({ email, password: 'VendorPass123', firstName: 'V', lastName: 'E', acceptedTerms: true });
  const cookies = cookiesOf(reg);
  const user = await ctx.prisma.user.findUniqueOrThrow({ where: { email } });
  await ctx.prisma.userRole.create({ data: { userId: user.id, roleCode: 'VENDOR', status: 'APPROVED', approvedAt: new Date() } });
  const created = await post(cookies, 'vendor/profile', { businessName: `Store ${uniq()}`, contactEmail: email });
  const vpId = created.body.profile.id;
  await post(cookies, 'vendor/profile/submit');
  await post(admin, `admin/vendors/${vpId}/approve`, {});
  return { cookies, vpId, userId: user.id };
}
async function register(email: string) {
  const reg = await request(ctx.server).post('/api/auth/register').send({ email, password: 'CustomerPass123', firstName: 'C', lastName: 'U', acceptedTerms: true });
  expect(reg.status).toBe(201);
  return { cookies: cookiesOf(reg), userId: (await ctx.prisma.user.findUniqueOrThrow({ where: { email } })).id };
}
async function makeProduct(vendor: { cookies: string[] }) {
  const r = await post(vendor.cookies, 'vendor/products', { title: `Item ${uniq()}`, sku: `SKU-${uniq()}`, categoryId, priceMinor: 5999 });
  expect(r.status).toBe(201);
  expect(r.body.status).toBe('PUBLISHED');
  return r.body.id as string;
}
/** Owner creates a promotion targeting their product, submits, admin approves → serving. */
async function publishPromotion(owner: { cookies: string[] }, productId: string, placement = 'HOMEPAGE_FEATURED_PRODUCTS', extra: Record<string, unknown> = {}) {
  const c = await post(owner.cookies, 'business/marketing/promotions', {
    type: 'FEATURED_PRODUCT', title: `Promo ${uniq()}`,
    placements: [{ placement }],
    targets: [{ targetType: 'PRODUCT', productId }],
    ...extra,
  });
  expect(c.status).toBe(201);
  const id = c.body.id;
  expect((await post(owner.cookies, `business/marketing/promotions/${id}/submit`)).body.status).toBe('SUBMITTED');
  const m = await post(admin, `admin/marketing/promotions/${id}/moderate`, { action: 'APPROVE' });
  expect(m.status).toBe(201);
  expect(m.body.status).toBe('APPROVED');
  return id as string;
}

beforeAll(async () => {
  ctx = await bootApp();
  await resetDb(ctx.prisma);
  await seedRoles(ctx.prisma);
  const a = await seedSuperAdmin(ctx.prisma);
  admin = await login(a.email, a.password);
  adminUserId = a.id;
  const cat = await post(admin, 'admin/categories', { name: `Cat ${uniq()}` });
  categoryId = cat.body.id;
});
afterAll(async () => { await ctx.app.close(); });

describe('promotion lifecycle + moderation + public serving', () => {
  it('publishes via moderation and serves on the homepage; drafts never serve', async () => {
    const vendor = await makeApprovedVendor();
    const productId = await makeProduct(vendor);
    // draft is not public
    const draft = await post(vendor.cookies, 'business/marketing/promotions', { type: 'FEATURED_PRODUCT', title: 'Draft', placements: [{ placement: 'HOMEPAGE_FEATURED_PRODUCTS' }], targets: [{ targetType: 'PRODUCT', productId }] });
    expect((await guest(`marketing/promotions/${draft.body.id}`)).status).toBe(404);
    const home0 = await guest('marketing/homepage');
    expect(home0.body.featuredProducts.some((p: { id: string }) => p.id === draft.body.id)).toBe(false);
    // publish a second one via moderation → serves
    const id = await publishPromotion(vendor, productId);
    const home = await guest('marketing/homepage');
    expect(home.body.featuredProducts.some((p: { id: string }) => p.id === id)).toBe(true);
    expect((await guest(`marketing/promotions/${id}`)).status).toBe(200);
    // placement endpoint also serves it
    const pl = await guest('marketing/placements/HOMEPAGE_FEATURED_PRODUCTS');
    expect(pl.body.some((p: { id: string }) => p.id === id)).toBe(true);
  });

  it('suppresses at serve time when paused, expired, or the target is suspended (no cascade writes)', async () => {
    const vendor = await makeApprovedVendor();
    const productId = await makeProduct(vendor);
    const id = await publishPromotion(vendor, productId);
    const served = () => guest('marketing/placements/HOMEPAGE_FEATURED_PRODUCTS').then((r) => r.body.some((p: { id: string }) => p.id === id));
    expect(await served()).toBe(true);
    // owner pause → gone; resume → back
    expect((await post(vendor.cookies, `business/marketing/promotions/${id}/status`, { action: 'PAUSE' })).status).toBe(201);
    expect(await served()).toBe(false);
    expect((await post(vendor.cookies, `business/marketing/promotions/${id}/status`, { action: 'RESUME' })).status).toBe(201);
    expect(await served()).toBe(true);
    // suspend the target product's vendor → promotion disappears though its own row is untouched
    await ctx.prisma.vendorProfile.update({ where: { id: vendor.vpId }, data: { approvalStatus: 'SUSPENDED' } });
    expect(await served()).toBe(false);
    expect((await ctx.prisma.promotion.findUniqueOrThrow({ where: { id } })).status).toBe('APPROVED'); // untouched
    await ctx.prisma.vendorProfile.update({ where: { id: vendor.vpId }, data: { approvalStatus: 'APPROVED' } });
    expect(await served()).toBe(true);
    // admin expire → gone permanently
    expect((await post(admin, `admin/marketing/promotions/${id}/moderate`, { action: 'EXPIRE' })).body.status).toBe('EXPIRED');
    expect(await served()).toBe(false);
  });

  it('a simulation storefront’s promotion never serves on a real page', async () => {
    // Sibling of the public-hubs leak: serve-time eligibility checked
    // approvalStatus but never isTest, so a rehearsal store's legitimately
    // approved promotion would appear on every real customer's homepage the
    // moment a tester ran the campaign flow. The flip goes through the
    // console endpoint — no raw write.
    const vendor = await makeApprovedVendor();
    const productId = await makeProduct(vendor);
    const id = await publishPromotion(vendor, productId);
    const served = () => guest('marketing/placements/HOMEPAGE_FEATURED_PRODUCTS').then((r) => r.body.some((p: { id: string }) => p.id === id));
    expect(await served()).toBe(true);

    expect((await patch(admin, `admin/vendors/${vendor.vpId}/test-mode`, { isTest: true, reason: 'Rehearsal store.' })).status).toBe(200);
    expect(await served()).toBe(false); // its own promotion row is untouched — suppressed at serve time
    expect((await patch(admin, `admin/vendors/${vendor.vpId}/test-mode`, { isTest: false, reason: 'Back to trading.' })).status).toBe(200);
    expect(await served()).toBe(true);
  });
});

describe('device targeting: a placement pinned to one device is not served to the other', () => {
  it('MOBILE-only is served to a mobile viewer and not a desktop one, DESKTOP-only the reverse, BOTH to either', async () => {
    const vendor = await makeApprovedVendor();
    const mobileOnly = await publishPromotion(vendor, await makeProduct(vendor));
    const desktopOnly = await publishPromotion(vendor, await makeProduct(vendor));
    const both = await publishPromotion(vendor, await makeProduct(vendor));

    // The device is set by an admin on the placement row (owners cannot set it).
    const rows = await get(admin, 'admin/marketing/placements?placement=HOMEPAGE_FEATURED_PRODUCTS');
    expect(rows.status).toBe(200);
    const placementIdOf = (promotionId: string) => {
      const row = (rows.body as Array<{ id: string; promotionId: string }>).find((r) => r.promotionId === promotionId);
      expect(row).toBeTruthy();
      return row!.id;
    };
    expect((await patch(admin, `admin/marketing/placements/${placementIdOf(mobileOnly)}`, { device: 'MOBILE' })).status).toBe(200);
    expect((await patch(admin, `admin/marketing/placements/${placementIdOf(desktopOnly)}`, { device: 'DESKTOP' })).status).toBe(200);

    const idsFor = async (device?: string) => {
      const r = await guest(`marketing/placements/HOMEPAGE_FEATURED_PRODUCTS${device ? `?device=${device}` : ''}`);
      expect(r.status).toBe(200);
      return (r.body as Array<{ id: string }>).map((p) => p.id);
    };

    const mobile = await idsFor('MOBILE');
    expect(mobile).toContain(mobileOnly);
    expect(mobile).not.toContain(desktopOnly);
    expect(mobile).toContain(both);

    const desktop = await idsFor('DESKTOP');
    expect(desktop).toContain(desktopOnly);
    expect(desktop).not.toContain(mobileOnly);
    expect(desktop).toContain(both);

    // No device given: no filter (what a caller that cannot tell the device gets).
    const unknown = await idsFor();
    expect(unknown).toEqual(expect.arrayContaining([mobileOnly, desktopOnly, both]));
  });
});

describe('security: target ownership + cross-owner isolation', () => {
  it('forbids targeting another business’s product and hides others’ promotions', async () => {
    const a = await makeApprovedVendor();
    const b = await makeApprovedVendor();
    const aProduct = await makeProduct(a);
    const bProduct = await makeProduct(b);
    // A cannot target B's product
    const bad = await post(a.cookies, 'business/marketing/promotions', { type: 'FEATURED_PRODUCT', title: 'Steal', targets: [{ targetType: 'PRODUCT', productId: bProduct }] });
    expect([403, 404]).toContain(bad.status);
    // A targeting own product is fine
    const good = await post(a.cookies, 'business/marketing/promotions', { type: 'FEATURED_PRODUCT', title: 'Mine', targets: [{ targetType: 'PRODUCT', productId: aProduct }] });
    expect(good.status).toBe(201);
    const id = good.body.id;
    // B cannot read or mutate A's promotion
    expect((await get(b.cookies, `business/marketing/promotions/${id}`)).status).toBe(404);
    expect((await patch(b.cookies, `business/marketing/promotions/${id}`, { title: 'hijack' })).status).toBe(404);
    expect((await put(b.cookies, `business/marketing/promotions/${id}/targets`, { targets: [{ targetType: 'PRODUCT', productId: bProduct }] })).status).toBe(404);
    // B's own list does not include A's promotion
    expect((await get(b.cookies, 'business/marketing/promotions')).body.some((p: { id: string }) => p.id === id)).toBe(false);
    // a plain customer cannot use the business surface at all
    const custEmail = `c_${uniq()}@ex.bz`;
    const reg = await request(ctx.server).post('/api/auth/register').send({ email: custEmail, password: 'CustomerPass123', firstName: 'C', lastName: 'U', acceptedTerms: true });
    expect((await post(cookiesOf(reg), 'business/marketing/promotions', { type: 'HOMEPAGE_BANNER', title: 'x' })).status).toBe(403);
  });
});

/**
 * MDF-503: TargetPicker now auto-resolves VENDOR/EMPLOYER from the caller's
 * own profile endpoint, so the UI offers no field at all for either — the
 * existing cross-owner test above only ever exercised PRODUCT, which still
 * has a picked-by-name value a crafted request could swap out. Confirms the
 * server-side verifyTargetOwnership check these two types already have is
 * still what actually stops a caller who skips the UI and posts a foreign
 * profile id directly.
 */
describe('security: VENDOR/EMPLOYER target ownership survives a crafted request (MDF-503)', () => {
  it('a vendor cannot target another vendor\'s profile by posting its id directly', async () => {
    const a = await makeApprovedVendor();
    const b = await makeApprovedVendor();
    const bad = await post(a.cookies, 'business/marketing/promotions', {
      type: 'HOMEPAGE_BANNER',
      title: 'Steal vendor',
      targets: [{ targetType: 'VENDOR', vendorProfileId: b.vpId }],
    });
    expect([403, 404]).toContain(bad.status);
    const good = await post(a.cookies, 'business/marketing/promotions', {
      type: 'HOMEPAGE_BANNER',
      title: 'Own vendor',
      targets: [{ targetType: 'VENDOR', vendorProfileId: a.vpId }],
    });
    expect(good.status).toBe(201);
  });

  it('an employer cannot target another employer\'s profile by posting its id directly', async () => {
    async function makeEmployer() {
      const email = `emp_${uniq()}@ex.bz`;
      const reg = await request(ctx.server).post('/api/auth/register').send({ email, password: 'EmployerPass123', firstName: 'E', lastName: 'R', acceptedTerms: true });
      const cookies = cookiesOf(reg);
      const user = await ctx.prisma.user.findUniqueOrThrow({ where: { email } });
      await ctx.prisma.userRole.create({ data: { userId: user.id, roleCode: 'EMPLOYER', status: 'APPROVED', approvedAt: new Date() } });
      const prof = await put(cookies, 'employer/profile', { companyName: `Acme ${uniq()}`, contactEmail: email });
      expect(prof.status).toBe(200);
      return { cookies, epId: prof.body.id as string };
    }
    const a = await makeEmployer();
    const b = await makeEmployer();
    const bad = await post(a.cookies, 'business/marketing/promotions', {
      type: 'HOMEPAGE_BANNER',
      title: 'Steal employer',
      targets: [{ targetType: 'EMPLOYER', employerProfileId: b.epId }],
    });
    expect([403, 404]).toContain(bad.status);
    const good = await post(a.cookies, 'business/marketing/promotions', {
      type: 'HOMEPAGE_BANNER',
      title: 'Own employer',
      targets: [{ targetType: 'EMPLOYER', employerProfileId: a.epId }],
    });
    expect(good.status).toBe(201);
  });
});

/**
 * MDF-503: assignPlacement previously had no existence check on categoryId
 * at all. Now: a category-context placement (CATEGORY_PAGE) must carry one,
 * it must actually exist, a NEW assignment may only target a VISIBLE
 * category, and an EXISTING assignment keeps working after its category is
 * later hidden — the asymmetry is deliberate (marketing-admin.service.ts's
 * own comment: re-validating on every edit would let a category admins no
 * longer manage break a promotion that was placed correctly at the time).
 */
describe('assignPlacement: categoryId existence, visibility, and the new-vs-existing asymmetry (MDF-503)', () => {
  async function approvedPromotionNoPlacement() {
    const vendor = await makeApprovedVendor();
    const productId = await makeProduct(vendor);
    const c = await post(vendor.cookies, 'business/marketing/promotions', {
      type: 'FEATURED_PRODUCT',
      title: `Promo ${uniq()}`,
      targets: [{ targetType: 'PRODUCT', productId }],
    });
    expect(c.status).toBe(201);
    const id = c.body.id as string;
    expect((await post(vendor.cookies, `business/marketing/promotions/${id}/submit`)).body.status).toBe('SUBMITTED');
    const m = await post(admin, `admin/marketing/promotions/${id}/moderate`, { action: 'APPROVE' });
    expect(m.status).toBe(201);
    return id;
  }

  it('a CATEGORY_PAGE placement without a categoryId is refused', async () => {
    const id = await approvedPromotionNoPlacement();
    const r = await post(admin, `admin/marketing/promotions/${id}/placements`, { placement: 'CATEGORY_PAGE' });
    expect(r.status).toBe(400);
  });

  it('a categoryId that does not exist is refused, not silently accepted', async () => {
    const id = await approvedPromotionNoPlacement();
    const r = await post(admin, `admin/marketing/promotions/${id}/placements`, { placement: 'CATEGORY_PAGE', categoryId: 'does-not-exist' });
    expect(r.status).toBe(400);
  });

  it('a NEW assignment may not target a category that is already hidden', async () => {
    const id = await approvedPromotionNoPlacement();
    const hidden = await post(admin, 'admin/categories', { name: `Hidden ${uniq()}` });
    expect((await patch(admin, `admin/categories/${hidden.body.id}`, { isVisible: false })).status).toBe(200);

    const r = await post(admin, `admin/marketing/promotions/${id}/placements`, { placement: 'CATEGORY_PAGE', categoryId: hidden.body.id });
    expect(r.status).toBe(400);
  });

  it('an EXISTING assignment keeps working after its category is hidden later — editing it is not re-validated against visibility', async () => {
    const id = await approvedPromotionNoPlacement();
    const assign = await post(admin, `admin/marketing/promotions/${id}/placements`, { placement: 'CATEGORY_PAGE', categoryId });
    expect(assign.status).toBe(201);
    const placementId = assign.body.id as string;

    expect((await patch(admin, `admin/categories/${categoryId}`, { isVisible: false })).status).toBe(200);

    // Re-assigning the SAME placement/category pair on the SAME promotion
    // hits the existing-row branch (assignPlacement's own `existing` lookup
    // by promotionId+placement+categoryId) and must still succeed.
    const reassign = await post(admin, `admin/marketing/promotions/${id}/placements`, { placement: 'CATEGORY_PAGE', categoryId, position: 1 });
    expect(reassign.status).toBe(201);
    expect(reassign.body.id).toBe(placementId);

    // The ordinary update route for an existing placement is also untouched
    // by the category's visibility.
    const update = await patch(admin, `admin/marketing/placements/${placementId}`, { position: 2 });
    expect(update.status).toBe(200);

    // Restore visibility so this category does not leak a hidden side effect
    // into any test that runs after this one in the same file.
    expect((await patch(admin, `admin/categories/${categoryId}`, { isVisible: true })).status).toBe(200);
  });

  it('N genuinely concurrent requests to assign the SAME (promotion, placement, category) triple produce exactly one row (MDF-503 concurrency harness)', async () => {
    // promotion_placements carries a real DB-level @@unique([promotionId,
    // placement, categoryId]) — but assignPlacement's own existence check
    // (findFirst, then create-or-update) is NOT inside a transaction, so two
    // requests racing past that read can both see `existing: null` and both
    // attempt create(). This uses raceOverSeparateConnections (test/helpers.ts)
    // to fire 5 requests genuinely concurrently AND measure, via pg_stat_activity
    // sampling on a side connection, whether two of them were ever actually
    // mid-query at the same instant — not assumed from the requests being
    // unawaited relative to each other.
    //
    // The INVARIANT under test (asserted unconditionally): exactly one row
    // ever exists, and every loser fails CLEANLY (4xx from hitting the
    // now-existing row), never a raw 500 — an unhandled P2002 reaching the
    // client is the duplicate-request failure mode this exists to catch. The
    // real authority behind that invariant is the P2002 catch added to
    // assignPlacement (mirroring passenger-affiliation.service.ts's
    // createAsk), not this test.
    //
    // OBSERVED, not assumed: raceOverSeparateConnections's pg_stat_activity
    // probe caught peakConcurrentActive=3 (20 samples) on the run that
    // confirmed this — two or more of these requests' queries were genuinely
    // mid-flight at the same instant, measured, not inferred from timing.
    //
    // AND THE RACE IS REAL: that same confirmed run returned 500 for 2 of 5
    // concurrent requests ("Unique constraint failed on the fields:
    // (promotionId,placement,categoryId)") — an unhandled P2002, exactly the
    // failure mode this test exists to catch. THIS TEST IS LEFT FAILING ON
    // PURPOSE. It is the forcing reproduction for the P2002 catch landing in
    // assignPlacement (mirroring createAsk) — once that catch is in place,
    // the `statuses.every((s) => s !== 500)` assertion below should turn
    // green against this same concurrent load, not a softer one.
    const id = await approvedPromotionNoPlacement();
    const probe = await raceOverSeparateConnections(ctx.prisma, [1, 2, 3, 4, 5].map(() => () =>
      post(admin, `admin/marketing/promotions/${id}/placements`, { placement: 'CATEGORY_PAGE', categoryId }),
    ));
    console.log(
      `[CONCURRENCY assignPlacement] ${probe.observed ? 'OBSERVED' : 'NOT-FORCED'} ` +
      `(peakConcurrentActive=${probe.peakConcurrentActive}, samples=${probe.samples}, elapsedMs=${probe.elapsedMs})`,
    );
    const statuses = probe.responses.map((r) => r.status);
    // Whichever requests lose the race must fail CLEANLY (409/400/201 from
    // hitting the now-existing row on a retry), never a raw 500.
    expect(statuses.every((s) => s !== 500), `statuses: ${JSON.stringify(statuses)}`).toBe(true);
    const rows = await ctx.prisma.promotionPlacement.findMany({ where: { promotionId: id, placement: 'CATEGORY_PAGE', categoryId } });
    expect(rows).toHaveLength(1);
  });
});

/**
 * PLACEMENT-VALIDATION-ASYMMETRY: assignPlacement (admin path) refuses a
 * CATEGORY_PAGE placement with no categoryId (MDF-503, above), but
 * buildPlacements — shared by create and setPlacements, the OWNER path —
 * accepted categoryId: null for any placement type. Moderation never
 * re-validates placements, so an owner could get such a row approved and
 * live, matching no page's read forever. Mirrors MDF-503's own shape,
 * through the owner path instead of the admin one.
 */
describe('setPlacements/create: a CATEGORY_PAGE placement without a categoryId is refused through the owner path too (PLACEMENT-VALIDATION-ASYMMETRY)', () => {
  it('setPlacements refuses CATEGORY_PAGE with no categoryId, and persists nothing', async () => {
    const vendor = await makeApprovedVendor();
    const productId = await makeProduct(vendor);
    const c = await post(vendor.cookies, 'business/marketing/promotions', {
      type: 'FEATURED_PRODUCT',
      title: `Promo ${uniq()}`,
      targets: [{ targetType: 'PRODUCT', productId }],
    });
    expect(c.status).toBe(201);
    const id = c.body.id as string;

    const r = await put(vendor.cookies, `business/marketing/promotions/${id}/placements`, {
      placements: [{ placement: 'CATEGORY_PAGE' }],
    });
    expect(r.status).toBe(400);
    const rows = await ctx.prisma.promotionPlacement.findMany({ where: { promotionId: id } });
    expect(rows).toHaveLength(0);
  });

  it('create refuses a CATEGORY_PAGE placement with no categoryId at the same point (no draft is left half-built)', async () => {
    const vendor = await makeApprovedVendor();
    const productId = await makeProduct(vendor);
    const c = await post(vendor.cookies, 'business/marketing/promotions', {
      type: 'FEATURED_PRODUCT',
      title: `Promo ${uniq()}`,
      targets: [{ targetType: 'PRODUCT', productId }],
      placements: [{ placement: 'CATEGORY_PAGE' }],
    });
    expect(c.status).toBe(400);
  });

  it('a categoryId that exists is still accepted through the owner path — this is a required-ness fix, not a new restriction', async () => {
    const vendor = await makeApprovedVendor();
    const productId = await makeProduct(vendor);
    const c = await post(vendor.cookies, 'business/marketing/promotions', {
      type: 'FEATURED_PRODUCT',
      title: `Promo ${uniq()}`,
      targets: [{ targetType: 'PRODUCT', productId }],
    });
    expect(c.status).toBe(201);
    const id = c.body.id as string;

    const r = await put(vendor.cookies, `business/marketing/promotions/${id}/placements`, {
      placements: [{ placement: 'CATEGORY_PAGE', categoryId }],
    });
    expect(r.status).toBe(200);
    const rows = await ctx.prisma.promotionPlacement.findMany({ where: { promotionId: id } });
    expect(rows).toHaveLength(1);
    expect(rows[0]!.categoryId).toBe(categoryId);
  });
});

describe('coupons: validation policy (no wallet mutation)', () => {
  it('applies percentage/fixed discounts, caps, min-spend, scope, and status rules', async () => {
    const vendor = await makeApprovedVendor();
    // vendor creates a % coupon with min spend + max discount cap
    const pct = await post(vendor.cookies, 'business/marketing/coupons', { code: couponCode('PCT'), discountType: 'PERCENTAGE', percentOff: 20, minSpendMinor: 5000, maxDiscountMinor: 1500 });
    expect(pct.status).toBe(201);
    const code = pct.body.code as string;
    // inactive by default → invalid
    expect((await post(vendor.cookies, 'business/marketing/coupons/' + pct.body.id + '/status', { status: 'ACTIVE' })).status).toBe(201);
    // below min spend → invalid
    let v = await request(ctx.server).post('/api/marketing/coupons/validate').send({ code, subtotalMinor: 4000, vendorProfileId: vendor.vpId });
    expect(v.body.valid).toBe(false);
    // 20% of 10000 = 2000, capped to 1500
    v = await request(ctx.server).post('/api/marketing/coupons/validate').send({ code, subtotalMinor: 10000, vendorProfileId: vendor.vpId });
    expect(v.body.valid).toBe(true);
    expect(v.body.discountMinor).toBe(1500);
    // vendor-scoped coupon rejected without the matching vendor context
    v = await request(ctx.server).post('/api/marketing/coupons/validate').send({ code, subtotalMinor: 10000 });
    expect(v.body.valid).toBe(false);
    // unknown code → invalid, never throws
    v = await request(ctx.server).post('/api/marketing/coupons/validate').send({ code: 'NOPE-NOPE', subtotalMinor: 10000 });
    expect(v.status).toBe(201);
    expect(v.body.valid).toBe(false);
    // fixed-amount coupon capped at subtotal
    const fixed = await post(vendor.cookies, 'business/marketing/coupons', { code: couponCode('FIX'), discountType: 'FIXED_AMOUNT', amountOffMinor: 9999 });
    await post(vendor.cookies, `business/marketing/coupons/${fixed.body.id}/status`, { status: 'ACTIVE' });
    v = await request(ctx.server).post('/api/marketing/coupons/validate').send({ code: fixed.body.code, subtotalMinor: 3000, vendorProfileId: vendor.vpId });
    expect(v.body.discountMinor).toBe(3000); // capped at subtotal
  });
});

describe('metrics, reports, and admin gating', () => {
  it('tracks metrics into analytics, files + resolves reports, and gates admin routes', async () => {
    const vendor = await makeApprovedVendor();
    const productId = await makeProduct(vendor);
    const id = await publishPromotion(vendor, productId);
    // track impressions/clicks (best-effort, 204)
    await request(ctx.server).post(`/api/marketing/promotions/${id}/track`).send({ event: 'impression', placement: 'HOMEPAGE_FEATURED_PRODUCTS' });
    await request(ctx.server).post(`/api/marketing/promotions/${id}/track`).send({ event: 'click', placement: 'HOMEPAGE_FEATURED_PRODUCTS' });
    // owner analytics reflect them
    const an = await get(vendor.cookies, `business/marketing/promotions/${id}/analytics`);
    expect(an.status).toBe(200);
    expect(an.body.totals.impressions).toBeGreaterThanOrEqual(1);
    expect(an.body.totals.clicks).toBeGreaterThanOrEqual(1);
    // a customer reports the promotion
    const reg = await request(ctx.server).post('/api/auth/register').send({ email: `r_${uniq()}@ex.bz`, password: 'CustomerPass123', firstName: 'R', lastName: 'U', acceptedTerms: true });
    expect((await post(cookiesOf(reg), `marketing/promotions/${id}/report`, { reason: 'MISLEADING', note: 'nope' })).status).toBe(201);
    // admin sees + resolves it; non-admin is forbidden
    expect((await get(vendor.cookies, 'admin/marketing/promotions')).status).toBe(403);
    expect((await get(admin, 'admin/marketing/promotions')).status).toBe(200);
    const reports = await get(admin, 'admin/marketing/reports');
    const rep = reports.body.find((r: { promotionId: string }) => r.promotionId === id);
    expect(rep).toBeTruthy();
    expect((await post(admin, `admin/marketing/reports/${rep.id}/resolve`, { status: 'ACTIONED', note: 'removed' })).status).toBe(201);
    // an admin WITHOUT coupons.manage cannot manage platform coupons
    const limited = await seedLimitedAdmin(ctx.prisma, `la_${uniq()}@ex.bz`, ['promotions.read', 'promotions.moderate']);
    const lc = await login(limited.email, limited.password);
    expect((await get(lc, 'admin/marketing/coupons')).status).toBe(403);
    expect((await get(lc, 'admin/marketing/promotions')).status).toBe(200);
    expect((await get(admin, 'admin/marketing/analytics')).status).toBe(200);
  });

  // MDF-758: campaigns.manage, marketing.analytics and promotions.manage had
  // no refusal test anywhere in this file -- the actor above only proves
  // coupons.manage/promotions.read/promotions.moderate are gated. Each test
  // below uses its own weaker actor (holding some OTHER real permission,
  // never this one) so the 403 proves THIS permission is what's missing,
  // not merely that the actor holds nothing at all.
  it('MDF-758: admin/marketing/campaigns/:id/status requires campaigns.manage, not promotions.read', async () => {
    const vendor = await makeApprovedVendor();
    const created = await post(vendor.cookies, 'business/marketing/campaigns', { name: `Campaign ${uniq()}`, type: 'SEASONAL' });
    expect(created.status).toBe(201);
    const campaignId = created.body.id;

    const readOnly = await seedLimitedAdmin(ctx.prisma, `mkt_camp_ro_${uniq()}@ex.bz`, ['promotions.read']);
    const roCookies = await login(readOnly.email, readOnly.password);
    expect((await post(roCookies, `admin/marketing/campaigns/${campaignId}/status`, { status: 'ARCHIVED' })).status).toBe(403);

    const granted = await seedLimitedAdmin(ctx.prisma, `mkt_camp_ok_${uniq()}@ex.bz`, ['promotions.read', 'campaigns.manage']);
    const gCookies = await login(granted.email, granted.password);
    const res = await post(gCookies, `admin/marketing/campaigns/${campaignId}/status`, { status: 'ARCHIVED' });
    expect(res.status).toBe(201);
    expect(res.body.status).toBe('ARCHIVED');
  });

  it('MDF-758: admin/marketing/analytics requires marketing.analytics, not promotions.read', async () => {
    const readOnly = await seedLimitedAdmin(ctx.prisma, `mkt_an_ro_${uniq()}@ex.bz`, ['promotions.read']);
    const roCookies = await login(readOnly.email, readOnly.password);
    expect((await get(roCookies, 'admin/marketing/analytics')).status).toBe(403);

    const granted = await seedLimitedAdmin(ctx.prisma, `mkt_an_ok_${uniq()}@ex.bz`, ['marketing.analytics']);
    const gCookies = await login(granted.email, granted.password);
    expect((await get(gCookies, 'admin/marketing/analytics')).status).toBe(200);
  });

  it('MDF-758: admin/marketing/promotions/:id/priority requires promotions.manage, not promotions.read', async () => {
    const vendor = await makeApprovedVendor();
    const productId = await makeProduct(vendor);
    const id = await publishPromotion(vendor, productId);

    const readOnly = await seedLimitedAdmin(ctx.prisma, `mkt_prio_ro_${uniq()}@ex.bz`, ['promotions.read']);
    const roCookies = await login(readOnly.email, readOnly.password);
    expect((await post(roCookies, `admin/marketing/promotions/${id}/priority`, { priority: 5 })).status).toBe(403);

    const granted = await seedLimitedAdmin(ctx.prisma, `mkt_prio_ok_${uniq()}@ex.bz`, ['promotions.read', 'promotions.manage']);
    const gCookies = await login(granted.email, granted.password);
    const res = await post(gCookies, `admin/marketing/promotions/${id}/priority`, { priority: 5 });
    expect(res.status).toBe(201);
    expect(res.body.priority).toBe(5);
  });

  // MDF-758: homepage.manage had zero test coverage anywhere -- no test
  // called GET/PUT admin/marketing/homepage at all, not even a happy-path
  // super-admin call.
  /**
   * MDF-1815 tier 2: the gating test above (line ~498) only ever proves an
   * actor holding NOTHING is refused -- it never proves coupons.manage is
   * what's actually required, nor that holding exactly that permission (no
   * other admin permission at all) is sufficient. A scoped actor on each
   * side closes both gaps: refused with a real, different admin permission
   * (promotions.read), then granted across all four platform-coupon routes
   * with coupons.manage alone.
   */
  it('MDF-1815: admin/marketing/coupons routes require coupons.manage specifically, and exactly that permission is sufficient', async () => {
    const readOnly = await seedLimitedAdmin(ctx.prisma, `cpn_ro_${uniq()}@ex.bz`, ['promotions.read']);
    const roCookies = await login(readOnly.email, readOnly.password);
    expect((await get(roCookies, 'admin/marketing/coupons')).status).toBe(403);
    expect((await post(roCookies, 'admin/marketing/coupons', { code: couponCode('RO'), discountType: 'PERCENTAGE', percentOff: 5 })).status).toBe(403);

    const granted = await seedLimitedAdmin(ctx.prisma, `cpn_ok_${uniq()}@ex.bz`, ['coupons.manage']);
    const gCookies = await login(granted.email, granted.password);
    expect((await get(gCookies, 'admin/marketing/coupons')).status).toBe(200);
    const created = await post(gCookies, 'admin/marketing/coupons', { code: couponCode('OK'), discountType: 'PERCENTAGE', percentOff: 10 });
    expect(created.status).toBe(201);
    const updated = await patch(gCookies, `admin/marketing/coupons/${created.body.id}`, { percentOff: 15 });
    expect(updated.status).toBe(200);
    expect(updated.body.percentOff).toBe(15);
    const statusRes = await post(gCookies, `admin/marketing/coupons/${created.body.id}/status`, { status: 'ACTIVE' });
    expect(statusRes.status).toBe(201);
    expect(statusRes.body.status).toBe('ACTIVE');
  });

  it('MDF-758: admin/marketing/homepage requires homepage.manage, not promotions.read, and curation actually applies', async () => {
    const vendor = await makeApprovedVendor();
    const productId = await makeProduct(vendor);
    const id = await publishPromotion(vendor, productId); // default placement HOMEPAGE_FEATURED_PRODUCTS, a HOMEPAGE_PLACEMENTS member

    // Confirmed first against a super admin -- the happy path nothing proved before this.
    const curation = await get(admin, 'admin/marketing/homepage');
    expect(curation.status).toBe(200);
    expect(curation.body.placements.HOMEPAGE_FEATURED_PRODUCTS.some((p: { promotionId: string }) => p.promotionId === id)).toBe(true);

    const readOnly = await seedLimitedAdmin(ctx.prisma, `mkt_home_ro_${uniq()}@ex.bz`, ['promotions.read']);
    const roCookies = await login(readOnly.email, readOnly.password);
    expect((await get(roCookies, 'admin/marketing/homepage')).status).toBe(403);
    expect((await put(roCookies, 'admin/marketing/homepage', { items: [{ promotionId: id, priority: 10 }] })).status).toBe(403);

    const granted = await seedLimitedAdmin(ctx.prisma, `mkt_home_ok_${uniq()}@ex.bz`, ['promotions.read', 'homepage.manage']);
    const gCookies = await login(granted.email, granted.password);
    const res = await put(gCookies, 'admin/marketing/homepage', { items: [{ promotionId: id, priority: 10 }] });
    expect(res.status).toBe(200);
    const entry = res.body.placements.HOMEPAGE_FEATURED_PRODUCTS.find((p: { promotionId: string }) => p.promotionId === id);
    expect(entry.priority).toBe(10);
  });
});

/**
 * BMPL-212: the "promotion submitted for review" admin alert used to override
 * notifyAdmins' own ADMIN_ALERT default to PROMOTION — a category the admin
 * console's default "System & moderation" view (ADMIN_ALERT + SECURITY only)
 * never shows, so the alert was invisible unless an admin manually switched to
 * Marketing or All. The protected state is the stored `category` column,
 * asserted directly rather than the 200/201 the submit action already returns.
 */
describe('admin alert categories are not silently overridden (BMPL-212)', () => {
  it('a submitted promotion alerts admins under ADMIN_ALERT, not PROMOTION', async () => {
    const vendor = await makeApprovedVendor();
    const productId = await makeProduct(vendor);
    const c = await post(vendor.cookies, 'business/marketing/promotions', {
      type: 'FEATURED_PRODUCT', title: `Cat Promo ${uniq()}`,
      placements: [{ placement: 'HOMEPAGE_FEATURED_PRODUCTS' }],
      targets: [{ targetType: 'PRODUCT', productId }],
    });
    expect(c.status).toBe(201);
    expect((await post(vendor.cookies, `business/marketing/promotions/${c.body.id}/submit`)).status).toBe(201);
    const row = await ctx.prisma.notificationRecipient.findFirstOrThrow({
      where: { userId: adminUserId },
      include: { notification: true },
      orderBy: { id: 'desc' },
    });
    expect(row.notification.event).toBe('PROMOTION_SUBMITTED');
    expect(row.notification.category).toBe('ADMIN_ALERT');
  });
});

/**
 * HOMEPAGE-DEVICE-PARAM: /marketing/homepage took no device, so a MOBILE-only
 * placement served to every viewer (device targeting was entirely inert on the
 * homepage bundle) and the web had to abandon the single homepage call for 5
 * individual placement calls just to get filtering. Same optional `device`
 * query param `placements/:placement` already has, threaded through to
 * `discovery.homepage()` — absent means no filter, so every existing caller
 * (no device) behaves exactly as before.
 */
describe('HOMEPAGE-DEVICE-PARAM: /marketing/homepage respects an optional device filter', () => {
  it('a MOBILE-only placement is absent from DESKTOP, present on MOBILE, and present when no device is given', async () => {
    const vendor = await makeApprovedVendor();
    const productId = await makeProduct(vendor);
    const id = await publishPromotion(vendor, productId);
    const assign = await post(admin, `admin/marketing/promotions/${id}/placements`, { placement: 'HOMEPAGE_FEATURED_PRODUCTS', device: 'MOBILE' });
    expect(assign.status).toBe(201);

    const onProducts = (body: { featuredProducts: Array<{ id: string }> }) => body.featuredProducts.some((p) => p.id === id);

    expect(onProducts((await guest('marketing/homepage?device=DESKTOP')).body)).toBe(false);
    expect(onProducts((await guest('marketing/homepage?device=MOBILE')).body)).toBe(true);
    expect(onProducts((await guest('marketing/homepage')).body)).toBe(true);
  });

  it('an unrecognized device value is treated as no filter (same as the sibling placements route)', async () => {
    const vendor = await makeApprovedVendor();
    const productId = await makeProduct(vendor);
    const id = await publishPromotion(vendor, productId);
    await post(admin, `admin/marketing/promotions/${id}/placements`, { placement: 'HOMEPAGE_FEATURED_PRODUCTS', device: 'MOBILE' });
    const home = await guest('marketing/homepage?device=not-a-real-device');
    expect(home.body.featuredProducts.some((p: { id: string }) => p.id === id)).toBe(true);
  });
});

describe('ROLE-AUTHZ-VERDICT: an owner cannot undo an admin decision or rank above other owners', () => {
  it('an admin pause of a promotion can only be lifted by an admin; owner priority is ignored', async () => {
    const vendor = await makeApprovedVendor();
    const productId = await makeProduct(vendor);
    const id = await publishPromotion(vendor, productId, 'HOMEPAGE_FEATURED_PRODUCTS', { priority: 900 });
    expect((await ctx.prisma.promotion.findUniqueOrThrow({ where: { id } })).priority).toBe(0); // ranking is admin-controlled
    await patch(vendor.cookies, `business/marketing/promotions/${id}`, { priority: 800 });
    expect((await ctx.prisma.promotion.findUniqueOrThrow({ where: { id } })).priority).toBe(0);

    expect((await post(admin, `admin/marketing/promotions/${id}/moderate`, { action: 'PAUSE', reason: 'policy' })).status).toBe(201);
    expect((await post(vendor.cookies, `business/marketing/promotions/${id}/status`, { action: 'RESUME' })).status).toBe(403);
    expect((await ctx.prisma.promotion.findUniqueOrThrow({ where: { id } })).status).toBe('PAUSED');
    // the admin lifts it; the owner's own pause stays the owner's to lift
    expect((await post(admin, `admin/marketing/promotions/${id}/moderate`, { action: 'RESTORE' })).body.status).toBe('APPROVED');
    expect((await post(vendor.cookies, `business/marketing/promotions/${id}/status`, { action: 'PAUSE' })).status).toBe(201);
    expect((await post(vendor.cookies, `business/marketing/promotions/${id}/status`, { action: 'RESUME' })).status).toBe(201);
  });

  it('an admin pause of a campaign can only be lifted by an admin', async () => {
    const vendor = await makeApprovedVendor();
    const c = await post(vendor.cookies, 'business/marketing/campaigns', { name: `Camp ${uniq()}`, type: 'FEATURED' });
    expect(c.status).toBe(201);
    const id = c.body.id as string;
    const setOwner = (status: string) => post(vendor.cookies, `business/marketing/campaigns/${id}/status`, { status });
    const setAdmin = (status: string) => post(admin, `admin/marketing/campaigns/${id}/status`, { status });
    expect((await setOwner('SCHEDULED')).status).toBe(201);
    expect((await setAdmin('PAUSED')).status).toBe(201);
    expect((await setOwner('RUNNING')).status).toBe(403);
    expect((await setOwner('SCHEDULED')).status).toBe(403);
    expect((await setAdmin('SCHEDULED')).status).toBe(201);
    // an owner's own pause is theirs to lift
    expect((await setOwner('PAUSED')).status).toBe(201);
    expect((await setOwner('RUNNING')).status).toBe(201);
  });

  it('a coupon an admin disabled cannot be re-enabled by the vendor; the vendor may still disable and re-enable their own', async () => {
    const vendor = await makeApprovedVendor();
    const c = await post(vendor.cookies, 'business/marketing/coupons', { code: couponCode('ADM'), discountType: 'PERCENTAGE', percentOff: 10 });
    expect(c.status).toBe(201);
    const setV = (status: string) => post(vendor.cookies, `business/marketing/coupons/${c.body.id}/status`, { status });
    expect((await setV('ACTIVE')).status).toBe(201);
    expect((await post(admin, `admin/marketing/coupons/${c.body.id}/status`, { status: 'DISABLED' })).status).toBe(201);
    expect((await setV('ACTIVE')).status).toBe(403);
    expect((await ctx.prisma.coupon.findUniqueOrThrow({ where: { id: c.body.id } })).status).toBe('DISABLED');
    expect((await post(admin, `admin/marketing/coupons/${c.body.id}/status`, { status: 'ACTIVE' })).status).toBe(201);
    expect((await setV('DISABLED')).status).toBe(201); // the vendor's own disable ...
    expect((await setV('ACTIVE')).status).toBe(201); // ... is theirs to undo
  });

  it('only a served promotion accepts tracking events', async () => {
    const vendor = await makeApprovedVendor();
    const productId = await makeProduct(vendor);
    const draft = await post(vendor.cookies, 'business/marketing/promotions', { type: 'FEATURED_PRODUCT', title: 'Draft', placements: [{ placement: 'HOMEPAGE_FEATURED_PRODUCTS' }], targets: [{ targetType: 'PRODUCT', productId }] });
    await request(ctx.server).post(`/api/marketing/promotions/${draft.body.id}/track`).send({ event: 'click', placement: 'HOMEPAGE_FEATURED_PRODUCTS' });
    expect(await ctx.prisma.promotionMetricDaily.count({ where: { promotionId: draft.body.id } })).toBe(0);
    const live = await publishPromotion(vendor, productId);
    await request(ctx.server).post(`/api/marketing/promotions/${live}/track`).send({ event: 'click', placement: 'HOMEPAGE_FEATURED_PRODUCTS' });
    expect(await ctx.prisma.promotionMetricDaily.count({ where: { promotionId: live } })).toBe(1);
  });
});

describe('CouponsService.redeem() cap enforcement under a real race (MDF-1835)', () => {
  /**
   * redeem() has no caller/route yet (it is the future checkout hook) and
   * CouponUsage has no unique constraint behind either of its two caps
   * (maxUses global, perUserLimit per user) -- the exact count-then-create
   * shape MDF-1827 fixed four times elsewhere. Called directly via
   * `ctx.app.get(CouponsService)`, same as the already-accepted MDF-1766
   * pattern for an untested-but-correct service method with no route.
   *
   * This is the REPLAY half of the discriminator: a retried request for the
   * SAME checkout attempt (same coupon, same user, same order) must commit
   * a success -- the original redemption's result -- not abort with a 400
   * and not silently double the discount. Twenty racers sharing one
   * orderId, perUserLimit: 1: every one of them is, by definition, the same
   * logical attempt, so every one must come back with the SAME usage id,
   * and exactly one CouponUsage row / one usedCount increment must exist
   * afterward -- not twenty, and not zero.
   */
  it('MDF-1835: twenty concurrent redeems of the SAME coupon+user+order are idempotent, not a race to refuse', async () => {
    const vendor = await makeApprovedVendor();
    const customer = await register(`cpn_replay_${uniq()}@ex.bz`);
    const c = await post(vendor.cookies, 'business/marketing/coupons', { code: couponCode('REP'), discountType: 'FIXED_AMOUNT', amountOffMinor: 500, perUserLimit: 1 });
    expect(c.status).toBe(201);
    expect((await post(vendor.cookies, `business/marketing/coupons/${c.body.id}/status`, { status: 'ACTIVE' })).status).toBe(201);
    const couponId = c.body.id as string;
    const orderId = `order_${uniq()}`;
    const coupons = ctx.app.get(CouponsService);

    const probe = await raceWithRequiredOverlap(
      ctx.prisma,
      Array.from({ length: 20 }, () => () => coupons.redeem(couponId, customer.userId, 500, orderId)),
    );
    const ids = new Set(probe.responses.map((r) => r.id));
    expect(ids.size).toBe(1); // every one of the 20 calls returned the SAME usage row, not 20 different ones
    expect(await ctx.prisma.couponUsage.count({ where: { couponId, userId: customer.userId } })).toBe(1);
    expect((await ctx.prisma.coupon.findUniqueOrThrow({ where: { id: couponId } })).usedCount).toBe(1);
  });

  /**
   * The REFUSAL half: a genuinely new attempt (a different order each time,
   * not a replay of one already-recorded attempt) still only lets perUserLimit
   * through -- replay-not-refusal must not become "every repeat succeeds,"
   * which would let a perUserLimit:1 coupon be reused without limit. Same
   * cap-under-race shape and margin-reporting convention as the four MDF-1827
   * guards (jobs.integration.spec.ts, realestate.integration.spec.ts).
   */
  it('MDF-1835: twenty concurrent redeems of the SAME coupon+user, twenty DIFFERENT orders, only let one claim a perUserLimit of 1', async () => {
    const vendor = await makeApprovedVendor();
    const customer = await register(`cpn_cap_${uniq()}@ex.bz`);
    const c = await post(vendor.cookies, 'business/marketing/coupons', { code: couponCode('CAP'), discountType: 'FIXED_AMOUNT', amountOffMinor: 500, perUserLimit: 1 });
    expect(c.status).toBe(201);
    expect((await post(vendor.cookies, `business/marketing/coupons/${c.body.id}/status`, { status: 'ACTIVE' })).status).toBe(201);
    const couponId = c.body.id as string;
    const coupons = ctx.app.get(CouponsService);

    const call = (orderId: string) =>
      coupons.redeem(couponId, customer.userId, 500, orderId).then(
        (r) => ({ ok: true as const, r }),
        (e: { getStatus?: () => number; message?: string }) => ({ ok: false as const, status: e.getStatus?.(), message: e.message }),
      );
    const probe = await raceWithRequiredOverlap(
      ctx.prisma,
      Array.from({ length: 20 }, (_, i) => () => call(`order_${uniq()}_${i}`)),
    );
    const oks = probe.responses.filter((r) => r.ok);
    expect(oks).toHaveLength(1); // 20 of 20 double-applied with the guard reverted -- see PR body for the measured margin
    for (const r of probe.responses) if (!r.ok) expect(r.status).toBe(400);
    expect(await ctx.prisma.couponUsage.count({ where: { couponId, userId: customer.userId } })).toBe(1);
    expect((await ctx.prisma.coupon.findUniqueOrThrow({ where: { id: couponId } })).usedCount).toBe(1);
  });
});
