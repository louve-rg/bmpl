/**
 * An agent or agency page must not silently truncate. The old code did `take: 50` with no total, under a header
 * that showed the true count. The tests seed MORE than one page (51) so they fail against that code: a test that
 * seeds a handful and asserts a handful passes against the broken query and proves nothing.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { bootApp, cookiesOf, resetDb, seedRoles, type TestContext } from './helpers';

let ctx: TestContext;
let seq = 0;
const uniq = () => `${(seq += 1).toString(36)}${Date.now().toString(36)}`;
const get = (p: string) => request(ctx.server).get(`/api/properties/${p}`);

async function seed(total: number) {
  const mk = async (label: string, role: 'PROPERTY_OWNER' | 'REAL_ESTATE_AGENT') => {
    const email = `${label}_${uniq()}@ex.bz`;
    expect((await request(ctx.server).post('/api/auth/register').send({ email, password: 'CustomerPass123', firstName: 'P', lastName: 'G', acceptedTerms: true })).status).toBe(201);
    const userId = (await ctx.prisma.user.findUniqueOrThrow({ where: { email } })).id;
    await ctx.prisma.userRole.create({ data: { userId, roleCode: role, status: 'APPROVED', approvedAt: new Date() } });
    const cookies = cookiesOf(await request(ctx.server).post('/api/auth/login').send({ email, password: 'CustomerPass123' }));
    return { userId, cookies };
  };
  const owner = await mk('own', 'PROPERTY_OWNER');
  const agentU = await mk('agt', 'REAL_ESTATE_AGENT');
  const mgr = await mk('mgr', 'REAL_ESTATE_AGENT');
  expect((await request(ctx.server).put('/api/property-owner/profile').set('Cookie', owner.cookies).send({ legalName: `Owner ${uniq()}` })).status).toBe(200);
  expect((await request(ctx.server).put('/api/real-estate-agent/profile').set('Cookie', agentU.cookies).send({ displayName: `Agent ${uniq()}` })).status).toBe(200);
  expect((await request(ctx.server).put('/api/real-estate-agent/agency').set('Cookie', mgr.cookies).send({ name: `Agency ${uniq()}`, contactEmail: `ag${uniq()}@x.bz` })).status).toBe(200);
  await ctx.prisma.propertyOwnerProfile.update({ where: { userId: owner.userId }, data: { approvalStatus: 'APPROVED' } });
  const agent = await ctx.prisma.realEstateAgentProfile.update({ where: { userId: agentU.userId }, data: { approvalStatus: 'APPROVED' } });
  const agency = await ctx.prisma.agencyProfile.update({ where: { managerUserId: mgr.userId }, data: { approvalStatus: 'APPROVED' } });
  const c = await request(ctx.server).post('/api/property-owner/listings').set('Cookie', owner.cookies).send({
    purpose: 'FOR_SALE', propertyType: 'HOUSE', title: `Seed ${uniq()}`, description: 'A wonderful family home with a garden and sea views, close to town.', priceMinor: 25000000, district: 'BELIZE', locality: 'Belize City',
  });
  expect(c.status).toBe(201);
  const { id: _id, slug: _s, reference: _r, ...tmpl } = await ctx.prisma.propertyListing.findUniqueOrThrow({ where: { id: c.body.id } });
  await ctx.prisma.propertyListing.delete({ where: { id: c.body.id } });
  const base = Date.now();
  for (let i = 0; i < total; i += 1) {
    const t = uniq();
    await ctx.prisma.propertyListing.create({ data: { ...tmpl, title: `Home ${i}`, slug: `pg-${t}`, reference: `PG-${t}`, status: 'PUBLISHED', publishedAt: new Date(base - i * 1000), agentProfileId: agent.id, agencyId: agency.id } });
  }
  return { agent, agency };
}

beforeAll(async () => {
  ctx = await bootApp();
  await resetDb(ctx.prisma);
  await seedRoles(ctx.prisma);
});
afterAll(async () => { await ctx.app.close(); });

describe('agent and agency pages page honestly (51 listings)', () => {
  it.each([['agents', 'agent'], ['agencies', 'agency']] as const)('%s/:slug: total counts all 51, pages never repeat or skip a row', async (route, who) => {
    const { agent, agency } = await seed(51);
    const slug = who === 'agent' ? agent.slug : agency.slug;
    const p1 = await get(`${route}/${slug}`);
    expect(p1.status).toBe(200);
    expect(p1.body.total).toBe(51); // the old code had no total at all
    expect(p1.body.items).toHaveLength(50);
    expect(p1.body.listings).toBeUndefined(); // the one shape is `items`; the old duplicate is gone
    const p2 = await get(`${route}/${slug}?page=2`);
    expect(p2.body.total).toBe(51);
    expect(p2.body.items).toHaveLength(1); // the 51st listing, which the old take:50 could never return
    const small = [1, 2, 3].map((n) => get(`${route}/${slug}?limit=20&page=${n}`));
    const pages = await Promise.all(small);
    expect(pages.map((r) => r.body.items.length)).toEqual([20, 20, 11]);
    const ids = pages.flatMap((r) => r.body.items.map((i: { id: string }) => i.id));
    expect(new Set(ids).size).toBe(51); // no row twice, none missing
    expect(pages.every((r) => r.body.total === 51 && r.body.pageSize === 20)).toBe(true);
  });

  it('limit is bounded and total follows the same where-clause as the items', async () => {
    const { agent } = await seed(3);
    expect((await get(`agents/${agent.slug}?limit=1000`)).body.pageSize).toBe(50); // never raised past 50
    expect((await get(`agents/${agent.slug}?limit=0`)).body.pageSize).toBe(50);
    // take a listing off the public site: both the item count and the total drop together
    const one = await ctx.prisma.propertyListing.findFirstOrThrow({ where: { agentProfileId: agent.id } });
    await ctx.prisma.propertyListing.update({ where: { id: one.id }, data: { status: 'DRAFT' } });
    const r = await get(`agents/${agent.slug}`);
    expect(r.body.total).toBe(r.body.items.length);
    expect(r.body.total).toBe(2);
  });
});
