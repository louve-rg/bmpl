/**
 * The application deadline is a DATE and includes its own day, to the end of that day in
 * Belize time. Every place that decides "is it past?" uses the one shared helper, so for a
 * given job the apply refusal, the public search and the public detail page always agree:
 *   deadline = Belize today      -> applying accepted, listed in search, detail OPEN
 *   deadline = Belize yesterday  -> applying refused,  absent from search, detail EXPIRED
 * (The exact end-of-day instant is pinned in packages/shared/src/jobs.test.ts.)
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { belizeCalendarDateKey } from '@bmpl/shared';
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
async function publishWithDeadline(deadline: string) {
  // the deadline goes in through the product path (date-only string, like the employer form)
  const c = await post(employer, 'employer/jobs', { title: `Role ${uniq()}`, employmentType: 'FULL_TIME', description: 'Build things. '.repeat(5), workArrangement: 'ONSITE', district: 'BELIZE', applicationDeadline: deadline });
  expect(c.status).toBe(201);
  expect((await post(employer, `employer/jobs/${c.body.id}/submit`)).body.status).toBe('SUBMITTED');
  expect((await post(admin, `admin/jobs/${c.body.id}/moderate`, { action: 'APPROVE' })).body.status).toBe('PUBLISHED');
  return { id: c.body.id as string, slug: c.body.slug as string };
}
const dayKey = (offsetDays: number) => belizeCalendarDateKey(new Date(Date.now() + offsetDays * 86_400_000));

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

describe('application deadline includes its own day (Belize time)', () => {
  it('apply, search and detail agree on both sides of the boundary', async () => {
    const today = await publishWithDeadline(dayKey(0));
    const yesterday = await publishWithDeadline(dayKey(-1));
    expect(((await ctx.prisma.jobListing.findUniqueOrThrow({ where: { id: today.id } })).applicationDeadline as Date).toISOString()).toBe(`${dayKey(0)}T00:00:00.000Z`);

    // deadline = today: the whole day is open on all three sites
    const detailToday = (await guest(`jobs/${today.slug}`)).body;
    expect(detailToday.availability).toBe('OPEN');
    expect(detailToday.applicationsOpen).toBe(true);
    const search = (await guest('jobs')).body.items.map((j: { id: string }) => j.id);
    expect(search).toContain(today.id);
    expect((await post(seeker, 'job-seeker/applications', { jobId: today.id })).status).toBe(201);

    // deadline = yesterday: closed on all three
    const detailYesterday = (await guest(`jobs/${yesterday.slug}`)).body;
    expect(detailYesterday.availability).toBe('EXPIRED');
    expect(detailYesterday.applicationsOpen).toBe(false);
    expect(search).not.toContain(yesterday.id);
    const refused = await post(seeker, 'job-seeker/applications', { jobId: yesterday.id });
    expect(refused.status).toBe(400);
    expect(JSON.stringify(refused.body)).toMatch(/deadline has passed/i);
  });
});
