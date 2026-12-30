/**
 * Real Estate (Phase 6 · M25) — integration + security vs real Postgres + MinIO.
 * Covers owner/agent profiles, listing lifecycle → moderation → publish → public,
 * LOCATION PRIVACY (exact address never public), private documents (signed URL +
 * isolation), image round-trip, agent assignment/accept, seeker save/enquiry/viewing,
 * viewing-status machine, cross-owner/agent isolation, admin gating, and guest denial.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { bootApp, cookiesOf, putToPresigned, raceOverSeparateConnections, raceTrialWithOverlapRetry, raceWithRequiredOverlap, resetDb, seedLimitedAdmin, seedRoles, seedSuperAdmin, type TestContext } from './helpers';
import request from 'supertest';
import { belizeCalendarDateKey, MAX_PROPERTY_IMAGES, STORAGE_PREFIX } from '@bmpl/shared';
import { StorageService } from '../src/storage/storage.service';

let ctx: TestContext;
let admin: string[];
let adminUserId: string;
let seq = 0;
const uniq = () => `${(seq += 1).toString(36)}${Date.now().toString(36)}`;
const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
const PDF = Buffer.from('%PDF-1.4 test');

const get = (c: string[], p: string) => request(ctx.server).get(`/api/${p}`).set('Cookie', c);
const post = (c: string[], p: string, b: object | string = {}) => request(ctx.server).post(`/api/${p}`).set('Cookie', c).send(b);
const patch = (c: string[], p: string, b: object | string = {}) => request(ctx.server).patch(`/api/${p}`).set('Cookie', c).send(b);
const put = (c: string[], p: string, b: object | string = {}) => request(ctx.server).put(`/api/${p}`).set('Cookie', c).send(b);
const guest = (p: string) => request(ctx.server).get(`/api/${p}`);

async function login(email: string, pw: string) { const r = await request(ctx.server).post('/api/auth/login').send({ email, password: pw }); expect(r.status).toBe(201); return cookiesOf(r); }
async function register(email: string) {
  const r = await request(ctx.server).post('/api/auth/register').send({ email, password: 'CustomerPass123', firstName: 'C', lastName: 'U', acceptedTerms: true });
  expect(r.status).toBe(201);
  return { cookies: cookiesOf(r), userId: (await ctx.prisma.user.findUniqueOrThrow({ where: { email } })).id };
}
async function makeOwner() {
  const s = uniq(); const u = await register(`own_${s}@ex.bz`);
  await ctx.prisma.userRole.create({ data: { userId: u.userId, roleCode: 'PROPERTY_OWNER', status: 'APPROVED', approvedAt: new Date() } });
  const cookies = await login(`own_${s}@ex.bz`, 'CustomerPass123');
  expect((await put(cookies, 'property-owner/profile', { legalName: `Owner ${s}` })).status).toBe(200);
  return { cookies, userId: u.userId };
}
async function makeAgent() {
  const s = uniq(); const u = await register(`agt_${s}@ex.bz`);
  await ctx.prisma.userRole.create({ data: { userId: u.userId, roleCode: 'REAL_ESTATE_AGENT', status: 'APPROVED', approvedAt: new Date() } });
  const cookies = await login(`agt_${s}@ex.bz`, 'CustomerPass123');
  const prof = await put(cookies, 'real-estate-agent/profile', { displayName: `Agent ${s}` });
  expect(prof.status).toBe(200);
  const agentProfileId = (await ctx.prisma.realEstateAgentProfile.findFirstOrThrow({ where: { userId: u.userId } })).id;
  return { cookies, userId: u.userId, agentProfileId };
}
/** Owner creates a listing, admin approves → PUBLISHED. Returns {id, slug}. */
async function publishListing(owner: { cookies: string[] }, extra: Record<string, unknown> = {}) {
  const c = await post(owner.cookies, 'property-owner/listings', {
    purpose: 'FOR_SALE', propertyType: 'HOUSE', title: `Villa ${uniq()}`,
    description: 'A wonderful family home with a garden and sea views, close to town.',
    priceMinor: 25000000, district: 'BELIZE', locality: 'Belize City', exactAddress: '123 Hidden Lane', ...extra,
  });
  expect(c.status).toBe(201);
  const id = c.body.id;
  expect((await post(owner.cookies, `property-owner/listings/${id}/submit`)).body.status).toBe('SUBMITTED');
  const m = await post(admin, `admin/properties/${id}/moderate`, { action: 'APPROVE' });
  expect(m.status).toBe(201);
  expect(m.body.status).toBe('PUBLISHED');
  const slug = (await ctx.prisma.propertyListing.findUniqueOrThrow({ where: { id } })).slug;
  return { id, slug };
}

beforeAll(async () => {
  ctx = await bootApp();
  await resetDb(ctx.prisma);
  await seedRoles(ctx.prisma);
  const a = await seedSuperAdmin(ctx.prisma);
  adminUserId = a.id;
  admin = await login(a.email, a.password);
});
afterAll(async () => { await ctx.app.close(); });

describe('listing lifecycle + public + location privacy', () => {
  it('publishes via moderation, appears publicly, and NEVER exposes the exact address', async () => {
    const owner = await makeOwner();
    const { id, slug } = await publishListing(owner);
    const detail = await guest(`properties/${slug}`);
    expect(detail.status).toBe(200);
    expect(detail.body.status).toBe('PUBLISHED');
    // location privacy: default DISTRICT_ONLY → exact address must not appear anywhere public
    expect(JSON.stringify(detail.body)).not.toContain('123 Hidden Lane');
    expect(detail.body.location?.district).toBe('BELIZE');
    // public search includes it
    const search = await guest('properties');
    expect(search.body.items.some((p: { id: string }) => p.id === id)).toBe(true);
    // a plain customer cannot author listings
    const cust = await register(`c_${uniq()}@ex.bz`);
    expect((await post(cust.cookies, 'property-owner/listings', { purpose: 'FOR_SALE', propertyType: 'LAND', title: 'x', description: 'y'.repeat(25), priceMinor: 100 })).status).toBe(403);
    // draft never public
    const draft = await post(owner.cookies, 'property-owner/listings', { purpose: 'FOR_RENT', propertyType: 'APARTMENT', title: `Draft ${uniq()}`, description: 'A hidden draft listing that must never be public.', priceMinor: 100000, rentalPeriod: 'MONTH' });
    expect((await guest(`properties/${draft.body.slug}`)).status).toBe(404);
  });

  it('persists an exact pin across edit/reload, and NEVER leaks it publicly beyond what locationVisibility allows (MDF-location-picker)', async () => {
    const owner = await makeOwner();
    const LAT = 17.123456;
    const LNG = -88.654321;

    // Round-trip: the pin an owner saves is the pin they get back when they
    // reopen the listing to edit it — not merely accepted, actually stored.
    const created = await post(owner.cookies, 'property-owner/listings', {
      purpose: 'FOR_SALE', propertyType: 'HOUSE', title: `Pin Villa ${uniq()}`,
      description: 'A precisely pinned property for the round-trip check.',
      priceMinor: 15000000, district: 'BELIZE', latitude: LAT, longitude: LNG,
    });
    expect(created.status).toBe(201);
    const id = created.body.id;
    const reopened = await get(owner.cookies, `property-owner/listings/${id}`);
    expect(reopened.status).toBe(200);
    expect(reopened.body.latitude).toBe(LAT);
    expect(reopened.body.longitude).toBe(LNG);

    // Editing to a new pin and reloading again shows the NEW pin, not the old one.
    const LAT2 = 16.987654; const LNG2 = -88.123456;
    expect((await patch(owner.cookies, `property-owner/listings/${id}`, { latitude: LAT2, longitude: LNG2 })).status).toBe(200);
    const reopened2 = await get(owner.cookies, `property-owner/listings/${id}`);
    expect(reopened2.body.latitude).toBe(LAT2);
    expect(reopened2.body.longitude).toBe(LNG2);

    // Privacy: the exact pin set above must never reach a stranger except
    // exactly as far as the listing's own locationVisibility allows —
    // checked for every visibility level, not assumed from one.
    for (const vis of ['DISTRICT_ONLY', 'LOCALITY_ONLY', 'APPROXIMATE_MAP', 'EXACT_ADDRESS'] as const) {
      const { slug } = await publishListing(owner, {
        title: `Pin Villa ${vis} ${uniq()}`, latitude: LAT, longitude: LNG, locationVisibility: vis,
      });
      const pub = await guest(`properties/${slug}`);
      expect(pub.status).toBe(200);
      const raw = JSON.stringify(pub.body);
      // The owner's exact pin digits never appear in a public response at
      // all when visibility withholds coordinates — a belt-and-suspenders
      // string search, not just an absent-key assertion (MDF-1064 pattern).
      if (vis === 'DISTRICT_ONLY' || vis === 'LOCALITY_ONLY') {
        expect(pub.body.location?.latitude).toBeUndefined();
        expect(pub.body.location?.longitude).toBeUndefined();
        expect(raw).not.toContain(String(LAT));
        expect(raw).not.toContain(String(LNG));
      } else if (vis === 'APPROXIMATE_MAP') {
        // Present, but rounded — never the owner's exact fix.
        expect(pub.body.location?.latitude).toBe(17.12);
        expect(pub.body.location?.longitude).toBe(-88.65);
        expect(raw).not.toContain(String(LAT));
        expect(raw).not.toContain(String(LNG));
      } else {
        // MDF-1795: EXACT_ADDRESS publishes generalAddress plus rounded
        // coordinates -- never the owner's unrounded fix, same ~1 km grid
        // as APPROXIMATE_MAP. No tier emits a finer point than that.
        expect(pub.body.location?.latitude).toBe(17.12);
        expect(pub.body.location?.longitude).toBe(-88.65);
        expect(raw).not.toContain(String(LAT));
        expect(raw).not.toContain(String(LNG));
      }
      // The private exact-address text field is never public at any visibility.
      expect(raw).not.toContain('123 Hidden Lane');
    }
  });

  it('MDF-1775: coordinates persist through create, edit and republish -- confirmed by reading the database row directly, not just the API response', async () => {
    const owner = await makeOwner();
    const LAT = 17.4957; const LNG = -88.1877;

    const created = await post(owner.cookies, 'property-owner/listings', {
      purpose: 'FOR_SALE', propertyType: 'HOUSE', title: `Persist Check ${uniq()}`,
      description: 'MDF-1775: does a dropped pin actually reach the row, and survive an edit and a republish.',
      priceMinor: 18000000, district: 'BELIZE', locationVisibility: 'APPROXIMATE_MAP', latitude: LAT, longitude: LNG,
    });
    expect(created.status).toBe(201);
    const id = created.body.id;

    let row = await ctx.prisma.propertyListing.findUniqueOrThrow({ where: { id } });
    expect(row.latitude, 'DB row has no latitude immediately after create').toBe(LAT);
    expect(row.longitude, 'DB row has no longitude immediately after create').toBe(LNG);

    const LAT2 = 17.5; const LNG2 = -88.2;
    expect((await patch(owner.cookies, `property-owner/listings/${id}`, { latitude: LAT2, longitude: LNG2 })).status).toBe(200);
    row = await ctx.prisma.propertyListing.findUniqueOrThrow({ where: { id } });
    expect(row.latitude, 'DB row did not pick up the edited latitude').toBe(LAT2);
    expect(row.longitude, 'DB row did not pick up the edited longitude').toBe(LNG2);

    // Republish: submit -> admin approve -> PUBLISHED, then re-read the row.
    expect((await post(owner.cookies, `property-owner/listings/${id}/submit`)).body.status).toBe('SUBMITTED');
    const m = await post(admin, `admin/properties/${id}/moderate`, { action: 'APPROVE' });
    expect(m.status).toBe(201);
    expect(m.body.status).toBe('PUBLISHED');
    row = await ctx.prisma.propertyListing.findUniqueOrThrow({ where: { id } });
    expect(row.latitude, 'DB row lost its latitude across submit/approve/publish').toBe(LAT2);
    expect(row.longitude, 'DB row lost its longitude across submit/approve/publish').toBe(LNG2);
    expect(row.status).toBe('PUBLISHED');
  });

  it('MDF-1775: APPROXIMATE_MAP with real coordinates renders on the public API response end to end (the happy path the owner asked for)', async () => {
    const owner = await makeOwner();
    const LAT = 17.4957; const LNG = -88.1877;
    const { slug } = await publishListing(owner, { title: `Happy Path Pin ${uniq()}`, latitude: LAT, longitude: LNG, locationVisibility: 'APPROXIMATE_MAP' });
    const pub = await guest(`properties/${slug}`);
    expect(pub.status).toBe(200);
    expect(pub.body.location?.visibility).toBe('APPROXIMATE_MAP');
    expect(pub.body.location?.latitude).toBe(17.5);
    expect(pub.body.location?.longitude).toBe(-88.19);
  });

  it('MDF-1795: EXACT_ADDRESS rounds its coordinates to the same grid as APPROXIMATE_MAP -- the exact pin never leaves the API to an anonymous caller', async () => {
    const owner = await makeOwner();
    const LAT = 17.123456; const LNG = -88.654321;
    const { slug } = await publishListing(owner, { title: `Exact Tier Rounding ${uniq()}`, latitude: LAT, longitude: LNG, locationVisibility: 'EXACT_ADDRESS' });
    const pub = await guest(`properties/${slug}`);
    expect(pub.status).toBe(200);
    expect(pub.body.location?.visibility).toBe('EXACT_ADDRESS');
    expect(pub.body.location?.latitude).toBe(17.12);
    expect(pub.body.location?.longitude).toBe(-88.65);
    const raw = JSON.stringify(pub.body);
    expect(raw).not.toContain(String(LAT));
    expect(raw).not.toContain(String(LNG));
  });

  it('enforces cross-owner isolation and blocks moderation bypass', async () => {
    const a = await makeOwner(); const b = await makeOwner();
    const { id } = await publishListing(a);
    expect((await get(b.cookies, `property-owner/listings/${id}`)).status).toBe(404);
    expect((await post(b.cookies, `property-owner/listings/${id}/status`, { action: 'WITHDRAW' })).status).toBe(404);
    expect((await post(a.cookies, `admin/properties/${id}/moderate`, { action: 'SUSPEND' })).status).toBe(403); // owner lacks permission
  });
});

describe('images + private documents', () => {
  it('uploads a public image and a PRIVATE document that only the owner can fetch', async () => {
    const owner = await makeOwner();
    const c = await post(owner.cookies, 'property-owner/listings', { purpose: 'FOR_SALE', propertyType: 'HOUSE', title: `Doc Villa ${uniq()}`, description: 'Home with private ownership documents attached for verification.', priceMinor: 30000000, district: 'CAYO' });
    const id = c.body.id;
    // image round-trip (public)
    const ipre = await post(owner.cookies, `property-owner/listings/${id}/images/presign`, { fileName: 'front.png', contentType: 'image/png', sizeBytes: PNG.length });
    expect(ipre.status).toBe(201);
    expect(await putToPresigned(ipre.body.uploadUrl, PNG, 'image/png')).toBe(200);
    expect((await post(owner.cookies, `property-owner/listings/${id}/images`, { storageKey: ipre.body.key, altText: 'front' })).status).toBe(201);
    // private document round-trip
    const dpre = await post(owner.cookies, `property-owner/listings/${id}/documents/presign`, { fileName: 'deed.pdf', contentType: 'application/pdf', sizeBytes: PDF.length });
    expect(await putToPresigned(dpre.body.uploadUrl, PDF, 'application/pdf')).toBe(200);
    const conf = await post(owner.cookies, `property-owner/listings/${id}/documents`, { storageKey: dpre.body.key, kind: 'TITLE_DEED', label: 'Deed' });
    expect(conf.status).toBe(201);
    const docId = (await ctx.prisma.propertyDocument.findFirstOrThrow({ where: { listing: { id } } })).id;
    // owner gets a signed URL
    expect((await get(owner.cookies, `property-owner/listings/${id}/documents/${docId}/url`)).body.url).toContain('http');
    // another owner cannot reach this listing's documents
    const other = await makeOwner();
    expect((await get(other.cookies, `property-owner/listings/${id}/documents/${docId}/url`)).status).toBe(404);
    // MDF-1064: admin review returns a URL that actually works, not a signed
    // URL for the wrong (public) bucket — it has to be fetched, not just
    // pattern-matched, since a dead URL for the wrong bucket is still a
    // syntactically valid, "http"-containing signed URL.
    const adminDocs = await get(admin, `admin/properties/${id}/documents`);
    expect(adminDocs.status).toBe(200);
    const adminDocUrl = adminDocs.body.find((d: { id: string }) => d.id === docId)?.url;
    expect(adminDocUrl).toContain('http');
    const viaAdminUrl = await fetch(adminDocUrl);
    expect(viaAdminUrl.status).toBe(200);
    expect(Buffer.from(await viaAdminUrl.arrayBuffer()).equals(PDF)).toBe(true);
    // publish + confirm the public detail exposes neither the document nor the storage key
    await post(owner.cookies, `property-owner/listings/${id}/submit`);
    await post(admin, `admin/properties/${id}/moderate`, { action: 'APPROVE' });
    const slug = (await ctx.prisma.propertyListing.findUniqueOrThrow({ where: { id } })).slug;
    const pub = JSON.stringify((await guest(`properties/${slug}`)).body);
    expect(pub).not.toContain('deed.pdf');
    expect(pub).not.toContain('properties/' + id + '/docs');
  });
});

describe('seeker: save / enquiry / viewing + guest denial', () => {
  it('blocks guests and runs save + enquiry + viewing with owner responses', async () => {
    const owner = await makeOwner();
    const { id } = await publishListing(owner);
    // guest denials
    expect((await request(ctx.server).post(`/api/property-seeker/saved/${id}`)).status).toBe(401);
    expect((await request(ctx.server).post('/api/property-seeker/enquiries').send({ listingId: id, message: 'hi there please' })).status).toBe(401);
    expect((await request(ctx.server).post('/api/property-seeker/viewing-requests').send({ listingId: id, requestedDate: new Date().toISOString() })).status).toBe(401);

    const seeker = await register(`s_${uniq()}@ex.bz`);
    // save + list
    expect((await post(seeker.cookies, `property-seeker/saved/${id}`)).body).toMatchObject({ saved: true });
    expect((await get(seeker.cookies, 'property-seeker/saved')).body.items.length).toBe(1);
    // enquiry
    const enq = await post(seeker.cookies, 'property-seeker/enquiries', { listingId: id, type: 'PRICE', message: 'Is the price negotiable?' });
    expect(enq.status).toBe(201);
    const enqId = enq.body.id;
    // owner sees + replies + closes
    expect((await get(owner.cookies, 'property-owner/enquiries')).body.some((e: { id: string }) => e.id === enqId)).toBe(true);
    expect((await post(owner.cookies, `property-owner/enquiries/${enqId}/reply`, { message: 'Yes, slightly.' })).status).toBe(201);
    // another customer cannot read this enquiry
    const other = await register(`s2_${uniq()}@ex.bz`);
    expect((await get(other.cookies, `property-seeker/enquiries/${enqId}`)).status).toBe(404);
    // viewing request + owner transitions (validated machine)
    const vr = await post(seeker.cookies, 'property-seeker/viewing-requests', { listingId: id, requestedDate: new Date(Date.now() + 86400000).toISOString(), requestedTime: '10:00', message: 'Morning please' });
    expect(vr.status).toBe(201);
    const vid = vr.body.id;
    expect((await post(owner.cookies, `property-owner/viewings/${vid}/transition`, { status: 'CONFIRMED', confirmedDate: new Date(Date.now() + 86400000).toISOString(), confirmedTime: '10:00' })).body.status).toBe('CONFIRMED');
    // illegal transition rejected (CONFIRMED → REQUESTED not allowed)
    expect((await post(owner.cookies, `property-owner/viewings/${vid}/transition`, { status: 'REQUESTED' })).status).toBe(400);
    // seeker notified (PROPERTY category)
    expect((await get(seeker.cookies, 'notifications?category=PROPERTY')).body.items.length).toBeGreaterThan(0);
    // context-scoped messaging opens for both parties
    expect((await post(seeker.cookies, `property-seeker/enquiries/${enqId}/conversation`)).status).toBe(201);
  });
});

describe('MDF-1626: a lister reply gets the same notification shape through either path', () => {
  type NotificationRow = { event: string; category: string; title: string; data: Record<string, unknown> | null };

  async function freshEnquiry() {
    const owner = await makeOwner();
    const { id: listingId } = await publishListing(owner, { title: `Reply-Shape Villa ${uniq()}` });
    const seeker = await register(`mdf1626_${uniq()}@ex.bz`);
    const enq = await post(seeker.cookies, 'property-seeker/enquiries', { listingId, type: 'GENERAL', message: 'Still available?' });
    expect(enq.status).toBe(201);
    return { owner, seeker, enqId: enq.body.id as string, listingId };
  }
  async function messageReceivedRows(cookies: string[]): Promise<NotificationRow[]> {
    const res = await get(cookies, 'notifications?category=PROPERTY');
    return res.body.items.filter((n: NotificationRow) => n.event === 'MESSAGE_RECEIVED');
  }

  it('the dedicated reply endpoint sends exactly one notification, carrying enquiryId — not the old generic+specific pair', async () => {
    const { owner, seeker, enqId } = await freshEnquiry();
    expect((await post(owner.cookies, `property-owner/enquiries/${enqId}/reply`, { message: 'Yes, still on the market.' })).status).toBe(201);
    const rows = await messageReceivedRows(seeker.cookies);
    expect(rows).toHaveLength(1);
    const [row] = rows;
    expect(row).toMatchObject({ category: 'PROPERTY', title: 'Reply to your enquiry', data: { enquiryId: enqId } });
    // The field the old generic emit carried (conversationId) is deliberately
    // absent here — notificationHref checks it before enquiryId, so adding it
    // back would silently redirect this notification's click target away
    // from the enquiry page (packages/shared/src/notification-links.ts:76).
    expect(row!.data).not.toHaveProperty('conversationId');
  });

  it('a lister replying through the generic conversations API — bypassing the dedicated endpoint entirely — gets the SAME shape', async () => {
    const { owner, seeker, enqId } = await freshEnquiry();
    // No call to property-owner/enquiries/:id/reply anywhere in this test —
    // this is the other of the two paths MDF-1626 names: the shared Messages
    // dashboard (apps/web/app/dashboard/messages/page.tsx) posts here directly
    // on whatever conversation is open, with no idea it is a property enquiry.
    const list = await get(owner.cookies, 'conversations');
    const conv = list.body.find((c: { contextType: string; id: string }) => c.contextType === 'PROPERTY_ENQUIRY');
    expect(conv).toBeTruthy(); // the enquiry's own creation already seeded the owner as a participant
    expect((await post(owner.cookies, `conversations/${conv.id}/messages`, { body: 'Replying from the generic inbox.' })).status).toBe(201);
    const rows = await messageReceivedRows(seeker.cookies);
    expect(rows).toHaveLength(1);
    const [row] = rows;
    expect(row).toMatchObject({ category: 'PROPERTY', title: 'Reply to your enquiry', data: { enquiryId: enqId } });
  });
});

describe('seeker: viewing request date guard', () => {
  it('refuses a viewing request for a date already in the past, attached to the requestedDate field', async () => {
    const owner = await makeOwner();
    const { id } = await publishListing(owner);
    const seeker = await register(`past_${uniq()}@ex.bz`);
    const twoDaysAgo = new Date(Date.now() - 2 * 86400000).toISOString();
    const r = await post(seeker.cookies, 'property-seeker/viewing-requests', { listingId: id, requestedDate: twoDaysAgo, requestedTime: '10:00' });
    expect(r.status).toBe(400);
    expect(r.body.errors.some((e: { path: string }) => e.path === 'requestedDate')).toBe(true);
  });

  it('accepts a viewing request for today, Belize calendar day — the boundary a naive UTC-instant check would miss for part of every day', async () => {
    const owner = await makeOwner();
    const { id } = await publishListing(owner);
    const seeker = await register(`today_${uniq()}@ex.bz`);
    // Sent as a bare YYYY-MM-DD (today in Belize), same shape a real
    // <input type=date> submits — not as "right now"'s full UTC instant,
    // which can sit hours into yesterday-UTC before 6am Belize time.
    const todayBelize = belizeCalendarDateKey(new Date());
    const r = await post(seeker.cookies, 'property-seeker/viewing-requests', { listingId: id, requestedDate: todayBelize, requestedTime: '14:00' });
    expect(r.status).toBe(201);
  });

  it('refuses a past ALTERNATE date too, even when requestedDate is fine, attached to the alternateDate field', async () => {
    const owner = await makeOwner();
    const { id } = await publishListing(owner);
    const seeker = await register(`altpast_${uniq()}@ex.bz`);
    const tomorrow = new Date(Date.now() + 86400000).toISOString();
    const twoDaysAgo = new Date(Date.now() - 2 * 86400000).toISOString();
    const r = await post(seeker.cookies, 'property-seeker/viewing-requests', { listingId: id, requestedDate: tomorrow, alternateDate: twoDaysAgo, requestedTime: '10:00' });
    expect(r.status).toBe(400);
    expect(r.body.errors.some((e: { path: string }) => e.path === 'alternateDate')).toBe(true);
  });

  it('a null or a future alternateDate both stay legal — alternateDate is optional and nullable, not a second required field', async () => {
    const owner = await makeOwner();
    const { id } = await publishListing(owner);
    const seeker = await register(`altok_${uniq()}@ex.bz`);
    const tomorrow = new Date(Date.now() + 86400000).toISOString();
    const dayAfter = new Date(Date.now() + 2 * 86400000).toISOString();
    const withNull = await post(seeker.cookies, 'property-seeker/viewing-requests', { listingId: id, requestedDate: tomorrow, alternateDate: null, requestedTime: '10:00' });
    expect(withNull.status).toBe(201);
    const withFuture = await post(seeker.cookies, 'property-seeker/viewing-requests', { listingId: id, requestedDate: tomorrow, alternateDate: dayAfter, requestedTime: '10:00' });
    expect(withFuture.status).toBe(201);
  });
});

/**
 * Lifecycle depth (QA-A11). The six tests above cover the spine; these cover
 * the states a listing spends its life in. Every fixture takes the product
 * path — the one standing exception, as everywhere in this suite, is the
 * auth-role upsert in makeOwner/makeAgent; the only raw reads are lookups of
 * ids/slugs the API deliberately does not echo (profile ids, history counts).
 * Each "from" state is REACHED through the API, never written to the row —
 * a transition proven from a hand-planted state proves the transition and
 * nothing about whether the state is reachable.
 */
describe('listing lifecycle depth', () => {
  it('walks a sale to SOLD and a rental to RENTED, refusing the crossed purposes', async () => {
    const owner = await makeOwner();
    const sale = await publishListing(owner); // FOR_SALE by default
    // A sale cannot be "rented out".
    expect((await post(owner.cookies, `property-owner/listings/${sale.id}/status`, { action: 'RENTED' })).status).toBe(400);
    expect((await post(owner.cookies, `property-owner/listings/${sale.id}/status`, { action: 'UNDER_OFFER' })).body.status).toBe('UNDER_OFFER');
    const sold = await post(owner.cookies, `property-owner/listings/${sale.id}/status`, { action: 'SOLD' });
    expect(sold.body.status).toBe('SOLD');
    // SOLD is the end of the road for owner actions.
    expect((await post(owner.cookies, `property-owner/listings/${sale.id}/status`, { action: 'UNDER_OFFER' })).status).toBe(400);

    const rental = await publishListing(owner, { purpose: 'FOR_RENT', rentalPeriod: 'MONTH', priceMinor: 150000, title: `Rental ${uniq()}` });
    // A rental cannot be "sold".
    expect((await post(owner.cookies, `property-owner/listings/${rental.id}/status`, { action: 'SOLD' })).status).toBe(400);
    expect((await post(owner.cookies, `property-owner/listings/${rental.id}/status`, { action: 'RENTED' })).body.status).toBe('RENTED');
  });

  it('edits a withdrawn listing and resubmits it through moderation, same record, owner only', async () => {
    const owner = await makeOwner();
    const stranger = await makeOwner();
    const { id, slug } = await publishListing(owner);
    const status = (cookies: string[], action: string) => post(cookies, `property-owner/listings/${id}/status`, { action });
    const edit = (cookies: string[], body: object) => patch(cookies, `property-owner/listings/${id}`, body);
    expect((await status(owner.cookies, 'WITHDRAW')).body.status).toBe('WITHDRAWN');

    // Another owner can neither edit nor resubmit it.
    expect((await edit(stranger.cookies, { title: 'Taken over' })).status).toBe(404);
    expect((await post(stranger.cookies, `property-owner/listings/${id}/submit`)).status).toBe(404);

    const edited = await edit(owner.cookies, { title: 'Relisted fixture home', priceMinor: 12345600 });
    expect(edited.status).toBe(200);
    expect(edited.body.status).toBe('WITHDRAWN');
    expect((await guest(`properties/${slug}`)).status).toBe(404);

    // Resubmitting queues it for review; it is NOT public until an admin approves.
    expect((await post(owner.cookies, `property-owner/listings/${id}/submit`)).body.status).toBe('SUBMITTED');
    expect((await guest(`properties/${slug}`)).status).toBe(404);
    expect((await post(admin, `admin/properties/${id}/moderate`, { action: 'APPROVE' })).body.status).toBe('PUBLISHED');
    const live = await guest(`properties/${slug}`);
    expect(live.body.id).toBe(id);
    expect(live.body.title).toBe('Relisted fixture home');
  });

  it('an admin restore of a withdrawn, since-edited listing does not publish it unreviewed', async () => {
    const owner = await makeOwner();
    const { id, slug } = await publishListing(owner);
    expect((await post(owner.cookies, `property-owner/listings/${id}/status`, { action: 'WITHDRAW' })).body.status).toBe('WITHDRAWN');
    expect((await patch(owner.cookies, `property-owner/listings/${id}`, { title: 'Never reviewed title' })).status).toBe(200);

    expect((await post(admin, `admin/properties/${id}/moderate`, { action: 'RESTORE' })).body.status).toBe('SUBMITTED');
    expect((await guest(`properties/${slug}`)).status).toBe(404);
    expect((await guest('properties')).body.items.some((p: { id: string }) => p.id === id)).toBe(false);
  });

  const ownerStatus = (cookies: string[], id: string, action: string, note?: string) => post(cookies, `property-owner/listings/${id}/status`, { action, note });
  const moderate = (id: string, action: string, reason?: string) => post(admin, `admin/properties/${id}/moderate`, { action, reason });
  const edit = (cookies: string[], id: string, body: object) => patch(cookies, `property-owner/listings/${id}`, body);

  it('an edit to a live listing takes it off the public site until it is approved again', async () => {
    const owner = await makeOwner();
    const stranger = await makeOwner();
    const { id, slug } = await publishListing(owner);
    expect((await edit(stranger.cookies, id, { title: 'Taken over' })).status).toBe(404);
    expect((await guest(`properties/${slug}`)).status).toBe(200);

    const edited = await edit(owner.cookies, id, { title: 'Edited while live' });
    expect(edited.body.status).toBe('SUBMITTED');
    expect((await guest(`properties/${slug}`)).status).toBe(404);
    expect((await moderate(id, 'APPROVE')).body.status).toBe('PUBLISHED');
    expect((await guest(`properties/${slug}`)).body.title).toBe('Edited while live');
  });

  /** MDF-22: only a photo ATTACH can put unreviewed content on a live listing. */
  describe('photos on a live listing (MDF-22)', () => {
    async function addPhoto(cookies: string[], id: string) {
      const pre = await post(cookies, `property-owner/listings/${id}/images/presign`, { fileName: 'p.png', contentType: 'image/png', sizeBytes: PNG.length });
      expect(pre.status).toBe(201);
      expect(await putToPresigned(pre.body.uploadUrl, PNG, 'image/png')).toBe(200);
      return post(cookies, `property-owner/listings/${id}/images`, { storageKey: pre.body.key });
    }
    const statusOf = async (id: string) => (await ctx.prisma.propertyListing.findUniqueOrThrow({ where: { id } })).status;

    it('adding a photo to a live listing sends it back to review and off the public site, like a text edit', async () => {
      const owner = await makeOwner();
      const { id, slug } = await publishListing(owner);
      const r = await addPhoto(owner.cookies, id);
      expect(r.status).toBe(201);
      expect(r.body.status).toBe('SUBMITTED');
      expect(await statusOf(id)).toBe('SUBMITTED');
      expect((await guest(`properties/${slug}`)).status).toBe(404);
      expect((await moderate(id, 'APPROVE')).body.status).toBe('PUBLISHED');
    });

    it('a replace (add the new photo, delete the old) goes back to review; the delete alone does not', async () => {
      const owner = await makeOwner();
      const { id } = await publishListing(owner);
      const first = await addPhoto(owner.cookies, id); // live -> SUBMITTED
      expect((await moderate(id, 'APPROVE')).body.status).toBe('PUBLISHED');
      const oldId = first.body.images[0].id;
      const second = await addPhoto(owner.cookies, id);
      expect(second.body.status).toBe('SUBMITTED');
      expect((await moderate(id, 'APPROVE')).body.status).toBe('PUBLISHED');
      const del = await request(ctx.server).delete(`/api/property-owner/listings/${id}/images/${oldId}`).set('Cookie', owner.cookies);
      expect(del.status).toBe(200);
      expect(await statusOf(id)).toBe('PUBLISHED');
    });

    it('reorder and make-primary leave a live listing published', async () => {
      const owner = await makeOwner();
      const { id } = await publishListing(owner);
      await addPhoto(owner.cookies, id);
      expect((await moderate(id, 'APPROVE')).body.status).toBe('PUBLISHED');
      const two = await addPhoto(owner.cookies, id);
      expect((await moderate(id, 'APPROVE')).body.status).toBe('PUBLISHED');
      const ids: string[] = two.body.images.map((i: { id: string }) => i.id);
      expect((await post(owner.cookies, `property-owner/listings/${id}/images/reorder`, { imageIds: [...ids].reverse() })).status).toBe(201);
      expect(await statusOf(id)).toBe('PUBLISHED');
      expect((await post(owner.cookies, `property-owner/listings/${id}/images/${ids[1]}/primary`)).status).toBe(201);
      expect(await statusOf(id)).toBe('PUBLISHED');
    });

    it('a photo cannot clear an admin suspension (privilege escape), and an archived listing stays archived', async () => {
      const owner = await makeOwner();
      const { id } = await publishListing(owner);
      expect((await moderate(id, 'SUSPEND', 'policy')).body.status).toBe('SUSPENDED');
      expect((await addPhoto(owner.cookies, id)).status).toBe(201);
      expect(await statusOf(id)).toBe('SUSPENDED');
      const o2 = await makeOwner();
      const arch = await publishListing(o2);
      expect((await post(o2.cookies, `property-owner/listings/${arch.id}/status`, { action: 'WITHDRAW' })).status).toBe(201);
      expect((await post(o2.cookies, `property-owner/listings/${arch.id}/status`, { action: 'ARCHIVE' })).body.status).toBe('ARCHIVED');
      expect((await addPhoto(o2.cookies, arch.id)).status).toBe(201);
      expect(await statusOf(arch.id)).toBe('ARCHIVED');
    });

    it('a photo on a draft does not change its status', async () => {
      const owner = await makeOwner();
      const c = await post(owner.cookies, 'property-owner/listings', { purpose: 'FOR_SALE', propertyType: 'HOUSE', title: `Draft ${uniq()}`, description: 'A draft listing that is still being put together by its owner.', priceMinor: 30000000, district: 'CAYO' });
      expect((await addPhoto(owner.cookies, c.body.id)).status).toBe(201);
      expect(await statusOf(c.body.id)).toBe('DRAFT');
    });
  });

  it('an archived listing restores to a draft, and an edit does the same, never straight to public', async () => {
    const owner = await makeOwner();
    const stranger = await makeOwner();
    const { id, slug } = await publishListing(owner);
    await ownerStatus(owner.cookies, id, 'WITHDRAW');
    expect((await ownerStatus(owner.cookies, id, 'ARCHIVE')).body.status).toBe('ARCHIVED');
    expect((await ownerStatus(stranger.cookies, id, 'RESTORE_TO_DRAFT')).status).toBe(404);

    expect((await ownerStatus(owner.cookies, id, 'RESTORE_TO_DRAFT')).body.status).toBe('DRAFT');
    expect((await guest(`properties/${slug}`)).status).toBe(404);
    expect((await post(owner.cookies, `property-owner/listings/${id}/submit`)).body.status).toBe('SUBMITTED');
    expect((await moderate(id, 'APPROVE')).body.status).toBe('PUBLISHED');

    await ownerStatus(owner.cookies, id, 'WITHDRAW');
    await ownerStatus(owner.cookies, id, 'ARCHIVE');
    expect((await edit(owner.cookies, id, { title: 'Back from the archive' })).body.status).toBe('DRAFT');
    expect((await ownerStatus(owner.cookies, id, 'RESTORE_TO_DRAFT')).status).toBe(400);
  });

  it('refuses to archive a suspended listing, so the suspension cannot be shed through the archive', async () => {
    const owner = await makeOwner();
    const { id } = await publishListing(owner);
    await moderate(id, 'SUSPEND', 'Misleading price.');
    expect((await ownerStatus(owner.cookies, id, 'ARCHIVE')).status).toBe(400);
    for (const action of ['RESTORE_TO_DRAFT', 'WITHDRAW']) {
      expect((await ownerStatus(owner.cookies, id, action)).status).toBe(400);
    }
    expect((await post(owner.cookies, `property-owner/listings/${id}/submit`)).status).toBe(400);
    expect((await ctx.prisma.propertyListing.findUniqueOrThrow({ where: { id } })).status).toBe('SUSPENDED');
  });

  it('refuses an admin archive of a suspended listing too', async () => {
    const owner = await makeOwner();
    const { id } = await publishListing(owner);
    await moderate(id, 'SUSPEND', 'Misleading price.');
    const res = await post(admin, `admin/properties/${id}/moderate`, { action: 'ARCHIVE' });
    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/suspended listing cannot be archived/i);
    expect((await ctx.prisma.propertyListing.findUniqueOrThrow({ where: { id } })).status).toBe('SUSPENDED');
  });

  it('a suspended listing can be corrected and sent for review, and stays suspended and unseen', async () => {
    const owner = await makeOwner();
    const { id, slug } = await publishListing(owner);
    await moderate(id, 'SUSPEND', 'Misleading price.');
    const detail = await request(ctx.server).get(`/api/property-owner/listings/${id}`).set('Cookie', owner.cookies);
    expect(detail.body.moderationReason).toBe('Misleading price.');

    expect((await edit(owner.cookies, id, { priceMinor: 12300000 })).body.status).toBe('SUSPENDED');
    expect((await ownerStatus(owner.cookies, id, 'REQUEST_REVIEW')).status).toBe(400);
    const asked = await ownerStatus(owner.cookies, id, 'REQUEST_REVIEW', 'Price corrected.');
    expect(asked.body.status).toBe('SUSPENDED');
    expect(asked.body.moderationReason).toBe('Misleading price.');
    expect((await guest(`properties/${slug}`)).status).toBe(404);

    // Lifting it queues the corrected listing for approval rather than publishing it.
    expect((await moderate(id, 'RESTORE')).body.status).toBe('SUBMITTED');
    expect((await guest(`properties/${slug}`)).status).toBe(404);
    expect((await moderate(id, 'APPROVE')).body.status).toBe('PUBLISHED');
  });

  it('deletes a listing out of every lister and public read while keeping its records for admins', async () => {
    const owner = await makeOwner();
    const stranger = await makeOwner();
    const seeker = await register(`s_${uniq()}@ex.bz`);
    const { id, slug } = await publishListing(owner);
    const del = (cookies: string[]) => request(ctx.server).delete(`/api/property-owner/listings/${id}`).set('Cookie', cookies);
    const get = (cookies: string[], p: string) => request(ctx.server).get(`/api/${p}`).set('Cookie', cookies);
    expect((await post(seeker.cookies, `property-seeker/saved/${id}`)).status).toBeLessThan(300);
    await ctx.prisma.propertyEnquiry.create({ data: { listingId: id, enquirerId: seeker.userId, message: 'Synthetic enquiry.' } });

    expect((await del(stranger.cookies)).status).toBe(404);
    expect((await del(owner.cookies)).status).toBe(200);

    expect((await guest(`properties/${slug}`)).status).toBe(404);
    expect((await get(owner.cookies, `property-owner/listings/${id}`)).status).toBe(404);
    expect((await get(owner.cookies, 'property-owner/listings')).body.some((l: { id: string }) => l.id === id)).toBe(false);
    expect((await get(seeker.cookies, 'property-seeker/saved')).body.items.some((l: { id: string }) => l.id === id)).toBe(false);
    expect((await ownerStatus(owner.cookies, id, 'RESTORE_TO_DRAFT')).status).toBe(404);

    expect(await ctx.prisma.propertyEnquiry.count({ where: { listingId: id } })).toBe(1);
    expect(await ctx.prisma.propertyStatusHistory.count({ where: { listingId: id } })).toBeGreaterThan(2);
    const adminView = await get(admin, `admin/properties/${id}`);
    expect(adminView.status).toBe(200);
    expect(adminView.body.deletedAt).toBeTruthy();
    expect((await moderate(id, 'RESTORE')).status).toBe(400);
  });

  it('refuses to delete a suspended listing', async () => {
    const owner = await makeOwner();
    const { id } = await publishListing(owner);
    await moderate(id, 'SUSPEND', 'Complaint.');
    expect((await request(ctx.server).delete(`/api/property-owner/listings/${id}`).set('Cookie', owner.cookies)).status).toBe(400);
    expect((await ctx.prisma.propertyListing.findUniqueOrThrow({ where: { id } })).deletedAt).toBeNull();
  });

  it('withdraws a live listing off the public site, archives it, and refuses archiving live stock', async () => {
    const owner = await makeOwner();
    const { id, slug } = await publishListing(owner);
    // Live stock cannot be archived directly.
    expect((await post(owner.cookies, `property-owner/listings/${id}/status`, { action: 'ARCHIVE' })).status).toBe(400);
    expect((await post(owner.cookies, `property-owner/listings/${id}/status`, { action: 'WITHDRAW' })).body.status).toBe('WITHDRAWN');
    // Gone from the public site, detail and search both.
    expect((await guest(`properties/${slug}`)).status).toBe(404);
    expect((await guest('properties')).body.items.some((p: { id: string }) => p.id === id)).toBe(false);
    // A withdrawn listing can be archived.
    expect((await post(owner.cookies, `property-owner/listings/${id}/status`, { action: 'ARCHIVE' })).body.status).toBe('ARCHIVED');
    // Archiving it again is an honest error, not a silent no-op that leaves the owner's
    // Archive button clickable forever.
    const reArchive = await post(owner.cookies, `property-owner/listings/${id}/status`, { action: 'ARCHIVE' });
    expect(reArchive.status).toBe(400);
    expect(reArchive.body.message).toMatch(/already archived/i);
  });

  it('moderation SUSPEND/ARCHIVE respect the lifecycle: no back door from draft to published, and a clean restore still needs a fresh review', async () => {
    const owner = await makeOwner();
    // A draft that has never seen a moderator. Before the from-state guard,
    // SUSPEND here succeeded — and RESTORE took SUSPENDED straight to PUBLISHED
    // (fixed below), so two admin clicks put a never-reviewed listing on the public site.
    const draft = await post(owner.cookies, 'property-owner/listings', {
      purpose: 'FOR_SALE', propertyType: 'HOUSE', title: `Backdoor ${uniq()}`,
      description: 'A wonderful family home with a garden and sea views, close to town.',
      priceMinor: 25000000, district: 'BELIZE', locality: 'Belize City', exactAddress: '9 Hidden Lane',
    });
    expect(draft.status).toBe(201);
    const suspendDraft = await post(admin, `admin/properties/${draft.body.id}/moderate`, { action: 'SUSPEND' });
    expect(suspendDraft.status).toBe(400);
    expect(suspendDraft.body.message).toMatch(/live listing/i);
    // Archiving a draft remains legitimate tidying (same rule as the owner path).
    expect((await post(admin, `admin/properties/${draft.body.id}/moderate`, { action: 'ARCHIVE' })).body.status).toBe('ARCHIVED');
    // A repeat archive of an already-archived listing is now an honest error, not a silent no-op.
    const reArchive = await post(admin, `admin/properties/${draft.body.id}/moderate`, { action: 'ARCHIVE' });
    expect(reArchive.status).toBe(400);
    expect(reArchive.body.message).toMatch(/already archived/i);

    // A live listing: cannot be archived in place, suspends once, restores.
    const live = await publishListing(owner);
    const archiveLive = await post(admin, `admin/properties/${live.id}/moderate`, { action: 'ARCHIVE' });
    expect(archiveLive.status).toBe(400);
    expect(archiveLive.body.message).toMatch(/withdraw or wait/i);
    expect((await post(admin, `admin/properties/${live.id}/moderate`, { action: 'SUSPEND' })).body.status).toBe('SUSPENDED');
    expect((await post(admin, `admin/properties/${live.id}/moderate`, { action: 'SUSPEND' })).status).toBe(400);

    // The worse of the two restore bypasses: a clean suspension (no lister edit since)
    // that an admin lifts with one call must NOT go straight back to PUBLISHED.
    const restored = await post(admin, `admin/properties/${live.id}/moderate`, { action: 'RESTORE' });
    expect(restored.body.status).toBe('SUBMITTED');
    expect((await guest(`properties/${live.slug}`)).status).toBe(404);
    expect((await post(admin, `admin/properties/${live.id}/moderate`, { action: 'APPROVE' })).body.status).toBe('PUBLISHED');
    expect((await guest(`properties/${live.slug}`)).status).toBe(200);
  });

  it('proves MORE_INFO_REQUIRED is a loop, not a dead end: edit, resubmit, approve', async () => {
    const owner = await makeOwner();
    const c = await post(owner.cookies, 'property-owner/listings', {
      purpose: 'FOR_SALE', propertyType: 'HOUSE', title: `Info Loop ${uniq()}`,
      description: 'A home whose first submission is missing some information.',
      priceMinor: 18000000, district: 'CAYO',
    });
    const id = c.body.id;
    await post(owner.cookies, `property-owner/listings/${id}/submit`);
    const back = await post(admin, `admin/properties/${id}/moderate`, { action: 'REQUEST_INFO', reason: 'Add the land size.' });
    expect(back.body.status).toBe('MORE_INFO_REQUIRED');
    // Editable in that state...
    expect((await patch(owner.cookies, `property-owner/listings/${id}`, { description: 'A home, now with the requested land size of two acres stated.' })).status).toBe(200);
    // ...and resubmittable, and approvable on the second pass.
    expect((await post(owner.cookies, `property-owner/listings/${id}/submit`)).body.status).toBe('SUBMITTED');
    expect((await post(admin, `admin/properties/${id}/moderate`, { action: 'APPROVE' })).body.status).toBe('PUBLISHED');
    // A live listing is never rewritten in public: an edit sends it back to review.
    expect((await patch(owner.cookies, `property-owner/listings/${id}`, { description: 'Rewriting a live listing without review must not be possible now.' })).body.status).toBe('SUBMITTED');
  });

  it('suspending an owner takes their live listings offline; restoring the owner does NOT republish them', async () => {
    const owner = await makeOwner();
    const { id, slug } = await publishListing(owner);
    const ownerProfileId = (await ctx.prisma.propertyOwnerProfile.findFirstOrThrow({ where: { userId: owner.userId } })).id;

    expect((await post(admin, `admin/properties/owners/${ownerProfileId}/suspend`, { reason: 'Verification failed.' })).status).toBe(201);
    // The cascade: live listings go SUSPENDED and vanish from the public site.
    const suspended = await ctx.prisma.propertyListing.findUniqueOrThrow({ where: { id } });
    expect(suspended.status).toBe('SUSPENDED');
    expect((await guest(`properties/${slug}`)).status).toBe(404);
    expect((await guest('properties')).body.items.some((p: { id: string }) => p.id === id)).toBe(false);

    // Restoring the OWNER restores the account only. The listing stays
    // SUSPENDED until an admin restores it individually — deliberate (each
    // listing gets its own look), and recorded here so a change to it is a
    // decision rather than an accident.
    expect((await post(admin, `admin/properties/owners/${ownerProfileId}/restore`, {})).status).toBe(201);
    expect((await ctx.prisma.propertyListing.findUniqueOrThrow({ where: { id } })).status).toBe('SUSPENDED');
    // The individual restore queues it for a fresh review rather than publishing it
    // straight back out — restoring an owner is not an admin's review of each listing.
    const restored = await post(admin, `admin/properties/${id}/moderate`, { action: 'RESTORE' });
    expect(restored.body.status).toBe('SUBMITTED');
    expect((await guest(`properties/${slug}`)).status).toBe(404);
    expect((await post(admin, `admin/properties/${id}/moderate`, { action: 'APPROVE' })).body.status).toBe('PUBLISHED');
    expect((await guest(`properties/${slug}`)).status).toBe(200);
  });

  it('resolves a report and files it under its outcome', async () => {
    const owner = await makeOwner();
    const { id } = await publishListing(owner);
    const reporter = await register(`rep_${uniq()}@ex.bz`);
    expect((await post(reporter.cookies, `property-seeker/report/${id}`, { reason: 'INCORRECT_INFO', note: 'The photos show a different house.' })).status).toBe(201);

    const open = (await get(admin, 'admin/properties/reports?status=OPEN')).body;
    const report = open.find((r: { listingId: string }) => r.listingId === id);
    expect(report).toBeTruthy();

    expect((await post(admin, `admin/properties/reports/${report.id}/resolve`, { status: 'ACTIONED', note: 'Owner asked to correct the photos.' })).status).toBe(201);
    // Filed under its outcome, and no longer open.
    expect((await get(admin, 'admin/properties/reports?status=ACTIONED')).body.some((r: { id: string }) => r.id === report.id)).toBe(true);
    expect((await get(admin, 'admin/properties/reports?status=OPEN')).body.some((r: { id: string }) => r.id === report.id)).toBe(false);
  });

  it('appends price history on a real price change and only then', async () => {
    const owner = await makeOwner();
    const c = await post(owner.cookies, 'property-owner/listings', {
      purpose: 'FOR_SALE', propertyType: 'LAND', title: `Priced ${uniq()}`,
      description: 'A parcel of land whose asking price will move before it is listed.',
      priceMinor: 5000000, district: 'TOLEDO',
    });
    const id = c.body.id;
    const history = () => ctx.prisma.propertyPriceHistory.count({ where: { listingId: id } });
    expect(await history()).toBe(1); // the creation price is history's first entry
    expect((await patch(owner.cookies, `property-owner/listings/${id}`, { priceMinor: 4500000 })).status).toBe(200);
    expect(await history()).toBe(2);
    // A non-price edit must not fabricate a price event.
    expect((await patch(owner.cookies, `property-owner/listings/${id}`, { title: `Priced Again ${uniq()}` })).status).toBe(200);
    expect(await history()).toBe(2);
    // Re-stating the SAME price is not a change either.
    expect((await patch(owner.cookies, `property-owner/listings/${id}`, { priceMinor: 4500000 })).status).toBe(200);
    expect(await history()).toBe(2);
  });

  it('walks the viewing machine through its legal spine and slams every terminal door', async () => {
    const owner = await makeOwner();
    const { id } = await publishListing(owner);
    const seeker = await register(`vw_${uniq()}@ex.bz`);
    const future = () => new Date(Date.now() + 3 * 86400000).toISOString();

    // REQUESTED → PROPOSED → RESCHEDULED → CONFIRMED → COMPLETED.
    const a = (await post(seeker.cookies, 'property-seeker/viewing-requests', { listingId: id, requestedDate: future(), requestedTime: '09:00' })).body;
    for (const step of [
      { status: 'PROPOSED', note: 'Could we do the afternoon instead?' },
      { status: 'RESCHEDULED' },
      { status: 'CONFIRMED', confirmedDate: future(), confirmedTime: '15:00' },
      { status: 'COMPLETED' },
    ]) {
      const r = await post(owner.cookies, `property-owner/viewings/${a.id}/transition`, step);
      expect(r.body.status).toBe(step.status);
    }
    // COMPLETED is terminal.
    expect((await post(owner.cookies, `property-owner/viewings/${a.id}/transition`, { status: 'CANCELLED' })).status).toBe(400);

    // DECLINED is terminal too — and skipping straight to COMPLETED from
    // REQUESTED is not a legal move.
    const b = (await post(seeker.cookies, 'property-seeker/viewing-requests', { listingId: id, requestedDate: future(), requestedTime: '11:00' })).body;
    expect((await post(owner.cookies, `property-owner/viewings/${b.id}/transition`, { status: 'COMPLETED' })).status).toBe(400);
    expect((await post(owner.cookies, `property-owner/viewings/${b.id}/transition`, { status: 'DECLINED' })).body.status).toBe('DECLINED');
    expect((await post(owner.cookies, `property-owner/viewings/${b.id}/transition`, { status: 'CONFIRMED', confirmedDate: future(), confirmedTime: '10:00' })).status).toBe(400);
  });
});

describe('agent assignment + admin gating', () => {
  it('owner assigns an agent who accepts and can then manage the listing', async () => {
    const owner = await makeOwner();
    const agent = await makeAgent();
    const c = await post(owner.cookies, 'property-owner/listings', { purpose: 'FOR_RENT', propertyType: 'CONDO', title: `Assign ${uniq()}`, description: 'A condo the owner wants an agent to manage on their behalf.', priceMinor: 200000, rentalPeriod: 'MONTH', district: 'BELIZE' });
    const id = c.body.id;
    // before assignment the agent cannot see it
    expect((await get(agent.cookies, `real-estate-agent/listings/${id}`)).status).toBe(404);
    expect((await post(owner.cookies, `property-owner/listings/${id}/assign-agent`, { agentProfileId: agent.agentProfileId })).status).toBe(201);
    const asg = await get(agent.cookies, 'real-estate-agent/assignments');
    expect(asg.body.length).toBeGreaterThanOrEqual(1);
    const asgId = asg.body[0].id;
    expect((await post(agent.cookies, `real-estate-agent/assignments/${asgId}/accept`)).status).toBe(201);
    // now the agent can manage it
    expect((await get(agent.cookies, `real-estate-agent/listings/${id}`)).status).toBe(200);
  });

  it('assigns an agent by SLUG — the identifier the public directory actually exposes — exactly as assigning by id does', async () => {
    const owner = await makeOwner();
    const agent = await makeAgent();
    const slug = (await ctx.prisma.realEstateAgentProfile.findUniqueOrThrow({ where: { id: agent.agentProfileId } })).slug;
    const c = await post(owner.cookies, 'property-owner/listings', { purpose: 'FOR_RENT', propertyType: 'CONDO', title: `Assign by slug ${uniq()}`, description: 'A condo the owner wants an agent to manage on their behalf.', priceMinor: 200000, rentalPeriod: 'MONTH', district: 'BELIZE' });
    const id = c.body.id;
    expect((await post(owner.cookies, `property-owner/listings/${id}/assign-agent`, { agentSlug: slug })).status).toBe(201);
    const asg = await get(agent.cookies, 'real-estate-agent/assignments');
    expect(asg.body.length).toBeGreaterThanOrEqual(1);
  });

  it('refuses both agentProfileId and agentSlug together, and neither at all', async () => {
    const owner = await makeOwner();
    const agent = await makeAgent();
    const c = await post(owner.cookies, 'property-owner/listings', { purpose: 'FOR_RENT', propertyType: 'CONDO', title: `Assign both ${uniq()}`, description: 'A condo the owner wants an agent to manage on their behalf.', priceMinor: 200000, rentalPeriod: 'MONTH', district: 'BELIZE' });
    const id = c.body.id;
    expect((await post(owner.cookies, `property-owner/listings/${id}/assign-agent`, { agentProfileId: agent.agentProfileId, agentSlug: 'whatever' })).status).toBe(400);
    expect((await post(owner.cookies, `property-owner/listings/${id}/assign-agent`, {})).status).toBe(400);
  });

  it('refuses a bad agentProfileId and an equally bad agentSlug with the SAME status and message — a slug that resolves to nothing, or to an unapproved or inactive agent, must not become a softer door', async () => {
    const owner = await makeOwner();
    const c = await post(owner.cookies, 'property-owner/listings', { purpose: 'FOR_RENT', propertyType: 'CONDO', title: `Assign refused ${uniq()}`, description: 'A condo the owner wants an agent to manage on their behalf.', priceMinor: 200000, rentalPeriod: 'MONTH', district: 'BELIZE' });
    const id = c.body.id;

    // Nonexistent identifier, either shape.
    const byBadId = await post(owner.cookies, `property-owner/listings/${id}/assign-agent`, { agentProfileId: 'cl0000000000000000000000' });
    const byBadSlug = await post(owner.cookies, `property-owner/listings/${id}/assign-agent`, { agentSlug: `no-such-agent-${uniq()}` });
    expect(byBadId.status).toBe(400);
    expect(byBadSlug.status).toBe(400);
    expect(byBadSlug.body.message).toEqual(byBadId.body.message);

    // A real agent, but not APPROVED yet.
    const pendingAgent = await makeAgent();
    await ctx.prisma.realEstateAgentProfile.update({ where: { id: pendingAgent.agentProfileId }, data: { approvalStatus: 'PENDING' } });
    const pendingSlug = (await ctx.prisma.realEstateAgentProfile.findUniqueOrThrow({ where: { id: pendingAgent.agentProfileId } })).slug;
    const byPendingId = await post(owner.cookies, `property-owner/listings/${id}/assign-agent`, { agentProfileId: pendingAgent.agentProfileId });
    const byPendingSlug = await post(owner.cookies, `property-owner/listings/${id}/assign-agent`, { agentSlug: pendingSlug });
    expect(byPendingId.status).toBe(400);
    expect(byPendingSlug.status).toBe(400);
    expect(byPendingSlug.body.message).toEqual(byPendingId.body.message);

    // A real, APPROVED agent, but deactivated.
    const inactiveAgent = await makeAgent();
    await ctx.prisma.realEstateAgentProfile.update({ where: { id: inactiveAgent.agentProfileId }, data: { isActive: false } });
    const inactiveSlug = (await ctx.prisma.realEstateAgentProfile.findUniqueOrThrow({ where: { id: inactiveAgent.agentProfileId } })).slug;
    const byInactiveId = await post(owner.cookies, `property-owner/listings/${id}/assign-agent`, { agentProfileId: inactiveAgent.agentProfileId });
    const byInactiveSlug = await post(owner.cookies, `property-owner/listings/${id}/assign-agent`, { agentSlug: inactiveSlug });
    expect(byInactiveId.status).toBe(400);
    expect(byInactiveSlug.status).toBe(400);
    expect(byInactiveSlug.body.message).toEqual(byInactiveId.body.message);
  });

  it('gates admin moderation + property documents behind permissions', async () => {
    const owner = await makeOwner();
    const { id } = await publishListing(owner);
    const cust = await register(`c3_${uniq()}@ex.bz`);
    expect((await post(cust.cookies, `property-seeker/report/${id}`, { reason: 'SCAM' })).status).toBe(201);
    expect((await get(cust.cookies, 'admin/properties')).status).toBe(403);
    expect((await get(admin, 'admin/properties')).status).toBe(200);
    expect((await get(admin, 'admin/properties/reports')).body.some((r: { listingId: string }) => r.listingId === id)).toBe(true);
    // an admin WITHOUT property_documents.read cannot read private docs
    const limited = await seedLimitedAdmin(ctx.prisma, `la_${uniq()}@ex.bz`, ['properties.read', 'properties.moderate']);
    const lc = await login(limited.email, limited.password);
    expect((await get(lc, `admin/properties/${id}/documents`)).status).toBe(403);
    expect((await get(admin, 'admin/properties/analytics')).status).toBe(200);
  });

  // MDF-758: property_owners.read, property_owners.moderate and
  // property_reports.read had no refusal test anywhere in this file -- the
  // actor above (['properties.read', 'properties.moderate']) is a different
  // namespace and never exercises any of the three. Each weaker actor below
  // holds that same properties.* pair, never the owner/report-specific
  // permission under test, so the 403 proves the right permission is gating
  // the right route.
  it('MDF-758: admin/properties/owners requires property_owners.read, not properties.read', async () => {
    const owner = await makeOwner();
    const ownerProfileId = (await ctx.prisma.propertyOwnerProfile.findFirstOrThrow({ where: { userId: owner.userId } })).id;

    const limited = await seedLimitedAdmin(ctx.prisma, `po_read_ro_${uniq()}@ex.bz`, ['properties.read', 'properties.moderate']);
    const lc = await login(limited.email, limited.password);
    expect((await get(lc, 'admin/properties/owners')).status).toBe(403);
    expect((await get(lc, `admin/properties/owners/${ownerProfileId}`)).status).toBe(403);

    const granted = await seedLimitedAdmin(ctx.prisma, `po_read_ok_${uniq()}@ex.bz`, ['properties.read', 'property_owners.read']);
    const gc = await login(granted.email, granted.password);
    expect((await get(gc, 'admin/properties/owners')).status).toBe(200);
    const detail = await get(gc, `admin/properties/owners/${ownerProfileId}`);
    expect(detail.status).toBe(200);
    expect(detail.body.id).toBe(ownerProfileId);
  });

  it('MDF-758: admin/properties/owners/:id/suspend requires property_owners.moderate, not properties.moderate', async () => {
    const owner = await makeOwner();
    const ownerProfileId = (await ctx.prisma.propertyOwnerProfile.findFirstOrThrow({ where: { userId: owner.userId } })).id;

    const limited = await seedLimitedAdmin(ctx.prisma, `po_mod_ro_${uniq()}@ex.bz`, ['properties.read', 'properties.moderate']);
    const lc = await login(limited.email, limited.password);
    expect((await post(lc, `admin/properties/owners/${ownerProfileId}/suspend`, { reason: 'test' })).status).toBe(403);

    const granted = await seedLimitedAdmin(ctx.prisma, `po_mod_ok_${uniq()}@ex.bz`, ['properties.read', 'property_owners.read', 'property_owners.moderate']);
    const gc = await login(granted.email, granted.password);
    const res = await post(gc, `admin/properties/owners/${ownerProfileId}/suspend`, { reason: 'test' });
    expect(res.status).toBe(201);
    expect(res.body.approvalStatus).toBe('SUSPENDED');
  });

  it('MDF-758: admin/properties/reports requires property_reports.read, not properties.read', async () => {
    const owner = await makeOwner();
    const { id } = await publishListing(owner);
    const cust = await register(`po_rep_${uniq()}@ex.bz`);
    expect((await post(cust.cookies, `property-seeker/report/${id}`, { reason: 'SCAM' })).status).toBe(201);

    const limited = await seedLimitedAdmin(ctx.prisma, `po_rep_ro_${uniq()}@ex.bz`, ['properties.read', 'properties.moderate']);
    const lc = await login(limited.email, limited.password);
    expect((await get(lc, 'admin/properties/reports')).status).toBe(403);

    const granted = await seedLimitedAdmin(ctx.prisma, `po_rep_ok_${uniq()}@ex.bz`, ['properties.read', 'property_reports.read']);
    const gc = await login(granted.email, granted.password);
    const res = await get(gc, 'admin/properties/reports');
    expect(res.status).toBe(200);
    expect(res.body.some((r: { listingId: string }) => r.listingId === id)).toBe(true);
  });
});

/**
 * The two dead statuses stay dead (BMPL-163).
 *
 * PropertyStatus permits APPROVED and UNDER_REVIEW, but no code path writes
 * either: moderation reviews from SUBMITTED and its APPROVE lands directly on
 * PUBLISHED. The danger is that guard lists already half-expect both values,
 * which is exactly how a state sneaks in unreviewed. This suite walks EVERY
 * status-writing action the API offers and then asserts, over the status
 * column AND the append-only status history that every transition records,
 * that neither value was ever produced. If a future writer makes one
 * reachable, this fails — and that failure is the review trigger, on purpose.
 */
describe('dead listing statuses stay dead (BMPL-163)', () => {
  it('walks every lifecycle action; APPROVED and UNDER_REVIEW never occur', async () => {
    const owner = await makeOwner();

    // The full review loop: submit, more-info, resubmit, approve — landing on
    // PUBLISHED, never APPROVED — then under offer, then sold.
    const sale = await post(owner.cookies, 'property-owner/listings', {
      purpose: 'FOR_SALE', propertyType: 'HOUSE', title: `Deadstate Sale ${uniq()}`,
      description: 'A wonderful family home with a garden and sea views, close to town.',
      priceMinor: 25000000, district: 'BELIZE', locality: 'Belize City', exactAddress: '1 Pin Lane',
    });
    expect(sale.status).toBe(201);
    const saleId = sale.body.id;
    expect((await post(owner.cookies, `property-owner/listings/${saleId}/submit`)).body.status).toBe('SUBMITTED');
    expect((await post(admin, `admin/properties/${saleId}/moderate`, { action: 'REQUEST_INFO', reason: 'Add photos of the garden.' })).body.status).toBe('MORE_INFO_REQUIRED');
    expect((await post(owner.cookies, `property-owner/listings/${saleId}/submit`)).body.status).toBe('SUBMITTED');
    const approved = await post(admin, `admin/properties/${saleId}/moderate`, { action: 'APPROVE' });
    expect(approved.body.status).toBe('PUBLISHED'); // the key line: approval IS publication
    expect((await post(owner.cookies, `property-owner/listings/${saleId}/status`, { action: 'UNDER_OFFER' })).body.status).toBe('UNDER_OFFER');
    expect((await post(owner.cookies, `property-owner/listings/${saleId}/status`, { action: 'SOLD' })).body.status).toBe('SOLD');

    // The rental outcome.
    const rental = await publishListing(owner, { purpose: 'FOR_RENT', rentalPeriod: 'MONTH', title: `Deadstate Rental ${uniq()}` });
    expect((await post(owner.cookies, `property-owner/listings/${rental.id}/status`, { action: 'RENTED' })).body.status).toBe('RENTED');

    // Admin suspend / restore (back for review, not straight to public) / approve / unpublish, then owner archive.
    const churn = await publishListing(owner, { title: `Deadstate Churn ${uniq()}` });
    expect((await post(admin, `admin/properties/${churn.id}/moderate`, { action: 'SUSPEND', reason: 'Complaint received.' })).body.status).toBe('SUSPENDED');
    expect((await post(admin, `admin/properties/${churn.id}/moderate`, { action: 'RESTORE' })).body.status).toBe('SUBMITTED');
    expect((await post(admin, `admin/properties/${churn.id}/moderate`, { action: 'APPROVE' })).body.status).toBe('PUBLISHED');
    expect((await post(admin, `admin/properties/${churn.id}/moderate`, { action: 'UNPUBLISH', reason: 'Owner request.' })).body.status).toBe('WITHDRAWN');
    expect((await post(owner.cookies, `property-owner/listings/${churn.id}/status`, { action: 'ARCHIVE' })).body.status).toBe('ARCHIVED');

    // Rejection, and the owner walking away from a live listing.
    const rejected = await post(owner.cookies, 'property-owner/listings', {
      purpose: 'FOR_SALE', propertyType: 'LAND', title: `Deadstate Reject ${uniq()}`,
      description: 'A parcel of land with road access and utilities nearby, ready to build.',
      priceMinor: 5000000, district: 'CAYO', locality: 'Belmopan', exactAddress: '2 Pin Lane',
    });
    expect((await post(owner.cookies, `property-owner/listings/${rejected.body.id}/submit`)).body.status).toBe('SUBMITTED');
    expect((await post(admin, `admin/properties/${rejected.body.id}/moderate`, { action: 'REJECT', reason: 'Not a real property.' })).body.status).toBe('REJECTED');
    const withdrawn = await publishListing(owner, { title: `Deadstate Withdraw ${uniq()}` });
    expect((await post(owner.cookies, `property-owner/listings/${withdrawn.id}/status`, { action: 'WITHDRAW' })).body.status).toBe('WITHDRAWN');

    // The pin, over everything this database has ever seen in this run: the
    // status column, and the history rows every transition writes — no row,
    // from any test in this file, ever held either dead value.
    expect(await ctx.prisma.propertyListing.count({ where: { status: { in: ['APPROVED', 'UNDER_REVIEW'] } } })).toBe(0);
    expect(await ctx.prisma.propertyStatusHistory.count({ where: { OR: [
      { toStatus: { in: ['APPROVED', 'UNDER_REVIEW'] } },
      { fromStatus: { in: ['APPROVED', 'UNDER_REVIEW'] } },
    ] } })).toBe(0);
  });
});

/**
 * Notification event codes (BMPL-149): every one of these used to reuse the
 * marketplace's PRODUCT_MODERATED, so notification analytics could not tell a
 * real-estate event from a product one. The protected state is the stored
 * `event` column on the notification row, asserted directly rather than the
 * 200/201 the action already returns.
 */
describe('notification event codes are property-specific, not PRODUCT_MODERATED (BMPL-149)', () => {
  async function latestEvent(userId: string) {
    const row = await ctx.prisma.notificationRecipient.findFirstOrThrow({
      where: { userId },
      include: { notification: true },
      orderBy: { id: 'desc' },
    });
    return row.notification.event;
  }

  // Proves the row was created strictly after `sinceId`, rather than merely
  // that it is the latest — for a caller checking two actions on the same
  // user whose notifications can share an event value (BMPL-242: the
  // SUSPEND-after-APPROVE case below). `sinceId` is a required string, not
  // an optional one that falls back to the unscoped query above when
  // nullish — the caller normalizes its own snapshot to '' (`before?.id ??
  // ''`), exactly as workflows.integration.spec.ts (BMPL-237) does, so
  // there is no nullish path here for the protection to silently disable
  // itself through. See that file for why an `id: { gt }` comparison on a
  // cuid() tracks creation order.
  async function newEvent(userId: string, sinceId: string) {
    const row = await ctx.prisma.notificationRecipient.findFirstOrThrow({
      where: { userId, id: { gt: sinceId } },
      include: { notification: true },
      orderBy: { id: 'asc' },
    });
    return row.notification.event;
  }

  async function latestCategory(userId: string) {
    const row = await ctx.prisma.notificationRecipient.findFirstOrThrow({
      where: { userId },
      include: { notification: true },
      orderBy: { id: 'desc' },
    });
    return row.notification.category;
  }

  it('submission tells admins, and moderation tells the owner, with their own events', async () => {
    const owner = await makeOwner();
    const create = await post(owner.cookies, 'property-owner/listings', {
      purpose: 'FOR_SALE', propertyType: 'HOUSE', title: `Event Villa ${uniq()}`,
      description: 'A wonderful family home with a garden and sea views, close to town.',
      priceMinor: 25000000, district: 'BELIZE', locality: 'Belize City', exactAddress: '1 Event Lane',
    });
    expect(create.status).toBe(201);
    expect((await post(owner.cookies, `property-owner/listings/${create.body.id}/submit`)).status).toBe(201);
    expect(await latestEvent(adminUserId)).toBe('ADMIN_PROPERTY_LISTING_SUBMITTED');
    // BMPL-212: this admin alert used to override its category to PROPERTY,
    // which the admin console's default "System & moderation" view (ADMIN_ALERT
    // + SECURITY only) never shows — the alert was invisible unless an admin
    // manually switched to Property or All. notifyAdmins' own default is
    // correct; the bug was overriding it, so this asserts the un-overridden
    // value directly on the stored row, not just that the request succeeded.
    expect(await latestCategory(adminUserId)).toBe('ADMIN_ALERT');

    const mod = await post(admin, `admin/properties/${create.body.id}/moderate`, { action: 'APPROVE' });
    expect(mod.status).toBe(201);
    // APPROVE routes through notifyListers -> PROPERTY_LISTING_STATUS_CHANGED
    // for the admin-driven path (SUSPEND below is the same helper, no
    // exceptUserId, so it also lands on the owner directly). Both actions
    // share that one event value (properties.service.ts's notifyListers),
    // so an unscoped "latest" lookup after SUSPEND could not tell its own
    // notification apart from APPROVE's leftover row above — snapshot
    // before SUSPEND and require the row found to be newer (BMPL-242).
    const beforeSuspend = await ctx.prisma.notificationRecipient.findFirst({
      where: { userId: owner.userId },
      orderBy: { id: 'desc' },
    });
    expect((await post(admin, `admin/properties/${create.body.id}/moderate`, { action: 'SUSPEND' })).status).toBe(201);
    expect(await newEvent(owner.userId, beforeSuspend?.id ?? '')).toBe('PROPERTY_LISTING_STATUS_CHANGED');
  });

  it('an agent invitation and its acceptance each carry their own event', async () => {
    const owner = await makeOwner();
    const { id } = await publishListing(owner);
    const agent = await makeAgent();

    expect((await post(owner.cookies, `property-owner/listings/${id}/assign-agent`, { agentProfileId: agent.agentProfileId })).status).toBe(201);
    expect(await latestEvent(agent.userId)).toBe('PROPERTY_ASSIGNMENT_INVITED');

    const asg = await get(agent.cookies, 'real-estate-agent/assignments');
    const asgId = asg.body[0].id;
    expect((await post(agent.cookies, `real-estate-agent/assignments/${asgId}/accept`)).status).toBe(201);
    expect(await latestEvent(owner.userId)).toBe('PROPERTY_ASSIGNMENT_ACCEPTED');
  });

  it('an enquiry, its closure, a viewing request and its update each carry their own event', async () => {
    const owner = await makeOwner();
    const { id } = await publishListing(owner);
    const seeker = await register(`ev_seeker_${uniq()}@ex.bz`);

    const enq = await post(seeker.cookies, 'property-seeker/enquiries', { listingId: id, type: 'PRICE', message: 'Is the price negotiable?' });
    expect(enq.status).toBe(201);
    expect(await latestEvent(owner.userId)).toBe('PROPERTY_ENQUIRY_CREATED');

    expect((await post(owner.cookies, `property-owner/enquiries/${enq.body.id}/close`)).status).toBe(201);
    expect(await latestEvent(seeker.userId)).toBe('PROPERTY_ENQUIRY_CLOSED');

    const vr = await post(seeker.cookies, 'property-seeker/viewing-requests', { listingId: id, requestedDate: new Date(Date.now() + 86400000).toISOString(), requestedTime: '10:00' });
    expect(vr.status).toBe(201);
    expect(await latestEvent(owner.userId)).toBe('PROPERTY_VIEWING_REQUESTED');

    expect((await post(owner.cookies, `property-owner/viewings/${vr.body.id}/transition`, { status: 'CONFIRMED', confirmedDate: new Date(Date.now() + 86400000).toISOString(), confirmedTime: '10:00' })).status).toBe(201);
    expect(await latestEvent(seeker.userId)).toBe('PROPERTY_VIEWING_UPDATED');
  });

  it('a reported listing tells admins under its own event, not the settlement-failure code (BMPL-214)', async () => {
    const owner = await makeOwner();
    const { id } = await publishListing(owner);
    const reporter = await register(`ev_reporter_${uniq()}@ex.bz`);
    expect((await post(reporter.cookies, `property-seeker/report/${id}`, { reason: 'SCAM' })).status).toBe(201);
    expect(await latestEvent(adminUserId)).toBe('PROPERTY_LISTING_REPORTED');
  });
});

describe('owner revokes an agent assignment (MDF-1306)', () => {
  async function listingWithAgent(accept = true) {
    const owner = await makeOwner();
    const agent = await makeAgent();
    const c = await post(owner.cookies, 'property-owner/listings', { purpose: 'FOR_RENT', propertyType: 'CONDO', title: `Revoke ${uniq()}`, description: 'A condo the owner wants an agent to manage on their behalf.', priceMinor: 200000, rentalPeriod: 'MONTH', district: 'BELIZE' });
    const id = c.body.id as string;
    const asg = await post(owner.cookies, `property-owner/listings/${id}/assign-agent`, { agentProfileId: agent.agentProfileId });
    expect(asg.status).toBe(201);
    const asgId = asg.body.assignments[0].id as string;
    if (accept) expect((await post(agent.cookies, `real-estate-agent/assignments/${asgId}/accept`)).status).toBe(201);
    return { owner, agent, id, asgId };
  }
  const revoke = (cookies: string[], id: string, asgId: string, body: object = {}) => post(cookies, `property-owner/listings/${id}/assignments/${asgId}/revoke`, body);

  it('removes the accepted agent: assignment ENDED, listing back to the owner, agent loses access, agent is notified', async () => {
    const { owner, agent, id, asgId } = await listingWithAgent();
    expect((await get(agent.cookies, `real-estate-agent/listings/${id}`)).status).toBe(200);
    const r = await revoke(owner.cookies, id, asgId, { reason: 'changing agents' });
    expect(r.status).toBe(200);
    expect(r.body.agent).toBeNull();
    expect(r.body.assignments.find((a: { id: string }) => a.id === asgId)).toMatchObject({ status: 'ENDED' });
    expect(r.body.assignments.find((a: { id: string }) => a.id === asgId).endedAt).toBeTruthy();
    expect(typeof r.body.openViewingCount).toBe('number');
    expect(typeof r.body.openEnquiryCount).toBe('number');
    expect((await get(agent.cookies, `real-estate-agent/listings/${id}`)).status).toBe(404);
    expect((await get(owner.cookies, `property-owner/listings/${id}`)).status).toBe(200);
    const audit = await ctx.prisma.auditLog.findFirst({ where: { action: 'PROPERTY_ASSIGNMENT_CHANGED', AND: [{ newValue: { path: ['assignmentId'], equals: asgId } }, { newValue: { path: ['status'], equals: 'ENDED' } }] } });
    expect(audit?.newValue).toMatchObject({ by: 'OWNER', reason: 'changing agents' });
    const note = await ctx.prisma.notification.findFirst({ where: { event: 'PROPERTY_ASSIGNMENT_ENDED' }, orderBy: { createdAt: 'desc' } });
    expect(note?.body).toContain('The owner ended your assignment');
    const again = await revoke(owner.cookies, id, asgId);
    expect(again.status).toBe(400);
    expect(again.body.message).toBe('This assignment has already ended.');
  });

  it('withdraws a PENDING invite without touching the listing', async () => {
    const { owner, agent, id, asgId } = await listingWithAgent(false);
    const r = await revoke(owner.cookies, id, asgId);
    expect(r.status).toBe(200);
    expect(r.body.assignments.find((a: { id: string }) => a.id === asgId).status).toBe('ENDED');
    expect((await ctx.prisma.propertyListing.findUniqueOrThrow({ where: { id } })).agentProfileId).toBeNull();
    expect((await post(agent.cookies, `real-estate-agent/assignments/${asgId}/accept`)).status).toBe(400);
  });

  it('is owner-only, masks a stranger, and its errors are verbatim', async () => {
    const { owner, agent, id, asgId } = await listingWithAgent();
    const other = await makeOwner();
    // a plain agent never reaches the route (role guard); an agent who ALSO holds the owner role reaches the service and is refused there
    expect((await revoke(agent.cookies, id, asgId)).status).toBe(403);
    await ctx.prisma.userRole.create({ data: { userId: agent.userId, roleCode: 'PROPERTY_OWNER', status: 'APPROVED', approvedAt: new Date() } });
    const dual = await login((await ctx.prisma.user.findUniqueOrThrow({ where: { id: agent.userId } })).email, 'CustomerPass123');
    expect((await put(dual, 'property-owner/profile', { legalName: `Dual ${uniq()}` })).status).toBe(200);
    const byAgent = await revoke(dual, id, asgId);
    expect(byAgent.status).toBe(403);
    expect(byAgent.body.message).toBe('Only the listing owner can revoke an agent.');
    const byStranger = await revoke(other.cookies, id, asgId);
    expect(byStranger.status).toBe(404);
    expect(byStranger.body.message).toBe('Listing not found.');
    const wrong = await revoke(owner.cookies, id, 'does-not-exist');
    expect(wrong.status).toBe(404);
    expect(wrong.body.message).toBe('Assignment not found.');
    expect((await revoke(owner.cookies, id, asgId, { reason: 'x'.repeat(501) })).status).toBe(400);
    expect((await ctx.prisma.propertyListingAssignment.findUniqueOrThrow({ where: { id: asgId } })).status).toBe('ACCEPTED');
    expect((await request(ctx.server).post(`/api/property-owner/listings/${id}/assignments/${asgId}/revoke`).send({})).status).toBe(401);
  });

  it('works even when the agent is suspended, and does NOT cancel a confirmed viewing', async () => {
    const { owner, agent, id, asgId } = await listingWithAgent();
    expect((await post(owner.cookies, `property-owner/listings/${id}/submit`)).status).toBeLessThan(400);
    await post(admin, `admin/properties/${id}/moderate`, { action: 'APPROVE' });
    const seeker = await register(`vs_${uniq()}@ex.bz`);
    const vr = await post(seeker.cookies, 'property-seeker/viewing-requests', { listingId: id, requestedDate: new Date(Date.now() + 86400000).toISOString(), requestedTime: '10:00', message: 'hi' });
    expect(vr.status).toBe(201);
    const vid = vr.body.id as string;
    expect((await post(owner.cookies, `property-owner/viewings/${vid}/transition`, { status: 'CONFIRMED', confirmedDate: new Date(Date.now() + 86400000).toISOString(), confirmedTime: '10:00' })).status).toBe(201);
    await ctx.prisma.realEstateAgentProfile.update({ where: { id: agent.agentProfileId }, data: { approvalStatus: 'SUSPENDED' } });
    const r = await revoke(owner.cookies, id, asgId);
    expect(r.status).toBe(200);
    expect(r.body.openViewingCount).toBe(1);
    expect((await ctx.prisma.propertyViewingRequest.findUniqueOrThrow({ where: { id: vid } })).status).toBe('CONFIRMED');
  });
});

/**
 * STALE-AGENCYID-HANDOFF: `acceptAssignment` writes `listing.agencyId` from the NEW agent's own
 * `agencyId` every time a new agent accepts — never leaves the previous agent's agency sitting there.
 * The agency-less direction is the one a `?? undefined` write would get wrong: Prisma omits an
 * `undefined` field from the update entirely, so the listing's `agencyId` column would keep
 * whatever it already held instead of being cleared. `agency.service.ts`'s own listing count and
 * `property-discovery.service.ts`'s own search filter both read this field directly, so a stale
 * value is a real, public misattribution — an agency publicly listing/counting a property it has
 * nothing to do with — not an internal bookkeeping detail.
 */
describe('agent hand-off always rewrites the listing\'s agencyId (no stale attribution survives)', () => {
  async function agentWithAgency() {
    const agent = await makeAgent();
    const mgr = await register(`mgr_${uniq()}@ex.bz`);
    const agency = await ctx.prisma.agencyProfile.create({
      data: { managerUserId: mgr.userId, name: `Agency ${uniq()}`, slug: `agency-${uniq()}`, contactEmail: `ag_${uniq()}@ex.bz`, approvalStatus: 'APPROVED' },
    });
    await ctx.prisma.realEstateAgentProfile.update({ where: { id: agent.agentProfileId }, data: { agencyId: agency.id } });
    return { agent, agencyId: agency.id };
  }
  async function handOff(owner: { cookies: string[] }, id: string, agent: { cookies: string[]; agentProfileId: string }) {
    const asg = await post(owner.cookies, `property-owner/listings/${id}/assign-agent`, { agentProfileId: agent.agentProfileId });
    expect(asg.status).toBe(201);
    const asgId = asg.body.assignments[0].id as string;
    expect((await post(agent.cookies, `real-estate-agent/assignments/${asgId}/accept`)).status).toBe(201);
  }
  const listingAgencyId = async (id: string) => (await ctx.prisma.propertyListing.findUniqueOrThrow({ where: { id } })).agencyId;

  it('A (agency X) hands off to B (no agency): agencyId goes to null, not stuck at X', async () => {
    const owner = await makeOwner();
    const { agent: agentA, agencyId: agencyX } = await agentWithAgency();
    const agentB = await makeAgent();
    const c = await post(owner.cookies, 'property-owner/listings', { purpose: 'FOR_RENT', propertyType: 'CONDO', title: `Handoff ${uniq()}`, description: 'A condo the owner wants an agent to manage on their behalf.', priceMinor: 200000, rentalPeriod: 'MONTH', district: 'BELIZE' });
    const id = c.body.id as string;

    await handOff(owner, id, agentA);
    expect(await listingAgencyId(id)).toBe(agencyX);

    await handOff(owner, id, agentB);
    // The one that matters: NOT "is not agencyX" (a wrong-but-different value would also pass that),
    // and NOT a falsy check (0/"" would also pass) -- the field itself must be exactly null.
    expect(await listingAgencyId(id)).toBeNull();
    expect((await ctx.prisma.propertyListing.findUniqueOrThrow({ where: { id } })).agentProfileId).toBe(agentB.agentProfileId);
  });

  it('the other direction still works: B (no agency) hands off to C (agency Y) and Y is written, not skipped', async () => {
    const owner = await makeOwner();
    const agentB = await makeAgent();
    const { agent: agentC, agencyId: agencyY } = await agentWithAgency();
    const c = await post(owner.cookies, 'property-owner/listings', { purpose: 'FOR_RENT', propertyType: 'CONDO', title: `Handoff ${uniq()}`, description: 'A condo the owner wants an agent to manage on their behalf.', priceMinor: 200000, rentalPeriod: 'MONTH', district: 'BELIZE' });
    const id = c.body.id as string;

    await handOff(owner, id, agentB);
    expect(await listingAgencyId(id)).toBeNull();

    await handOff(owner, id, agentC);
    expect(await listingAgencyId(id)).toBe(agencyY);
  });
});

describe('a removed or replaced agent can read but no longer send on enquiry threads', () => {
  async function enquiryThread(agent: { cookies: string[] }, owner: { cookies: string[] }, asgFlow: 'revoke' | 'replace') {
    const c = await post(owner.cookies, 'property-owner/listings', { purpose: 'FOR_RENT', propertyType: 'CONDO', title: `Thread ${uniq()}`, description: 'A condo the owner wants an agent to manage on their behalf.', priceMinor: 200000, rentalPeriod: 'MONTH', district: 'BELIZE' });
    const id = c.body.id as string;
    const asg = await post(owner.cookies, `property-owner/listings/${id}/assign-agent`, { agentProfileId: (agent as unknown as { agentProfileId: string }).agentProfileId });
    const asgId = asg.body.assignments[0].id as string;
    expect((await post(agent.cookies, `real-estate-agent/assignments/${asgId}/accept`)).status).toBe(201);
    expect((await post(owner.cookies, `property-owner/listings/${id}/submit`)).status).toBeLessThan(400);
    await post(admin, `admin/properties/${id}/moderate`, { action: 'APPROVE' });
    const seeker = await register(`es_${uniq()}@ex.bz`);
    const enq = await post(seeker.cookies, 'property-seeker/enquiries', { listingId: id, type: 'PRICE', message: 'Is the price negotiable?' });
    expect(enq.status).toBe(201);
    const conv = await ctx.prisma.conversation.findFirstOrThrow({ where: { contextType: 'PROPERTY_ENQUIRY', contextId: enq.body.id } });
    // while they represent the listing the agent can send
    expect((await post(agent.cookies, `conversations/${conv.id}/messages`, { body: 'Yes, a little.' })).status).toBe(201);
    return { id, asgId, conv, seeker, asgFlow };
  }

  it('revoked agent: read kept, send refused; the owner and the enquirer can still send', async () => {
    const owner = await makeOwner();
    const agent = await makeAgent();
    const t = await enquiryThread(agent, owner, 'revoke');
    expect((await post(owner.cookies, `property-owner/listings/${t.id}/assignments/${t.asgId}/revoke`, {})).status).toBe(200);
    expect((await get(agent.cookies, `conversations/${t.conv.id}`)).status).toBe(200);
    const send = await post(agent.cookies, `conversations/${t.conv.id}/messages`, { body: 'still me?' });
    expect(send.status).toBe(403);
    expect((await post(t.seeker.cookies, `conversations/${t.conv.id}/messages`, { body: 'anyone there?' })).status).toBe(201);
    expect((await post(owner.cookies, `conversations/${t.conv.id}/messages`, { body: 'I handle this now.' })).status).toBe(201);
    // the participant row is kept, only send is cleared
    const row = await ctx.prisma.conversationParticipant.findFirstOrThrow({ where: { conversationId: t.conv.id, userId: agent.userId } });
    expect(row.canSend).toBe(false);
  });

  it('replaced agent: read kept, send refused once another agent accepts', async () => {
    const owner = await makeOwner();
    const first = await makeAgent();
    const second = await makeAgent();
    const t = await enquiryThread(first, owner, 'replace');
    const asg2 = await post(owner.cookies, `property-owner/listings/${t.id}/assign-agent`, { agentProfileId: second.agentProfileId });
    const asg2Id = asg2.body.assignments[0].id as string;
    expect((await post(second.cookies, `real-estate-agent/assignments/${asg2Id}/accept`)).status).toBe(201);
    expect((await get(first.cookies, `conversations/${t.conv.id}`)).status).toBe(200);
    expect((await post(first.cookies, `conversations/${t.conv.id}/messages`, { body: 'still me?' })).status).toBe(403);
  });
});

describe('enquiry thread handover when the lister changes', () => {
  async function thread() {
    const owner = await makeOwner();
    const agent = await makeAgent();
    const c = await post(owner.cookies, 'property-owner/listings', { purpose: 'FOR_RENT', propertyType: 'CONDO', title: `Handover ${uniq()}`, description: 'A condo the owner wants an agent to manage on their behalf.', priceMinor: 200000, rentalPeriod: 'MONTH', district: 'BELIZE' });
    const id = c.body.id as string;
    const asg = await post(owner.cookies, `property-owner/listings/${id}/assign-agent`, { agentProfileId: agent.agentProfileId });
    const asgId = asg.body.assignments[0].id as string;
    expect((await post(agent.cookies, `real-estate-agent/assignments/${asgId}/accept`)).status).toBe(201);
    expect((await post(owner.cookies, `property-owner/listings/${id}/submit`)).status).toBeLessThan(400);
    await post(admin, `admin/properties/${id}/moderate`, { action: 'APPROVE' });
    const seeker = await register(`hs_${uniq()}@ex.bz`);
    const enq = await post(seeker.cookies, 'property-seeker/enquiries', { listingId: id, type: 'PRICE', message: 'Is the price negotiable?' });
    expect(enq.status).toBe(201);
    const conv = await ctx.prisma.conversation.findFirstOrThrow({ where: { contextType: 'PROPERTY_ENQUIRY', contextId: enq.body.id } });
    return { owner, agent, id, asgId, seeker, conv };
  }
  const systemLines = (conversationId: string) => ctx.prisma.message.findMany({ where: { conversationId, type: 'SYSTEM' }, orderBy: { createdAt: 'asc' } });
  const messageAlerts = (userId: string) => ctx.prisma.notification.count({ where: { event: 'MESSAGE_RECEIVED', recipients: { some: { userId } } } });

  it('after a revoke the owner is a participant, sees a neutral SYSTEM line, and is notified of the enquirer\'s next message', async () => {
    const t = await thread();
    const ownerUser = (await ctx.prisma.propertyOwnerProfile.findFirstOrThrow({ where: { listings: { some: { id: t.id } } } })).userId;
    expect(await ctx.prisma.conversationParticipant.count({ where: { conversationId: t.conv.id, userId: ownerUser } })).toBe(0);
    expect((await post(t.owner.cookies, `property-owner/listings/${t.id}/assignments/${t.asgId}/revoke`, {})).status).toBe(200);
    const row = await ctx.prisma.conversationParticipant.findFirstOrThrow({ where: { conversationId: t.conv.id, userId: ownerUser } });
    expect(row).toMatchObject({ role: 'LISTER', canSend: true });
    const lines = await systemLines(t.conv.id);
    const last = lines[lines.length - 1]!.body;
    expect(last).toBe('This listing is now handled by the owner.');
    const agentName = (await ctx.prisma.realEstateAgentProfile.findUniqueOrThrow({ where: { id: t.agent.agentProfileId } })).displayName;
    expect(last).not.toContain(agentName);
    const before = await messageAlerts(ownerUser);
    expect((await post(t.seeker.cookies, `conversations/${t.conv.id}/messages`, { body: 'Hello? Anyone there?' })).status).toBe(201);
    expect(await messageAlerts(ownerUser)).toBe(before + 1);
  });

  it('after a replace the new agent is a participant with a SYSTEM line and is notified', async () => {
    const t = await thread();
    const second = await makeAgent();
    const asg2 = await post(t.owner.cookies, `property-owner/listings/${t.id}/assign-agent`, { agentProfileId: second.agentProfileId });
    expect((await post(second.cookies, `real-estate-agent/assignments/${asg2.body.assignments[0].id}/accept`)).status).toBe(201);
    expect(await ctx.prisma.conversationParticipant.count({ where: { conversationId: t.conv.id, userId: second.userId, role: 'LISTER' } })).toBe(1);
    const lines = await systemLines(t.conv.id);
    expect(lines[lines.length - 1]!.body).toBe('This listing is now handled by a new agent.');
    const before = await messageAlerts(second.userId);
    expect((await post(t.seeker.cookies, `conversations/${t.conv.id}/messages`, { body: 'Hello?' })).status).toBe(201);
    expect(await messageAlerts(second.userId)).toBe(before + 1);
  });
});

describe('MDF-1719: an absurdly large priceMin/priceMax must 400, never 500', () => {
  it('GET /properties?priceMax=<absurd digit string> is a 400, not a raw 500 from BigInt(Infinity)', async () => {
    const res = await guest(`properties?priceMax=${'9'.repeat(320)}`);
    expect(res.status).toBe(400);
    expect(res.body.message).toContain('priceMax is too large.');
  });

  it('the same guard applies to priceMin', async () => {
    const res = await guest(`properties?priceMin=${'9'.repeat(320)}`);
    expect(res.status).toBe(400);
  });

  it('an ordinary price range still searches normally', async () => {
    const res = await guest('properties?priceMin=100000&priceMax=500000');
    expect(res.status).toBe(200);
    expect(res.body).toHaveProperty('items');
  });
});

// MDF-758: real_estate_agents.read and real_estate_agents.moderate had zero
// test coverage anywhere -- no test called any admin/properties/agents route
// at all, not even a happy-path super-admin call. Placed at the end of the
// file, deliberately away from the hunks #1277/#1286/#1288 already touch in
// this file, per god's instruction to avoid a conflict on rebase.
describe('MDF-758: admin/properties/agents permission coverage', () => {
  it('admin/properties/agents requires real_estate_agents.read, not properties.read', async () => {
    const agent = await makeAgent();

    const adminList = await get(admin, 'admin/properties/agents');
    expect(adminList.status).toBe(200);
    expect(adminList.body.some((a: { id: string }) => a.id === agent.agentProfileId)).toBe(true);

    const limited = await seedLimitedAdmin(ctx.prisma, `rea_read_ro_${uniq()}@ex.bz`, ['properties.read']);
    const lc = await login(limited.email, limited.password);
    expect((await get(lc, 'admin/properties/agents')).status).toBe(403);
    expect((await get(lc, `admin/properties/agents/${agent.agentProfileId}`)).status).toBe(403);

    const granted = await seedLimitedAdmin(ctx.prisma, `rea_read_ok_${uniq()}@ex.bz`, ['properties.read', 'real_estate_agents.read']);
    const gc = await login(granted.email, granted.password);
    expect((await get(gc, 'admin/properties/agents')).status).toBe(200);
    const detail = await get(gc, `admin/properties/agents/${agent.agentProfileId}`);
    expect(detail.status).toBe(200);
    expect(detail.body.id).toBe(agent.agentProfileId);
  });

  it('admin/properties/agents/:id/suspend requires real_estate_agents.moderate, not properties.moderate', async () => {
    const agent = await makeAgent();

    const limited = await seedLimitedAdmin(ctx.prisma, `rea_mod_ro_${uniq()}@ex.bz`, ['properties.read', 'properties.moderate']);
    const lc = await login(limited.email, limited.password);
    expect((await post(lc, `admin/properties/agents/${agent.agentProfileId}/suspend`, { reason: 'test' })).status).toBe(403);

    const granted = await seedLimitedAdmin(ctx.prisma, `rea_mod_ok_${uniq()}@ex.bz`, ['real_estate_agents.read', 'real_estate_agents.moderate']);
    const gc = await login(granted.email, granted.password);
    const res = await post(gc, `admin/properties/agents/${agent.agentProfileId}/suspend`, { reason: 'test' });
    expect(res.status).toBe(201);
    expect(res.body.approvalStatus).toBe('SUSPENDED');
  });
});

describe('confirmImage() image-count cap under a real race (MDF-1827)', () => {
  /**
   * confirmImage() is a genuine count cap (MAX_PROPERTY_IMAGES) with no marker and no
   * unique constraint behind it — same shape as the cap this method's OWN status
   * transition three lines below already guards correctly with a claim (updateMany +
   * count check). Fill to one below the cap directly (this test is about the cap's
   * atomicity, not about exercising dozens of real uploads), then race the calls that
   * would all read the same pre-cap count without the lock. Twenty racers, not two —
   * measured empirically on the sibling cap/CAS races in jobs.integration.spec.ts: two
   * callers alone passed by accident against the unfixed code too often to prove anything.
   */
  it('twenty concurrent image confirms only let one claim the last slot', async () => {
    // MDF-1827 (round 2): this test used to generate its 20 racing keys with a REAL
    // presigned PUT per racer (chunked 4-at-a-time), and confirmImage() itself then
    // calls storage.headObject() — ALSO real — between its count and its create,
    // fired 20-way concurrently by the race below. CI's MinIO is a bare, unlimited
    // `docker run`, and god's report on MDF-1827 is that it drops connections
    // (ECONNRESET) under the race's 20-way concurrent HEAD specifically. Measured
    // directly on the sibling résumé race in jobs.integration.spec.ts (not inferred):
    // the chunked real-PUT SETUP phase alone — before the race ever starts —
    // reproduced the identical ECONNRESET locally in roughly half of a half-dozen
    // runs, so the setup upload is a second, independent real dependency on MinIO
    // surviving concurrency, not only the race's own HEAD calls.
    //
    // The race's SUBJECT is the Postgres count-then-create guard; nothing in it reads
    // the uploaded bytes, so neither real call is load-bearing for what this test
    // asserts — both are incidental plumbing confirmImage happens to pass through.
    // Removed both: `storage.buildKey()` is the exact, no-network key-generation call
    // `presignUpload` itself makes, so these 20 keys are real-shaped without a real
    // upload; `headObject` is stubbed to return metadata consistent with the PNG this
    // test would otherwise have PUT for real. Their real behaviour against MinIO is
    // already proven — serially, with no stub, on the SAME storage namespace — by
    // the non-racing image upload/confirm round-trips earlier in this file (line 237).
    const storage = ctx.app.get(StorageService);
    const headSpy = vi.spyOn(storage, 'headObject').mockResolvedValue({ contentType: 'image/png', sizeBytes: PNG.length });
    let listingId = '';
    try {
      // MDF-1827 (round 4): confirmImage's claim is now one bare `UPDATE ...
      // RETURNING`, not a FOR UPDATE transaction — fast enough that a
      // single-shot 20-way race can finish before
      // raceOverSeparateConnections' pg_stat_activity poll ever samples 2+
      // backends active at once (measured directly on the sibling résumé
      // race in jobs.integration.spec.ts: a real run threw
      // "peakConcurrentActive=1 observed=false" at 387ms). That is an
      // inconclusive run per raceWithRequiredOverlap's own doc, not a
      // failing assertion — so this follows that doc's documented answer
      // (`raceTrialWithOverlapRetry`, MDF-1828) rather than a one-shot
      // `raceWithRequiredOverlap`: retry the whole trial, fresh listing
      // included, until the database proves genuine overlap.
      const probe = await raceTrialWithOverlapRetry(async () => {
        const owner = await makeOwner();
        const c = await post(owner.cookies, 'property-owner/listings', {
          purpose: 'FOR_SALE', propertyType: 'HOUSE', title: `Image Cap Race ${uniq()}`,
          description: 'A listing used only to exercise the image-count cap under a race.', priceMinor: 20000000, district: 'BELIZE',
        });
        expect(c.status).toBe(201);
        const id = c.body.id;
        listingId = id;

        await ctx.prisma.propertyImage.createMany({
          data: Array.from({ length: MAX_PROPERTY_IMAGES - 1 }, (_, i) => ({ listingId: id, storageKey: `filler/${id}/${i}`, position: i, isPrimary: i === 0 })),
        });
        // imageCount is now the cap's own source of truth (confirmImage reads
        // IT, not a live propertyImage count) — this fixture writes image rows
        // directly via Prisma, bypassing the service entirely, so it must also
        // keep the shadow counter honest or the race below would be racing
        // against a stale cap.
        await ctx.prisma.propertyListing.update({ where: { id }, data: { imageCount: { increment: MAX_PROPERTY_IMAGES - 1 } } });

        const prefix = STORAGE_PREFIX.propertyImage(id);
        const keys = Array.from({ length: 20 }, (_, i) => storage.buildKey(prefix, `race-${i}.png`));
        return raceOverSeparateConnections(
          ctx.prisma,
          keys.map((key) => () => post(owner.cookies, `property-owner/listings/${id}/images`, { storageKey: key })),
        );
      });
      const oks = probe.responses.filter((r) => r.status === 201);
      for (const r of probe.responses) if (r.status !== 201) expect(r.status).toBe(400);
      expect(oks).toHaveLength(1);
    } finally {
      headSpy.mockRestore();
    }

    const count = await ctx.prisma.propertyImage.count({ where: { listingId } });
    expect(count).toBe(MAX_PROPERTY_IMAGES);
    // MDF-1827 (round 4): imageCount is the cap's own source of truth now —
    // after a genuine 20-way burst it must still equal the real row count,
    // not just happen to cap the row count at MAX_PROPERTY_IMAGES.
    const refreshedListing = await ctx.prisma.propertyListing.findUniqueOrThrow({ where: { id: listingId } });
    expect(refreshedListing.imageCount).toBe(MAX_PROPERTY_IMAGES);
  });

  /**
   * MDF-1827 (round 4): confirmImage()'s claim (an atomic UPDATE ... RETURNING
   * against imageCount) and its create are two separate statements, not one
   * transaction — the same deliberate trade confirmResume() makes, and it
   * needs the same proof: a create that fails AFTER a successful claim must
   * not leave imageCount permanently inflated. Forced here with a REAL
   * failure (a duplicate storageKey, which propertyImage's own unique
   * constraint refuses) rather than a mock, so this proves the actual
   * compensating code path, not a stand-in for it. Unlike confirmResume(),
   * confirmImage() catches P2002 and returns 400 rather than letting it
   * surface as a raw 500 — the compensation runs either way, in the same
   * catch block, before that translation happens.
   */
  it('an image create that fails after a successful claim gives its slot back (MDF-1827 round 4)', async () => {
    const owner = await makeOwner();
    const c = await post(owner.cookies, 'property-owner/listings', {
      purpose: 'FOR_SALE', propertyType: 'HOUSE', title: `Image Cap Compensation ${uniq()}`,
      description: 'A listing used only to exercise the image-count compensating decrement.', priceMinor: 20000000, district: 'BELIZE',
    });
    expect(c.status).toBe(201);
    const listingId = c.body.id;
    const before = (await ctx.prisma.propertyListing.findUniqueOrThrow({ where: { id: listingId } })).imageCount;

    const storage = ctx.app.get(StorageService);
    const prefix = STORAGE_PREFIX.propertyImage(listingId);
    const dupeKey = storage.buildKey(prefix, 'dupe.png');
    const headSpy = vi.spyOn(storage, 'headObject').mockResolvedValue({ contentType: 'image/png', sizeBytes: PNG.length });
    try {
      // First confirm with this key succeeds and claims a slot for real.
      const first = await post(owner.cookies, `property-owner/listings/${listingId}/images`, { storageKey: dupeKey });
      expect(first.status).toBe(201);

      // Second confirm reuses the SAME storageKey — the claim succeeds (the
      // counter has no idea the key is a duplicate), but the create then hits
      // propertyImage's own `storageKey @unique` and fails for real.
      const second = await post(owner.cookies, `property-owner/listings/${listingId}/images`, { storageKey: dupeKey });
      expect(second.status).toBe(400);
    } finally {
      headSpy.mockRestore();
    }

    const afterRowCount = await ctx.prisma.propertyImage.count({ where: { listingId } });
    const afterListing = await ctx.prisma.propertyListing.findUniqueOrThrow({ where: { id: listingId } });
    // Exactly one image was actually created (the first call) on top of
    // whatever existed before — the second call's claim was given back, not
    // left inflated.
    expect(afterRowCount).toBe(before + 1);
    expect(afterListing.imageCount).toBe(before + 1);
  });
});
