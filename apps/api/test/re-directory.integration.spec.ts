/**
 * Public agent / agency directories (RE-DIRECTORY-API). Only APPROVED (and, for agents, active)
 * participants are listed, filters narrow the DATABASE query, pages are stable, and nothing private
 * (email, phone, exact address) reaches the payload.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { bootApp, cookiesOf, resetDb, seedRoles, type TestContext } from './helpers';

let ctx: TestContext;
let seq = 0;
const uniq = () => `${(seq += 1).toString(36)}${Date.now().toString(36)}`;
const pub = (p: string) => request(ctx.server).get(`/api/properties/${p}`);

async function agentUser(name: string) {
  const email = `dir_${uniq()}@ex.bz`;
  expect((await request(ctx.server).post('/api/auth/register').send({ email, password: 'CustomerPass123', firstName: 'A', lastName: 'G', acceptedTerms: true })).status).toBe(201);
  const userId = (await ctx.prisma.user.findUniqueOrThrow({ where: { email } })).id;
  await ctx.prisma.userRole.create({ data: { userId, roleCode: 'REAL_ESTATE_AGENT', status: 'APPROVED', approvedAt: new Date() } });
  const cookies = cookiesOf(await request(ctx.server).post('/api/auth/login').send({ email, password: 'CustomerPass123' }));
  expect((await request(ctx.server).put('/api/real-estate-agent/profile').set('Cookie', cookies).send({ displayName: name })).status).toBe(200);
  return { userId, cookies, agent: await ctx.prisma.realEstateAgentProfile.findUniqueOrThrow({ where: { userId } }) };
}
const approve = (id: string, data: object = {}) => ctx.prisma.realEstateAgentProfile.update({ where: { id }, data: { approvalStatus: 'APPROVED', ...data } });

beforeAll(async () => {
  ctx = await bootApp();
  await resetDb(ctx.prisma);
  await seedRoles(ctx.prisma);
});
afterAll(async () => { await ctx.app.close(); });

describe('agent directory', () => {
  it('lists only approved, active agents and filters by district, specialty and name in the database', async () => {
    const tag = uniq();
    const ok = await agentUser(`Zed ${tag} Approved`);
    await approve(ok.agent.id, { serviceDistricts: ['CAYO'], specialties: ['LAND'], email: 'private@ex.bz', phone: '555-0100' });
    const other = await agentUser(`Yan ${tag} Elsewhere`);
    await approve(other.agent.id, { serviceDistricts: ['TOLEDO'], specialties: ['COMMERCIAL'] });
    const suspended = await agentUser(`Suspended ${tag}`);
    await approve(suspended.agent.id, { serviceDistricts: ['CAYO'], approvalStatus: 'SUSPENDED' });
    const inactive = await agentUser(`Inactive ${tag}`);
    await approve(inactive.agent.id, { serviceDistricts: ['CAYO'], isActive: false });

    const all = await pub(`agents?q=${tag}`);
    expect(all.status).toBe(200);
    expect(all.body.items.map((i: { slug: string }) => i.slug).sort()).toEqual([ok.agent.slug, other.agent.slug].sort());
    expect(all.body.total).toBe(2);

    const cayo = await pub(`agents?q=${tag}&district=CAYO`);
    expect(cayo.body.items.map((i: { slug: string }) => i.slug)).toEqual([ok.agent.slug]); // narrowed by the query, and unapproved Cayo agents stay out
    expect(cayo.body.total).toBe(1);
    expect((await pub(`agents?q=${tag}&specialty=COMMERCIAL`)).body.items.map((i: { slug: string }) => i.slug)).toEqual([other.agent.slug]);
    expect((await pub(`agents?q=${tag}&district=CAYO&specialty=COMMERCIAL`)).body.total).toBe(0);
    expect((await pub('agents?district=ATLANTIS')).status).toBe(400);
    expect((await pub('agents?specialty=WIZARD')).status).toBe(400);

    // only fields the agent page already shows; nothing private or invented
    const item = cayo.body.items[0];
    expect(Object.keys(item).sort()).toEqual(['activeListings', 'agency', 'displayName', 'initials', 'photoUrl', 'serviceDistricts', 'slug', 'specialties', 'yearsExperience']);
    expect(JSON.stringify(cayo.body)).not.toMatch(/private@ex\.bz|555-0100|exactAddress/);
    expect(item.activeListings).toBe(0);
    // the detail page agrees with the directory about who is visible
    expect((await pub(`agents/${suspended.agent.slug}`)).status).toBe(404);
  });

  it('paginates stably: 21 approved agents split 20 + 1, no overlap, in name order', async () => {
    await resetDb(ctx.prisma);
    await seedRoles(ctx.prisma);
    const tag = uniq();
    const made: string[] = [];
    for (let i = 0; i < 21; i += 1) {
      const a = await agentUser(`Page ${tag} ${String(i).padStart(2, '0')}`);
      await approve(a.agent.id);
      made.push(a.agent.slug);
    }
    const p1 = await pub('agents?page=1');
    const p2 = await pub('agents?page=2');
    expect(p1.body.total).toBe(21);
    expect(p1.body.pageSize).toBe(20);
    expect(p1.body.items).toHaveLength(20);
    expect(p2.body.items).toHaveLength(1);
    const seen = [...p1.body.items, ...p2.body.items].map((i: { slug: string }) => i.slug);
    expect(new Set(seen).size).toBe(21);
    const names = [...p1.body.items, ...p2.body.items].map((i: { displayName: string }) => i.displayName);
    expect(names).toEqual(names.slice().sort());
    expect((await pub('agents?page=3')).body.items).toHaveLength(0);
    expect((await pub('agents?page=abc')).body.page).toBe(1);
  });
});

describe('agency directory', () => {
  it('lists only approved agencies, filters by district and name, paginates, and counts only real visible things', async () => {
    await resetDb(ctx.prisma);
    await seedRoles(ctx.prisma);
    const tag = uniq();
    const mk = async (name: string, district: 'CAYO' | 'TOLEDO', status: 'APPROVED' | 'SUSPENDED' | 'DRAFT') => {
      const m = await agentUser(`M ${name}`);
      return ctx.prisma.agencyProfile.create({ data: { managerUserId: m.userId, name, slug: `ag-${uniq()}`, contactEmail: 'secret@agency.bz', district, approvalStatus: status } });
    };
    const good = await mk(`Alpha ${tag}`, 'CAYO', 'APPROVED');
    const other = await mk(`Beta ${tag}`, 'TOLEDO', 'APPROVED');
    await mk(`Gamma ${tag}`, 'CAYO', 'SUSPENDED');
    await mk(`Delta ${tag}`, 'CAYO', 'DRAFT');
    // an approved agent and a suspended agent in Alpha: only the approved, active one counts
    const m1 = await agentUser('Member One');
    await approve(m1.agent.id, { agencyId: good.id });
    const m2 = await agentUser('Member Two');
    await approve(m2.agent.id, { agencyId: good.id, approvalStatus: 'SUSPENDED' });

    const all = await pub(`agencies?q=${tag}`);
    expect(all.status).toBe(200);
    expect(all.body.items.map((i: { slug: string }) => i.slug)).toEqual([good.slug, other.slug]); // name order; suspended and draft excluded
    expect(all.body.total).toBe(2);
    const cayo = await pub(`agencies?q=${tag}&district=CAYO`);
    expect(cayo.body.items.map((i: { slug: string }) => i.slug)).toEqual([good.slug]);
    expect(cayo.body.items[0].agentCount).toBe(1);
    expect(cayo.body.items[0].activeListings).toBe(0);
    expect(Object.keys(cayo.body.items[0]).sort()).toEqual(['activeListings', 'agentCount', 'city', 'description', 'district', 'logoUrl', 'name', 'slug']);
    expect(JSON.stringify(cayo.body)).not.toMatch(/secret@agency\.bz/);
    expect((await pub('agencies?district=ATLANTIS')).status).toBe(400);
    expect((await pub('agencies?page=2')).body.items).toHaveLength(0);
    expect((await pub(`agencies/${good.slug}`)).status).toBe(200); // directory entries open as pages
  });
});
