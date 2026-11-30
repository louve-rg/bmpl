/**
 * JOBS-VISIBILITY-PREDICATE — `JobDiscoveryService.baseWhere()`, `publicDetail`,
 * `assertViewableJob` (save + recently-viewed) and `ApplicationsService.submit`
 * each used to restate "is this job publicly reachable" by hand (BMPL-148 had to
 * edit all four, by memory, to add one new condition). They now all compose the
 * one shared `visibleJobWhere()` (`apps/api/src/jobs/job-visibility.ts`).
 *
 * This test is driven off ONE fixture list, and checks every public path against
 * the SAME expected-visible flag per fixture — so a future condition added to one
 * caller and not the shared predicate (or vice versa) fails here, not silently.
 * `publicDetail`'s deliberate CLOSED exception is checked separately, since it is
 * a stated, intentional divergence rather than a bug to catch.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { bootApp, cookiesOf, resetDb, seedRoles, seedSuperAdmin, type TestContext } from './helpers';

let ctx: TestContext;
let adminCookies: string[];
let seq = 0;
const uniq = () => `${(seq += 1).toString(36)}${Date.now().toString(36)}`;

const get = (c: string[], p: string) => request(ctx.server).get(`/api/${p}`).set('Cookie', c);
const post = (c: string[], p: string, b: object | string = {}) => request(ctx.server).post(`/api/${p}`).set('Cookie', c).send(b);
const guest = (p: string) => request(ctx.server).get(`/api/${p}`);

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
async function makeEmployer(companyName: string) {
  const s = uniq();
  const u = await register(`emp_${s}@example.bz`);
  await ctx.prisma.userRole.create({ data: { userId: u.userId, roleCode: 'EMPLOYER', status: 'APPROVED', approvedAt: new Date() } });
  const cookies = await login(`emp_${s}@example.bz`, 'CustomerPass123');
  const prof = await request(ctx.server).put('/api/employer/profile').set('Cookie', cookies).send({ companyName, contactEmail: `hr${s}@acme.bz` });
  expect(prof.status).toBe(200);
  return { cookies, userId: u.userId, employerProfileId: prof.body.id as string, slug: prof.body.slug as string };
}
async function publishJob(emp: { cookies: string[] }, title: string) {
  const create = await post(emp.cookies, 'employer/jobs', { title, employmentType: 'FULL_TIME', description: 'Build things. '.repeat(5), workArrangement: 'ONSITE', district: 'BELIZE' });
  expect(create.status).toBe(201);
  expect((await post(emp.cookies, `employer/jobs/${create.body.id}/submit`)).status).toBe(201);
  const mod = await post(adminCookies, `admin/jobs/${create.body.id}/moderate`, { action: 'APPROVE' });
  expect(mod.status).toBe(201);
  expect(mod.body.status).toBe('PUBLISHED');
  return { jobId: create.body.id as string, slug: create.body.slug as string };
}

beforeAll(async () => {
  ctx = await bootApp();
  await resetDb(ctx.prisma);
  await seedRoles(ctx.prisma);
  const admin = await seedSuperAdmin(ctx.prisma);
  adminCookies = await login(admin.email, admin.password);
});
afterAll(async () => {
  await ctx.app.close();
});

interface Fixture {
  label: string;
  expectVisible: boolean;
  /** Mutate the freshly-published employer/job before the assertions run. */
  arrange?: (emp: { employerProfileId: string }, job: { jobId: string }) => Promise<void>;
}

const fixtures: Fixture[] = [
  { label: 'a normal published job of an approved, non-test employer', expectVisible: true },
  {
    label: 'a job of a suspended employer',
    expectVisible: false,
    arrange: async (emp) => {
      expect((await post(adminCookies, `admin/jobs/employers/${emp.employerProfileId}/suspend`, {})).status).toBe(201);
    },
  },
  {
    label: 'a job of a simulation (isTest) employer',
    expectVisible: false,
    arrange: async (emp) => {
      const r = await request(ctx.server).patch(`/api/admin/jobs/employers/${emp.employerProfileId}/test-mode`).set('Cookie', adminCookies).send({ isTest: true });
      expect(r.status).toBe(200);
    },
  },
];

describe('JOBS-VISIBILITY-PREDICATE: one rule, every public path agrees', () => {
  for (const fx of fixtures) {
    it(`${fx.label} — reachable=${fx.expectVisible} on search, detail, save, recently-viewed and submit`, async () => {
      const emp = await makeEmployer(`Vis ${fx.label} ${uniq()}`);
      const job = await publishJob(emp, `Vis Job ${uniq()}`);
      if (fx.arrange) await fx.arrange(emp, job);

      const seeker = await register(`seek_${uniq()}@example.bz`);
      await request(ctx.server).put('/api/job-seeker/profile').set('Cookie', seeker.cookies).send({ preferredName: 'Seeker' });

      const search = await guest('jobs');
      expect(search.body.items.some((j: { id: string }) => j.id === job.jobId)).toBe(fx.expectVisible);

      const detail = await guest(`jobs/${job.slug}`);
      expect(detail.status).toBe(fx.expectVisible ? 200 : 404);

      const save = await post(seeker.cookies, `job-seeker/saved/${job.jobId}`, {});
      expect(save.status).toBe(fx.expectVisible ? 201 : 404);

      const view = await post(seeker.cookies, `job-seeker/recently-viewed/${job.jobId}`, {});
      expect(view.status).toBe(fx.expectVisible ? 201 : 404);

      const apply = await post(seeker.cookies, 'job-seeker/applications', { jobId: job.jobId });
      expect(apply.status).toBe(fx.expectVisible ? 201 : 404);
    });
  }

  it("publicDetail's stated exception: a CLOSED job of an approved, non-test employer still resolves, but is not searchable, savable, or applicable-to", async () => {
    const emp = await makeEmployer(`Vis Closed ${uniq()}`);
    const job = await publishJob(emp, `Vis Closed Job ${uniq()}`);
    expect((await post(emp.cookies, `employer/jobs/${job.jobId}/close`, {})).status).toBe(201);

    const seeker = await register(`seek_${uniq()}@example.bz`);

    const search = await guest('jobs');
    expect(search.body.items.some((j: { id: string }) => j.id === job.jobId)).toBe(false);

    const detail = await guest(`jobs/${job.slug}`);
    expect(detail.status).toBe(200);
    expect(detail.body.availability).toBe('CLOSED');

    expect((await post(seeker.cookies, `job-seeker/saved/${job.jobId}`, {})).status).toBe(404);
    expect((await post(seeker.cookies, `job-seeker/recently-viewed/${job.jobId}`, {})).status).toBe(404);
    expect((await post(seeker.cookies, 'job-seeker/applications', { jobId: job.jobId })).status).toBe(404);
  });
});
