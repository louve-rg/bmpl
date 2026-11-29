/**
 * GET /jobs/companies: public, approved employers only, search + district filter,
 * paginated, openJobCount computed from live (published, not expired) listings.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { belizeCalendarDateKey } from '@bmpl/shared';
import { bootApp, cookiesOf, resetDb, seedRoles, seedSuperAdmin, type TestContext } from './helpers';

let ctx: TestContext;
let admin: string[];
let seq = 0;
const uniq = () => `${(seq += 1).toString(36)}${Date.now().toString(36)}`;
const post = (c: string[], p: string, b: object = {}) => request(ctx.server).post(`/api/${p}`).set('Cookie', c).send(b);
const guest = (p: string) => request(ctx.server).get(`/api/${p}`);

async function login(email: string, pw: string) {
  const r = await request(ctx.server).post('/api/auth/login').send({ email, password: pw });
  expect(r.status).toBe(201);
  return cookiesOf(r);
}
async function employer(companyName: string, district?: string) {
  const email = `emp_${uniq()}@ex.bz`;
  expect((await request(ctx.server).post('/api/auth/register').send({ email, password: 'CustomerPass123', firstName: 'C', lastName: 'U', acceptedTerms: true })).status).toBe(201);
  const userId = (await ctx.prisma.user.findUniqueOrThrow({ where: { email } })).id;
  await ctx.prisma.userRole.create({ data: { userId, roleCode: 'EMPLOYER', status: 'APPROVED', approvedAt: new Date() } });
  const cookies = await login(email, 'CustomerPass123');
  const r = await request(ctx.server).put('/api/employer/profile').set('Cookie', cookies).send({ companyName, contactEmail: `hr${uniq()}@acme.bz`, ...(district ? { district } : {}) });
  expect(r.status).toBe(200);
  const profile = await ctx.prisma.employerProfile.findFirstOrThrow({ where: { userId } });
  return { cookies, profile };
}
async function publish(cookies: string[], deadline?: Date) {
  const c = await post(cookies, 'employer/jobs', { title: `Role ${uniq()}`, employmentType: 'FULL_TIME', description: 'Build things. '.repeat(5), workArrangement: 'ONSITE', district: 'BELIZE' });
  expect((await post(cookies, `employer/jobs/${c.body.id}/submit`)).body.status).toBe('SUBMITTED');
  expect((await post(admin, `admin/jobs/${c.body.id}/moderate`, { action: 'APPROVE' })).body.status).toBe('PUBLISHED');
  if (deadline) await ctx.prisma.jobListing.update({ where: { id: c.body.id }, data: { applicationDeadline: deadline } });
}

beforeAll(async () => {
  ctx = await bootApp();
  await resetDb(ctx.prisma);
  await seedRoles(ctx.prisma);
  const a = await seedSuperAdmin(ctx.prisma);
  admin = await login(a.email, a.password);
});
afterAll(async () => { await ctx.app.close(); });

describe('public company directory', () => {
  it('lists approved employers only, filters, paginates, and counts only live jobs', async () => {
    const acme = await employer(`Acme Belize ${uniq()}`, 'CAYO');
    const zeta = await employer(`Zeta Works ${uniq()}`, 'BELIZE');
    const hidden = await employer(`Hidden Co ${uniq()}`);
    await ctx.prisma.employerProfile.update({ where: { id: acme.profile.id }, data: { approvalStatus: 'APPROVED' } });
    await ctx.prisma.employerProfile.update({ where: { id: zeta.profile.id }, data: { approvalStatus: 'APPROVED' } });
    await ctx.prisma.employerProfile.update({ where: { id: hidden.profile.id }, data: { approvalStatus: 'PENDING' } });

    await publish(acme.cookies);
    await publish(acme.cookies, new Date(Date.now() + 5 * 86_400_000));
    await publish(acme.cookies, new Date(`${belizeCalendarDateKey(new Date())}T00:00:00.000Z`)); // deadline = today in Belize: its own day is still open, must count
    await publish(acme.cookies, new Date(Date.now() - 3 * 86_400_000)); // expired: must not count

    const all = await guest('jobs/companies');
    expect(all.status).toBe(200);
    const names = all.body.items.map((i: { name: string }) => i.name);
    expect(names).toContain(acme.profile.companyName);
    expect(names).toContain(zeta.profile.companyName);
    expect(names).not.toContain(hidden.profile.companyName); // not approved
    expect(names).toEqual([...names].sort((a: string, b: string) => a.localeCompare(b)));
    const a = all.body.items.find((i: { slug: string }) => i.slug === acme.profile.slug);
    expect(a).toMatchObject({ name: acme.profile.companyName, district: 'CAYO', openJobCount: 3 });
    expect(Object.keys(a).sort()).toEqual(['city', 'district', 'industry', 'logoUrl', 'name', 'openJobCount', 'slug']);
    expect(all.body.items.find((i: { slug: string }) => i.slug === zeta.profile.slug).openJobCount).toBe(0);

    expect((await guest('jobs/companies?q=acme')).body.items.map((i: { slug: string }) => i.slug)).toEqual([acme.profile.slug]);
    expect((await guest('jobs/companies?district=BELIZE')).body.items.map((i: { slug: string }) => i.slug)).toEqual([zeta.profile.slug]);
    expect((await guest('jobs/companies?district=NOWHERE')).status).toBe(200); // ignored, not an error
    expect((await guest('jobs/companies?page=2')).body.items).toEqual([]);
    // the static route is not swallowed by the :slug detail route
    expect((await guest(`jobs/companies/${acme.profile.slug}`)).body.companyName).toBe(acme.profile.companyName);
  });
});
