/**
 * A job page that was public must still present correctly once the job is over:
 * GET /jobs/:slug returns an explicit availability (OPEN | EXPIRED | CLOSED) for a
 * published-past-deadline or closed listing, applying is still refused server-side,
 * and every non-public state (draft, archived, suspended employer) still 404s.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { bootApp, cookiesOf, resetDb, seedRoles, seedSuperAdmin, type TestContext } from './helpers';

let ctx: TestContext;
let admin: string[];
let employer: string[];
let seeker: string[];
let seq = 0;
const uniq = () => `${(seq += 1).toString(36)}${Date.now().toString(36)}`;
const post = (c: string[], p: string, b: object = {}) => request(ctx.server).post(`/api/${p}`).set('Cookie', c).send(b);
const guest = (p: string) => request(ctx.server).get(`/api/${p}`);

async function login(email: string, pw: string) {
  const r = await request(ctx.server).post('/api/auth/login').send({ email, password: pw });
  expect(r.status).toBe(201);
  return cookiesOf(r);
}
async function account(prefix: string, role?: 'EMPLOYER') {
  const email = `${prefix}_${uniq()}@ex.bz`;
  expect((await request(ctx.server).post('/api/auth/register').send({ email, password: 'CustomerPass123', firstName: 'C', lastName: 'U', acceptedTerms: true })).status).toBe(201);
  const userId = (await ctx.prisma.user.findUniqueOrThrow({ where: { email } })).id;
  if (role) await ctx.prisma.userRole.create({ data: { userId, roleCode: role, status: 'APPROVED', approvedAt: new Date() } });
  return login(email, 'CustomerPass123');
}
async function publish() {
  const c = await post(employer, 'employer/jobs', { title: `Role ${uniq()}`, employmentType: 'FULL_TIME', description: 'Build things. '.repeat(5), workArrangement: 'ONSITE', district: 'BELIZE' });
  expect(c.status).toBe(201);
  expect((await post(employer, `employer/jobs/${c.body.id}/submit`)).body.status).toBe('SUBMITTED');
  expect((await post(admin, `admin/jobs/${c.body.id}/moderate`, { action: 'APPROVE' })).body.status).toBe('PUBLISHED');
  return { id: c.body.id as string, slug: c.body.slug as string };
}

beforeAll(async () => {
  ctx = await bootApp();
  await resetDb(ctx.prisma);
  await seedRoles(ctx.prisma);
  const a = await seedSuperAdmin(ctx.prisma);
  admin = await login(a.email, a.password);
  employer = await account('emp', 'EMPLOYER');
  expect((await request(ctx.server).put('/api/employer/profile').set('Cookie', employer).send({ companyName: `Acme ${uniq()}`, contactEmail: `hr${uniq()}@acme.bz` })).status).toBe(200);
  seeker = await account('seek');
});
afterAll(async () => { await ctx.app.close(); });

describe('public job detail availability', () => {
  it('reports OPEN, EXPIRED and CLOSED, and applying is refused for the latter two', async () => {
    const open = await publish();
    const expired = await publish();
    const closed = await publish();
    await ctx.prisma.jobListing.update({ where: { id: expired.id }, data: { applicationDeadline: new Date(Date.now() - 3 * 86_400_000) } });
    expect((await post(employer, `employer/jobs/${closed.id}/close`)).body.status).toBe('CLOSED');

    const o = (await guest(`jobs/${open.slug}`)).body;
    expect(o.availability).toBe('OPEN');
    expect(o.applicationsOpen).toBe(true);
    const e = await guest(`jobs/${expired.slug}`);
    expect(e.status).toBe(200);
    expect(e.body.availability).toBe('EXPIRED');
    expect(e.body.applicationsOpen).toBe(false);
    const c = await guest(`jobs/${closed.slug}`);
    expect(c.status).toBe(200);
    expect(c.body.availability).toBe('CLOSED');
    expect(c.body.applicationsOpen).toBe(false);

    // still refused server-side
    expect((await post(seeker, 'job-seeker/applications', { jobId: expired.id })).status).toBe(400);
    expect((await post(seeker, 'job-seeker/applications', { jobId: closed.id })).status).toBe(404);

    // and neither appears in search
    const search = (await guest('jobs')).body.items.map((j: { id: string }) => j.id);
    expect(search).toContain(open.id);
    expect(search).not.toContain(expired.id);
    expect(search).not.toContain(closed.id);
  });

  it('still 404s for a draft, an archived job, and a job of a suspended employer', async () => {
    const draft = await post(employer, 'employer/jobs', { title: `Draft ${uniq()}`, employmentType: 'FULL_TIME', description: 'Not yet. '.repeat(6) });
    expect((await guest(`jobs/${draft.body.slug}`)).status).toBe(404);

    const archived = await publish();
    expect((await post(employer, `employer/jobs/${archived.id}/close`)).body.status).toBe('CLOSED');
    expect((await post(employer, `employer/jobs/${archived.id}/archive`)).body.status).toBe('ARCHIVED');
    expect((await guest(`jobs/${archived.slug}`)).status).toBe(404);

    const live = await publish();
    const profileId = (await ctx.prisma.employerProfile.findFirstOrThrow({})).id;
    expect((await post(admin, `admin/jobs/employers/${profileId}/suspend`, { reason: 'availability test' })).status).toBe(201);
    expect((await guest(`jobs/${live.slug}`)).status).toBe(404);
  });
});
