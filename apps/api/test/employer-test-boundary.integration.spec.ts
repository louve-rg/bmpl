/**
 * BMPL-148 — EmployerProfile had no `isTest` boundary at all (unlike
 * VendorProfile/DriverProfile), so a seeded/rehearsal employer was
 * indistinguishable from a real one on every public Belize Connect surface,
 * and had no delete endpoint to clean a fixture up afterward.
 *
 * Covers: admin can flag/unflag isTest (and is refused once a real
 * application exists); a test employer is excluded from the public company
 * directory, the company page, public job search, and public job detail;
 * admin delete is refused for a real employer with jobs/applications and
 * succeeds for a test one (or a real one with nothing posted), cascading
 * its jobs away.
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
const patch = (c: string[], p: string, b: object | string = {}) => request(ctx.server).patch(`/api/${p}`).set('Cookie', c).send(b);
const del = (c: string[], p: string) => request(ctx.server).delete(`/api/${p}`).set('Cookie', c);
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

describe('BMPL-148: employer isTest boundary', () => {
  it('a non-admin cannot set or read the flag; an admin can flip it, idempotently, and it is refused once a real application exists', async () => {
    const emp = await makeEmployer(`IsTestFlip ${uniq()}`);

    // Non-admin (the employer itself) cannot reach the admin route.
    expect((await patch(emp.cookies, `admin/jobs/employers/${emp.employerProfileId}/test-mode`, { isTest: true })).status).toBe(403);

    // Admin flips it on, then the same value again is a harmless no-op.
    const on = await patch(adminCookies, `admin/jobs/employers/${emp.employerProfileId}/test-mode`, { isTest: true });
    expect(on.status).toBe(200);
    expect(on.body.isTest).toBe(true);
    const row = await ctx.prisma.employerProfile.findUniqueOrThrow({ where: { id: emp.employerProfileId } });
    expect(row.isTest).toBe(true);
    const again = await patch(adminCookies, `admin/jobs/employers/${emp.employerProfileId}/test-mode`, { isTest: true });
    expect(again.status).toBe(200);

    // Flip back to real.
    const off = await patch(adminCookies, `admin/jobs/employers/${emp.employerProfileId}/test-mode`, { isTest: false });
    expect(off.status).toBe(200);
    expect(off.body.isTest).toBe(false);

    // Once a real application exists, any flip in either direction is refused.
    const { jobId, slug } = await publishJob(emp, `Flip Job ${uniq()}`);
    const seeker = await register(`seek_${uniq()}@example.bz`);
    await request(ctx.server).put('/api/job-seeker/profile').set('Cookie', seeker.cookies).send({ preferredName: 'Seeker' });
    const detail = await guest(`jobs/${slug}`);
    expect(detail.status).toBe(200);
    expect((await post(seeker.cookies, 'job-seeker/applications', { jobId })).status).toBe(201);

    const refused = await patch(adminCookies, `admin/jobs/employers/${emp.employerProfileId}/test-mode`, { isTest: true });
    expect(refused.status).toBe(400);
  });

  it('a test employer is invisible on every public Belize Connect surface, but visible to admin', async () => {
    const real = await makeEmployer(`RealCo ${uniq()}`);
    const testEmp = await makeEmployer(`TestCo ${uniq()}`);
    expect((await patch(adminCookies, `admin/jobs/employers/${testEmp.employerProfileId}/test-mode`, { isTest: true })).status).toBe(200);

    const realJob = await publishJob(real, `Real Job ${uniq()}`);
    const testJob = await publishJob(testEmp, `Test Job ${uniq()}`);

    // Public company directory + company page.
    const directory = await guest('jobs/companies');
    expect(directory.body.items.some((c: { slug: string }) => c.slug === real.slug)).toBe(true);
    expect(directory.body.items.some((c: { slug: string }) => c.slug === testEmp.slug)).toBe(false);
    expect((await guest(`jobs/companies/${real.slug}`)).status).toBe(200);
    expect((await guest(`jobs/companies/${testEmp.slug}`)).status).toBe(404);

    // Public job search + public job detail.
    const search = await guest('jobs');
    expect(search.body.items.some((j: { id: string }) => j.id === realJob.jobId)).toBe(true);
    expect(search.body.items.some((j: { id: string }) => j.id === testJob.jobId)).toBe(false);
    expect((await guest(`jobs/${realJob.slug}`)).status).toBe(200);
    expect((await guest(`jobs/${testJob.slug}`)).status).toBe(404);

    // A job seeker cannot apply to a listing that isn't publicly reachable.
    const seeker = await register(`seek_${uniq()}@example.bz`);
    expect((await post(seeker.cookies, 'job-seeker/applications', { jobId: testJob.jobId })).status).toBe(404);

    // Admin still sees both, and can tell them apart.
    const adminList = await get(adminCookies, 'admin/jobs/employers');
    const adminReal = adminList.body.find((e: { id: string }) => e.id === real.employerProfileId);
    const adminTest = adminList.body.find((e: { id: string }) => e.id === testEmp.employerProfileId);
    expect(adminReal.isTest).toBe(false);
    expect(adminTest.isTest).toBe(true);
  });
});

describe('BMPL-148: employer delete', () => {
  it('refuses to delete a real employer that has job listings, and never touches the row', async () => {
    const emp = await makeEmployer(`NoDeleteRealCo ${uniq()}`);
    await publishJob(emp, `Undeletable Job ${uniq()}`);

    const res = await del(adminCookies, `admin/jobs/employers/${emp.employerProfileId}`);
    expect(res.status).toBe(400);
    await expect(ctx.prisma.employerProfile.findUniqueOrThrow({ where: { id: emp.employerProfileId } })).resolves.toBeTruthy();
  });

  it('deletes a real employer that never posted anything', async () => {
    const emp = await makeEmployer(`EmptyRealCo ${uniq()}`);
    const res = await del(adminCookies, `admin/jobs/employers/${emp.employerProfileId}`);
    expect(res.status).toBe(200);
    expect(res.body.deleted).toBe(true);
    await expect(ctx.prisma.employerProfile.findUnique({ where: { id: emp.employerProfileId } })).resolves.toBeNull();
  });

  it('deletes a test employer with jobs and applications, cascading them away, and a non-admin cannot', async () => {
    const emp = await makeEmployer(`TestCleanup ${uniq()}`);
    expect((await patch(adminCookies, `admin/jobs/employers/${emp.employerProfileId}/test-mode`, { isTest: true })).status).toBe(200);
    const { jobId } = await publishJob(emp, `Cleanup Job ${uniq()}`);

    expect((await del(emp.cookies, `admin/jobs/employers/${emp.employerProfileId}`)).status).toBe(403);

    const res = await del(adminCookies, `admin/jobs/employers/${emp.employerProfileId}`);
    expect(res.status).toBe(200);
    await expect(ctx.prisma.employerProfile.findUnique({ where: { id: emp.employerProfileId } })).resolves.toBeNull();
    await expect(ctx.prisma.jobListing.findUnique({ where: { id: jobId } })).resolves.toBeNull();

    const audit = await ctx.prisma.auditLog.findFirst({ where: { action: 'EMPLOYER_PROFILE_DELETED', newValue: { path: ['employerProfileId'], equals: emp.employerProfileId } } });
    expect(audit).toBeTruthy();
  });

  it('returns 404 for a nonexistent employer', async () => {
    expect((await del(adminCookies, 'admin/jobs/employers/nonexistent00000000000000')).status).toBe(404);
  });
});

describe('JOBS-ISTEST-BOUNDARY: the boundary holds on counts, related jobs, saved lists and promotions', () => {
  const setTest = (id: string, isTest: boolean) => patch(adminCookies, `admin/jobs/employers/${id}/test-mode`, { isTest });

  it('public totals count only real employers; the number and the rows agree', async () => {
    const real = await makeEmployer(`CountReal ${uniq()}`);
    const sim = await makeEmployer(`CountSim ${uniq()}`);
    expect((await setTest(sim.employerProfileId, true)).status).toBe(200);
    await publishJob(real, `Counted ${uniq()}`);
    await publishJob(sim, `Simulated ${uniq()}`);
    const search = await guest('jobs');
    const realPublished = await ctx.prisma.jobListing.count({ where: { status: 'PUBLISHED', employerProfile: { approvalStatus: 'APPROVED', isTest: false } } });
    const allPublished = await ctx.prisma.jobListing.count({ where: { status: 'PUBLISHED', employerProfile: { approvalStatus: 'APPROVED' } } });
    expect(allPublished).toBeGreaterThan(realPublished); // a simulation job exists, so a leaking total would differ
    expect(search.body.total).toBe(realPublished);
    const dir = await guest('jobs/companies');
    expect(dir.body.total).toBe(await ctx.prisma.employerProfile.count({ where: { approvalStatus: 'APPROVED', isTest: false } }));
    expect(dir.body.items.find((c: { slug: string }) => c.slug === real.slug).openJobCount).toBe(1);
  });

  it('a simulation job is not offered as a related job on a real job page', async () => {
    const real = await makeEmployer(`RelReal ${uniq()}`);
    const sibling = await makeEmployer(`RelSibling ${uniq()}`);
    const sim = await makeEmployer(`RelSim ${uniq()}`);
    expect((await setTest(sim.employerProfileId, true)).status).toBe(200);
    const page = await publishJob(real, `Page ${uniq()}`);
    const realSibling = await publishJob(sibling, `Sibling ${uniq()}`); // same district: the control that related jobs DO appear
    const simJob = await publishJob(sim, `SimRelated ${uniq()}`);
    const detail = await guest(`jobs/${page.slug}`);
    expect(detail.status).toBe(200);
    const ids = detail.body.related.map((j: { id: string }) => j.id);
    expect(ids).toContain(realSibling.jobId);
    expect(ids).not.toContain(simJob.jobId);
  });

  it('a job saved or viewed before its employer was flagged disappears from the seeker lists, and returns if unflagged', async () => {
    const emp = await makeEmployer(`SaveCo ${uniq()}`);
    const job = await publishJob(emp, `Saved ${uniq()}`);
    const seeker = await register(`sv_${uniq()}@example.bz`);
    expect((await post(seeker.cookies, `job-seeker/saved/${job.jobId}`)).status).toBeLessThan(300);
    expect((await post(seeker.cookies, `job-seeker/recently-viewed/${job.jobId}`)).status).toBeLessThan(300);
    const ids = async () => ({
      saved: (await get(seeker.cookies, 'job-seeker/saved')).body.items.map((i: { jobId: string }) => i.jobId),
      savedIds: (await get(seeker.cookies, 'job-seeker/saved/ids')).body.jobIds,
      viewed: (await get(seeker.cookies, 'job-seeker/recently-viewed')).body.items.map((i: { id: string }) => i.id),
    });
    const before = await ids();
    expect(before.saved).toContain(job.jobId);
    expect(before.savedIds).toContain(job.jobId);
    expect(before.viewed).toContain(job.jobId);
    expect((await setTest(emp.employerProfileId, true)).status).toBe(200);
    const flagged = await ids();
    expect(flagged.saved).not.toContain(job.jobId);
    expect(flagged.savedIds).not.toContain(job.jobId);
    expect(flagged.viewed).not.toContain(job.jobId);
    expect((await setTest(emp.employerProfileId, false)).status).toBe(200);
    expect((await ids()).saved).toContain(job.jobId); // nothing was deleted, only hidden
  });

  it('a seeker cannot report a simulation job', async () => {
    const emp = await makeEmployer(`RepCo ${uniq()}`);
    const job = await publishJob(emp, `Reportable ${uniq()}`);
    const seeker = await register(`rp_${uniq()}@example.bz`);
    const body = { reason: 'SCAM', note: 'looks wrong' };
    expect((await post(seeker.cookies, `job-seeker/report/${job.jobId}`, body)).status).toBeLessThan(300); // control: a real job can be reported
    const sim = await makeEmployer(`RepSim ${uniq()}`);
    expect((await setTest(sim.employerProfileId, true)).status).toBe(200);
    const simJob = await publishJob(sim, `SimReportable ${uniq()}`);
    expect((await post(seeker.cookies, `job-seeker/report/${simJob.jobId}`, body)).status).toBe(404);
  });

  it.each([['JOB'], ['EMPLOYER']] as const)('a promotion targeting a simulation employer (%s) does not serve on the homepage, and serves again once unflagged', async (kind) => {
    const emp = await makeEmployer(`PromoCo ${kind} ${uniq()}`);
    const job = await publishJob(emp, `Promoted ${uniq()}`);
    const target = kind === 'JOB' ? { targetType: 'JOB', jobListingId: job.jobId } : { targetType: 'EMPLOYER', employerProfileId: emp.employerProfileId };
    const c = await post(emp.cookies, 'business/marketing/promotions', { type: kind === 'JOB' ? 'FEATURED_JOB' : 'HOMEPAGE_BANNER', title: `Promo ${uniq()}`, targets: [target] });
    expect(c.status).toBe(201);
    const id = c.body.id as string;
    expect((await post(emp.cookies, `business/marketing/promotions/${id}/submit`)).status).toBeLessThan(300);
    expect((await post(adminCookies, `admin/marketing/promotions/${id}/moderate`, { action: 'APPROVE' })).status).toBe(201);
    expect((await post(adminCookies, `admin/marketing/promotions/${id}/placements`, { placement: 'HOMEPAGE_FEATURED_JOBS' })).status).toBeLessThan(300);
    const served = async () => ((await guest('marketing/homepage')).body.featuredJobs as Array<{ id: string }>).some((p) => p.id === id);
    expect(await served()).toBe(true); // control: a real employer's promotion serves
    expect((await setTest(emp.employerProfileId, true)).status).toBe(200);
    expect(await served()).toBe(false);
    expect((await guest(`marketing/promotions/${id}`)).status).toBe(404); // nor by its direct id
    expect((await setTest(emp.employerProfileId, false)).status).toBe(200);
    expect(await served()).toBe(true);
  });
});

describe('ISTEST-STAFF-SURFACES: staff business metrics exclude simulation; the moderation queue keeps them', () => {
  const setTest = (id: string, isTest: boolean) => patch(adminCookies, `admin/jobs/employers/${id}/test-mode`, { isTest });
  const jobBody = (title: string) => ({ title, employmentType: 'FULL_TIME', description: 'Build things. '.repeat(5), workArrangement: 'ONSITE', district: 'BELIZE' });

  it('admin analytics counts only real jobs and agrees with the public total', async () => {
    const real = await makeEmployer(`MetricReal ${uniq()}`);
    const sim = await makeEmployer(`MetricSim ${uniq()}`);
    expect((await setTest(sim.employerProfileId, true)).status).toBe(200);
    await publishJob(real, `MetricReal job ${uniq()}`);
    await publishJob(sim, `MetricSim job ${uniq()}`);
    // a simulation job awaiting review must not inflate the staff backlog metric either
    const pending = await post(sim.cookies, 'employer/jobs', jobBody(`MetricSim pending ${uniq()}`));
    expect((await post(sim.cookies, `employer/jobs/${pending.body.id}/submit`)).status).toBe(201);

    const a = (await get(adminCookies, 'admin/jobs/analytics')).body;
    const realPublished = await ctx.prisma.jobListing.count({ where: { status: 'PUBLISHED', employerProfile: { isTest: false } } });
    const allPublished = await ctx.prisma.jobListing.count({ where: { status: 'PUBLISHED' } });
    expect(allPublished).toBeGreaterThan(realPublished); // a simulation job exists, so a leaking metric would differ
    expect(a.activeJobs).toBe(realPublished);
    expect(a.activeJobs).toBe((await guest('jobs')).body.total);
    expect(a.byDistrict.reduce((n: number, r: { count: number }) => n + r.count, 0)).toBe(realPublished);
    expect(a.byCategory.reduce((n: number, r: { count: number }) => n + r.count, 0)).toBe(realPublished);
    expect(a.moderationBacklog).toBe(
      await ctx.prisma.jobListing.count({ where: { status: { in: ['SUBMITTED', 'UNDER_REVIEW'] }, employerProfile: { isTest: false } } }),
    );
  });

  it('a simulation job still needs staff approval, so it must stay in the moderation queue', async () => {
    const sim = await makeEmployer(`QueueSim ${uniq()}`);
    expect((await setTest(sim.employerProfileId, true)).status).toBe(200);
    const created = await post(sim.cookies, 'employer/jobs', jobBody(`QueueSim job ${uniq()}`));
    expect((await post(sim.cookies, `employer/jobs/${created.body.id}/submit`)).status).toBe(201);
    const row = await ctx.prisma.jobListing.findUniqueOrThrow({ where: { id: created.body.id } });
    expect(row.status).toBe('SUBMITTED'); // no bypass: flagging does not publish
    expect((await guest(`jobs/${created.body.slug}`)).status).toBe(404);
    const queue = (await get(adminCookies, 'admin/jobs?status=SUBMITTED')).body as Array<{ id: string }>;
    expect(queue.map((j) => j.id)).toContain(created.body.id); // staff can see it, so they can approve it
  });
});
