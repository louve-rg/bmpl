/**
 * Admin agency oversight (agencies.read / agencies.moderate, previously used by no route).
 * Proves: the list/detail read, suspend hides the agency page and its listings from the
 * public site WITHOUT changing any listing status, restore brings them back, both are
 * idempotent and audited once, and every authorization boundary refuses.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { bootApp, cookiesOf, resetDb, seedLimitedAdmin, seedRoles, seedSuperAdmin, type TestContext } from './helpers';

let ctx: TestContext;
let admin: string[];
let seq = 0;
const uniq = () => `${(seq += 1).toString(36)}${Date.now().toString(36)}`;

const get = (c: string[], p: string) => request(ctx.server).get(`/api/${p}`).set('Cookie', c);
const post = (c: string[], p: string, b: object = {}) => request(ctx.server).post(`/api/${p}`).set('Cookie', c).send(b);
const put = (c: string[], p: string, b: object = {}) => request(ctx.server).put(`/api/${p}`).set('Cookie', c).send(b);
const guest = (p: string) => request(ctx.server).get(`/api/${p}`);

async function login(email: string, pw: string) {
  const r = await request(ctx.server).post('/api/auth/login').send({ email, password: pw });
  expect(r.status).toBe(201);
  return cookiesOf(r);
}
async function register(email: string) {
  const r = await request(ctx.server).post('/api/auth/register').send({ email, password: 'CustomerPass123', firstName: 'C', lastName: 'U', acceptedTerms: true });
  expect(r.status).toBe(201);
  return { cookies: cookiesOf(r), userId: (await ctx.prisma.user.findUniqueOrThrow({ where: { email } })).id };
}
async function makeOwner() {
  const s = uniq();
  const u = await register(`own_${s}@ex.bz`);
  await ctx.prisma.userRole.create({ data: { userId: u.userId, roleCode: 'PROPERTY_OWNER', status: 'APPROVED', approvedAt: new Date() } });
  const cookies = await login(`own_${s}@ex.bz`, 'CustomerPass123');
  expect((await put(cookies, 'property-owner/profile', { legalName: `Owner ${s}` })).status).toBe(200);
  return { cookies, userId: u.userId };
}
/** An agent who creates an agency (the real product path), returning the agency row. */
async function makeAgency(approve = true) {
  const s = uniq();
  const u = await register(`agt_${s}@ex.bz`);
  await ctx.prisma.userRole.create({ data: { userId: u.userId, roleCode: 'REAL_ESTATE_AGENT', status: 'APPROVED', approvedAt: new Date() } });
  const cookies = await login(`agt_${s}@ex.bz`, 'CustomerPass123');
  expect((await put(cookies, 'real-estate-agent/profile', { displayName: `Agent ${s}` })).status).toBe(200);
  expect((await put(cookies, 'real-estate-agent/agency', { name: `Agency ${s}`, contactEmail: `agency_${s}@ex.bz` })).status).toBe(200);
  let agency = await ctx.prisma.agencyProfile.findFirstOrThrow({ where: { managerUserId: u.userId } });
  // ROLE-AUTHZ-VERDICT: a new agency is PENDING until an admin approves it
  if (approve) {
    expect((await post(admin, `admin/properties/agencies/${agency.id}/restore`, {})).status).toBe(201);
    agency = await ctx.prisma.agencyProfile.findFirstOrThrow({ where: { managerUserId: u.userId } });
  }
  return { cookies, userId: u.userId, agency };
}
async function publishListing(owner: { cookies: string[] }) {
  const c = await post(owner.cookies, 'property-owner/listings', {
    purpose: 'FOR_SALE', propertyType: 'HOUSE', title: `Villa ${uniq()}`,
    description: 'A wonderful family home with a garden and sea views, close to town.',
    priceMinor: 25000000, district: 'BELIZE', locality: 'Belize City',
  });
  expect(c.status).toBe(201);
  expect((await post(owner.cookies, `property-owner/listings/${c.body.id}/submit`)).body.status).toBe('SUBMITTED');
  const m = await post(admin, `admin/properties/${c.body.id}/moderate`, { action: 'APPROVE' });
  expect(m.body.status).toBe('PUBLISHED');
  return { id: c.body.id as string, slug: (await ctx.prisma.propertyListing.findUniqueOrThrow({ where: { id: c.body.id } })).slug };
}
const auditCount = (agencyId: string) =>
  ctx.prisma.auditLog.count({ where: { action: 'AGENCY_PROFILE_UPSERTED', AND: [{ newValue: { path: ['agencyId'], equals: agencyId } }, { newValue: { path: ['approvalStatus'], equals: 'SUSPENDED' } }] } });

beforeAll(async () => {
  ctx = await bootApp();
  await resetDb(ctx.prisma);
  await seedRoles(ctx.prisma);
  const a = await seedSuperAdmin(ctx.prisma);
  admin = await login(a.email, a.password);
});
afterAll(async () => { await ctx.app.close(); });

describe('admin agency oversight', () => {
  it('a new agency is PENDING and hidden until an admin approves it', async () => {
    const ag = await makeAgency(false);
    expect(ag.agency.approvalStatus).toBe('PENDING');
    expect((await guest(`properties/agencies/${ag.agency.slug}`)).status).toBe(404);
    expect((await get(admin, 'admin/properties/agencies?status=PENDING')).body.some((r: { id: string }) => r.id === ag.agency.id)).toBe(true);
    // editing the profile while pending does not approve it
    expect((await put(ag.cookies, 'real-estate-agent/agency', { name: `Renamed ${uniq()}`, contactEmail: 'x@ex.bz' })).status).toBe(200);
    expect((await ctx.prisma.agencyProfile.findUniqueOrThrow({ where: { id: ag.agency.id } })).approvalStatus).toBe('PENDING');
    const ok = await post(admin, `admin/properties/agencies/${ag.agency.id}/restore`, {});
    expect(ok.status).toBe(201);
    expect(ok.body.approvalStatus).toBe('APPROVED');
    const slug = (await ctx.prisma.agencyProfile.findUniqueOrThrow({ where: { id: ag.agency.id } })).slug;
    expect((await guest(`properties/agencies/${slug}`)).status).toBe(200);
  });

  it('lists and shows an agency, with counts and no storage keys', async () => {
    const ag = await makeAgency();
    const list = await get(admin, 'admin/properties/agencies');
    expect(list.status).toBe(200);
    const row = list.body.find((r: { id: string }) => r.id === ag.agency.id);
    expect(row).toMatchObject({ name: ag.agency.name, approvalStatus: 'APPROVED', agentCount: 0, listingCount: 0 });
    expect((await get(admin, 'admin/properties/agencies?status=SUSPENDED')).body.some((r: { id: string }) => r.id === ag.agency.id)).toBe(false);
    const detail = await get(admin, `admin/properties/agencies/${ag.agency.id}`);
    expect(detail.status).toBe(200);
    expect(detail.body.id).toBe(ag.agency.id);
    expect(detail.body).not.toHaveProperty('logoKey');
    expect(detail.body).not.toHaveProperty('bannerKey');
    expect((await get(admin, 'admin/properties/agencies/does-not-exist')).status).toBe(404);
  });

  it('suspend hides the agency and its listings from the public site without changing listing status; restore brings them back', async () => {
    const ag = await makeAgency();
    const owner = await makeOwner();
    const { id, slug } = await publishListing(owner);
    await ctx.prisma.propertyListing.update({ where: { id }, data: { agencyId: ag.agency.id } });
    expect((await guest(`properties/agencies/${ag.agency.slug}`)).status).toBe(200);
    expect((await guest(`properties/${slug}`)).status).toBe(200);

    const sus = await post(admin, `admin/properties/agencies/${ag.agency.id}/suspend`, { reason: 'Complaint under review' });
    expect(sus.status).toBe(201);
    expect(sus.body.approvalStatus).toBe('SUSPENDED');
    expect((await guest(`properties/agencies/${ag.agency.slug}`)).status).toBe(404);
    expect((await guest(`properties/${slug}`)).status).toBe(404);
    const search = await guest('properties');
    expect(search.body.items.some((p: { id: string }) => p.id === id)).toBe(false);
    // nothing was deleted or re-statused
    expect((await ctx.prisma.propertyListing.findUniqueOrThrow({ where: { id } })).status).toBe('PUBLISHED');

    // idempotent: a second suspend writes no second audit row
    expect((await post(admin, `admin/properties/agencies/${ag.agency.id}/suspend`, {})).status).toBe(201);
    expect(await auditCount(ag.agency.id)).toBe(1);

    const res = await post(admin, `admin/properties/agencies/${ag.agency.id}/restore`, {});
    expect(res.status).toBe(201);
    expect(res.body.approvalStatus).toBe('APPROVED');
    expect((await guest(`properties/agencies/${ag.agency.slug}`)).status).toBe(200);
    expect((await guest(`properties/${slug}`)).status).toBe(200);
  });

  it('refuses every unauthorized caller on every agency route', async () => {
    const ag = await makeAgency();
    const cust = await register(`c_${uniq()}@ex.bz`);
    const readOnly = await seedLimitedAdmin(ctx.prisma, `ro_${uniq()}@ex.bz`, ['agencies.read']);
    const none = await seedLimitedAdmin(ctx.prisma, `no_${uniq()}@ex.bz`, ['properties.read']);
    const ro = await login(readOnly.email, readOnly.password);
    const nn = await login(none.email, none.password);

    expect((await guest('admin/properties/agencies')).status).toBe(401);
    for (const c of [cust.cookies, ag.cookies, nn]) {
      expect((await get(c, 'admin/properties/agencies')).status).toBe(403);
      expect((await get(c, `admin/properties/agencies/${ag.agency.id}`)).status).toBe(403);
      expect((await post(c, `admin/properties/agencies/${ag.agency.id}/suspend`, {})).status).toBe(403);
      expect((await post(c, `admin/properties/agencies/${ag.agency.id}/restore`, {})).status).toBe(403);
    }
    // read permission reads, but cannot moderate
    expect((await get(ro, 'admin/properties/agencies')).status).toBe(200);
    expect((await post(ro, `admin/properties/agencies/${ag.agency.id}/suspend`, {})).status).toBe(403);
    expect((await ctx.prisma.agencyProfile.findUniqueOrThrow({ where: { id: ag.agency.id } })).approvalStatus).toBe('APPROVED');
    expect((await post(admin, 'admin/properties/agencies/does-not-exist/suspend', {})).status).toBe(404);
  });

  /**
   * MDF-1815 tier 4: the refusal above only proves agencies.read is not
   * enough. Every actual suspend/restore call elsewhere in this file runs
   * as the full super-admin session. An actor holding EXACTLY
   * agencies.moderate (no agencies.read) closes that gap.
   */
  it('MDF-1815: exactly agencies.moderate (no agencies.read) is sufficient for suspend/restore', async () => {
    const ag = await makeAgency();
    const granted = await seedLimitedAdmin(ctx.prisma, `am_${uniq()}@ex.bz`, ['agencies.moderate']);
    const gc = await login(granted.email, granted.password);
    expect((await post(gc, `admin/properties/agencies/${ag.agency.id}/suspend`, { reason: 'Scoped-permission proof.' })).status).toBe(201);
    expect((await post(gc, `admin/properties/agencies/${ag.agency.id}/restore`, {})).status).toBe(201);
  });
});
