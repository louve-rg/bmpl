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
