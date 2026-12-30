/**
 * Belize Connect — Jobs & Employment (Phase 5 · M24) — integration + security vs real
 * Postgres + MinIO. Covers the full vertical: employer/company profile, job seeker
 * profile + private résumé, job authoring → moderation → publish → public search,
 * application submission (required questions + snapshots + duplicate/deadline/closed
 * rules + résumé ownership), the employer pipeline (validated transitions, events,
 * private notes, résumé access, cross-employer isolation), interviews, withdraw, and
 * the security invariants (guest denial, IDOR, admin gating, no marketplace side effects).
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { bootApp, cookiesOf, findPinLeak, putToPresigned, raceOverSeparateConnections, raceTrialWithOverlapRetry, raceWithRequiredOverlap, resetDb, seedLimitedAdmin, seedRoles, seedSuperAdmin, type TestContext } from './helpers';
import { StorageService } from '../src/storage/storage.service';
import { STORAGE_PREFIX } from '@bmpl/shared';

let ctx: TestContext;
let adminCookies: string[];
let adminUserId: string;
let seq = 0;
const uniq = () => `${(seq += 1).toString(36)}${Date.now().toString(36)}`;
const PDF = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF');

const get = (c: string[], p: string) => request(ctx.server).get(`/api/${p}`).set('Cookie', c);
const post = (c: string[], p: string, b: object | string = {}) => request(ctx.server).post(`/api/${p}`).set('Cookie', c).send(b);
const patch = (c: string[], p: string, b: object | string = {}) => request(ctx.server).patch(`/api/${p}`).set('Cookie', c).send(b);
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
async function makeEmployer() {
  const s = uniq();
  const u = await register(`emp_${s}@example.bz`);
  await ctx.prisma.userRole.create({ data: { userId: u.userId, roleCode: 'EMPLOYER', status: 'APPROVED', approvedAt: new Date() } });
  const cookies = await login(`emp_${s}@example.bz`, 'CustomerPass123');
  const prof = await request(ctx.server).put('/api/employer/profile').set('Cookie', cookies).send({ companyName: `Acme ${s}`, contactEmail: `hr${s}@acme.bz` });
  expect(prof.status).toBe(200);
  return { cookies, userId: u.userId };
}
/** Employer creates a job, adds a required question, submits; admin approves → PUBLISHED. */
async function publishJob(emp: { cookies: string[] }, opts: { deadline?: Date } = {}) {
  const create = await post(emp.cookies, 'employer/jobs', { title: `Engineer ${uniq()}`, employmentType: 'FULL_TIME', description: 'Build things. '.repeat(5), workArrangement: 'ONSITE', district: 'BELIZE', ...(opts.deadline ? { applicationDeadline: opts.deadline.toISOString() } : {}) });
  expect(create.status).toBe(201);
  const jobId = create.body.id;
  const q = await post(emp.cookies, `employer/jobs/${jobId}/questions`, { prompt: 'Why you?', type: 'SHORT_TEXT', required: true });
  expect(q.status).toBe(201);
  const questionId = q.body.questions[0].id;
  expect((await post(emp.cookies, `employer/jobs/${jobId}/submit`)).body.status).toBe('SUBMITTED');
  const mod = await post(adminCookies, `admin/jobs/${jobId}/moderate`, { action: 'APPROVE' });
  expect(mod.status).toBe(201);
  expect(mod.body.status).toBe('PUBLISHED');
  return { jobId, slug: create.body.slug, questionId };
}
async function makeSeekerWithResume() {
  const s = uniq();
  const u = await register(`seek_${s}@example.bz`);
  await request(ctx.server).put('/api/job-seeker/profile').set('Cookie', u.cookies).send({ preferredName: `Seeker ${s}` });
  const pre = await post(u.cookies, 'job-seeker/resumes/presign', { fileName: 'cv.pdf', contentType: 'application/pdf', sizeBytes: PDF.length });
  expect(pre.status).toBe(201);
  expect(await putToPresigned(pre.body.uploadUrl, PDF, 'application/pdf')).toBe(200);
  const conf = await post(u.cookies, 'job-seeker/resumes', { storageKey: pre.body.key, label: 'My CV' });
  expect(conf.status).toBe(201);
  return { ...u, resumeId: conf.body.resumes[0].id };
}

beforeAll(async () => {
  ctx = await bootApp();
  await resetDb(ctx.prisma);
  await seedRoles(ctx.prisma);
  const admin = await seedSuperAdmin(ctx.prisma);
  adminUserId = admin.id;
  adminCookies = await login(admin.email, admin.password);
});
afterAll(async () => {
  await ctx.app.close();
});

describe('employer + job lifecycle + public', () => {
  it('publishes a job through moderation and exposes it publicly; unapproved employer is denied', async () => {
    const emp = await makeEmployer();
    const { jobId, slug } = await publishJob(emp);
    // public detail + search
    const detail = await guest(`jobs/${slug}`);
    expect(detail.status).toBe(200);
    expect(detail.body.status).toBe('PUBLISHED');
    expect(detail.body.companyProfile).toBeTruthy();
    const search = await guest('jobs');
    expect(search.body.items.some((j: { id: string }) => j.id === jobId)).toBe(true);
    // a plain customer (no EMPLOYER role) cannot author jobs
    const cust = await register(`c_${uniq()}@example.bz`);
    expect((await post(cust.cookies, 'employer/jobs', { title: 'x', employmentType: 'FULL_TIME', description: 'x'.repeat(30) })).status).toBe(403);
    // draft never appears publicly
    const draft = await post(emp.cookies, 'employer/jobs', { title: `Draft ${uniq()}`, employmentType: 'PART_TIME', description: 'secret '.repeat(6) });
    expect((await guest(`jobs/${draft.body.slug}`)).status).toBe(404);
  });

  it('a first draft with every optional field left blank is accepted, exactly as the employer form submits it (BMPL-221)', async () => {
    const emp = await makeEmployer();
    // Mirrors EmployerJobForm.buildBody() precisely: every optional field the
    // user left blank is sent as an explicit null, not omitted.
    const res = await post(emp.cookies, 'employer/jobs', {
      title: `Blank Defaults ${uniq()}`,
      jobCategoryId: null,
      employmentType: 'FULL_TIME',
      workArrangement: null,
      district: null,
      city: null,
      description: 'A role with every optional field left at its default. '.repeat(2),
      responsibilities: null,
      requirements: null,
      preferredQualifications: null,
      experienceLevel: null,
      educationLevel: null,
      salaryMinMinor: null,
      salaryMaxMinor: null,
      salaryPeriod: null,
      openings: null,
      applicationDeadline: null,
      startDate: null,
      externalUrl: null,
      applicationEmail: null,
    });
    expect(res.status).toBe(201);
    // State, not just status: the DB-side defaults actually landed.
    const row = await ctx.prisma.jobListing.findUniqueOrThrow({ where: { id: res.body.id } });
    expect(row.workArrangement).toBe('ONSITE');
    expect(row.openings).toBe(1);
  });

  it('rejects moderation bypass + enforces cross-employer isolation', async () => {
    const empA = await makeEmployer();
    const empB = await makeEmployer();
    const { jobId } = await publishJob(empA);
    // employer B cannot see or mutate employer A's job
    expect((await get(empB.cookies, `employer/jobs/${jobId}`)).status).toBe(404);
    expect((await post(empB.cookies, `employer/jobs/${jobId}/close`)).status).toBe(404);
    // employer cannot self-approve via the admin route (no permission)
    expect((await post(empA.cookies, `admin/jobs/${jobId}/moderate`, { action: 'SUSPEND' })).status).toBe(403);
  });

  it('accepts the real jobcat_<slug> category id shape through the whole employer journey (MDF jobCategoryId cuid mismatch)', async () => {
    // Deliberately NOT seedJobCategories() — that upserts and, on an empty
    // table, takes the CREATE path, which stamps a fresh Prisma-generated
    // cuid. That would hide this exact bug by construction. The real
    // JobCategory rows in every environment were seeded by raw SQL
    // (packages/database/prisma/migrations/20260915120000_seed_job_categories)
    // with an explicit `jobcat_<slug>` id, bypassing the `@default(cuid())`.
    // Reproduce that shape here instead of a Prisma-driven insert.
    await ctx.prisma.$executeRaw`
      INSERT INTO "job_categories" ("id", "name", "slug", "isVisible", "sortOrder", "createdAt", "updatedAt")
      VALUES ('jobcat_accounting-finance', 'Accounting & Finance', 'accounting-finance', true, 10, now(), now()),
             ('jobcat_other', 'Other', 'other', true, 200, now(), now())
      ON CONFLICT ("slug") DO NOTHING`;

    const emp = await makeEmployer();
    // Create a draft with a real seeded category id.
    const create = await post(emp.cookies, 'employer/jobs', {
      title: `Accountant ${uniq()}`,
      jobCategoryId: 'jobcat_accounting-finance',
      employmentType: 'FULL_TIME',
      description: 'Keep the books straight. '.repeat(3),
    });
    expect(create.status).toBe(201);
    const jobId = create.body.id;
    // State, not just status: the DB-side jobCategoryId actually landed as
    // the real seeded id, not rejected or silently dropped.
    expect((await ctx.prisma.jobListing.findUniqueOrThrow({ where: { id: jobId } })).jobCategoryId).toBe('jobcat_accounting-finance');

    // Edit the draft to a different real seeded category id.
    const edit = await patch(emp.cookies, `employer/jobs/${jobId}`, { jobCategoryId: 'jobcat_other' });
    expect(edit.status).toBe(200);
    expect((await ctx.prisma.jobListing.findUniqueOrThrow({ where: { id: jobId } })).jobCategoryId).toBe('jobcat_other');

    // Submit + admin-publish, same as any other job.
    const q = await post(emp.cookies, `employer/jobs/${jobId}/questions`, { prompt: 'Why you?', type: 'SHORT_TEXT', required: true });
    expect(q.status).toBe(201);
    expect((await post(emp.cookies, `employer/jobs/${jobId}/submit`)).body.status).toBe('SUBMITTED');
    const mod = await post(adminCookies, `admin/jobs/${jobId}/moderate`, { action: 'APPROVE' });
    expect(mod.status).toBe(201);
    expect(mod.body.status).toBe('PUBLISHED');

    // Published job is publicly visible with its category intact.
    const detail = await guest(`jobs/${create.body.slug}`);
    expect(detail.status).toBe(200);
    expect(detail.body.category?.slug).toBe('other');

    // Manage: employer can still close it.
    expect((await post(emp.cookies, `employer/jobs/${jobId}/close`)).status).toBe(201);

    // A bogus category id is still rejected (the validator is widened, not removed).
    const bad = await post(emp.cookies, 'employer/jobs', { title: `Bogus ${uniq()}`, jobCategoryId: 'not-a-real-id', employmentType: 'FULL_TIME', description: 'x'.repeat(30) });
    expect(bad.status).toBe(400);
  });

  /**
   * MDF-758: job_categories.manage (admin/jobs/categories POST + PATCH) had
   * zero test coverage anywhere -- no test called either route at all, not
   * even a happy-path super-admin call.
   *
   * NOTE (Edward issue 1, job-category ids): the real seeded JobCategory rows
   * use a stable `jobcat_<slug>` id written by raw SQL (see the jobcat_<slug>
   * test above) -- @default(cuid()) is bypassed for THAT seed path only.
   * JobsService.createCategory (jobs.service.ts) does NOT set `id` at all, so
   * a category created through THIS admin route gets an ordinary
   * Prisma-generated cuid, not a jobcat_ prefix. That is consistent with the
   * schema's own default and not something this test asserts against --
   * flagging it here rather than silently assuming either shape, since it's
   * exactly the kind of id-shape mismatch Edward's reconciliation already
   * named as a hazard for this model.
   */
  it('MDF-758: admin/jobs/categories POST and PATCH require job_categories.manage, not jobs.read', async () => {
    const readOnly = await seedLimitedAdmin(ctx.prisma, `jobcat_ro_${uniq()}@example.bz`, ['jobs.read']);
    const roCookies = await login(readOnly.email, readOnly.password);
    expect((await post(roCookies, 'admin/jobs/categories', { name: `No Permission ${uniq()}` })).status).toBe(403);

    const granted = await seedLimitedAdmin(ctx.prisma, `jobcat_ok_${uniq()}@example.bz`, ['jobs.read', 'job_categories.manage']);
    const gCookies = await login(granted.email, granted.password);
    const created = await post(gCookies, 'admin/jobs/categories', { name: `Permission Granted ${uniq()}` });
    expect(created.status).toBe(201);
    const categoryId = created.body.id;

    // PATCH is gated the same way, against the category this POST just created.
    expect((await patch(roCookies, `admin/jobs/categories/${categoryId}`, { name: 'Edited Without Permission' })).status).toBe(403);
    const updated = await patch(gCookies, `admin/jobs/categories/${categoryId}`, { name: 'Edited With Permission', isVisible: false });
    expect(updated.status).toBe(200);
    const row = await ctx.prisma.jobCategory.findUniqueOrThrow({ where: { id: categoryId } });
    expect(row.name).toBe('Edited With Permission');
    expect(row.isVisible).toBe(false);
  });

  /**
   * MDF-1799: serializeFull() joined the JobCategory relation and returned it
   * as `category`, but never returned the raw `jobCategoryId` scalar itself.
   * The employer edit form seeds its own "which category is selected" state
   * from that field on the GET response. Missing it there is invisible --
   * no error, no 4xx -- until the next save, which rebuilds its payload from
   * that same (now-undefined) form state and can silently clear the category
   * a real employer already chose.
   */
  it('MDF-1799: employer/jobs/:id carries jobCategoryId, so an edit that round-trips it does not silently drop the category', async () => {
    await ctx.prisma.$executeRaw`
      INSERT INTO "job_categories" ("id", "name", "slug", "isVisible", "sortOrder", "createdAt", "updatedAt")
      VALUES ('jobcat_accounting-finance', 'Accounting & Finance', 'accounting-finance', true, 10, now(), now())
      ON CONFLICT ("slug") DO NOTHING`;

    const emp = await makeEmployer();
    const create = await post(emp.cookies, 'employer/jobs', {
      title: `Accountant ${uniq()}`,
      jobCategoryId: 'jobcat_accounting-finance',
      employmentType: 'FULL_TIME',
      description: 'Keep the books straight. '.repeat(3),
    });
    expect(create.status).toBe(201);
    const jobId = create.body.id;
    expect(create.body.jobCategoryId).toBe('jobcat_accounting-finance');

    // The employer edit form reads exactly this response to seed itself.
    const detail = await get(emp.cookies, `employer/jobs/${jobId}`);
    expect(detail.status).toBe(200);
    expect(detail.body.jobCategoryId).toBe('jobcat_accounting-finance');

    // Edit only the title, from a form that re-sends whatever the GET gave
    // it for jobCategoryId (falling back to null the same way a cleared
    // select would) -- this is the exact real-world shape of the data loss.
    const edit = await patch(emp.cookies, `employer/jobs/${jobId}`, {
      title: 'Senior Accountant',
      jobCategoryId: detail.body.jobCategoryId ?? null,
    });
    expect(edit.status).toBe(200);
    expect(edit.body.jobCategoryId).toBe('jobcat_accounting-finance');
    expect((await ctx.prisma.jobListing.findUniqueOrThrow({ where: { id: jobId } })).jobCategoryId).toBe('jobcat_accounting-finance');
  });

  /**
   * MDF-1800: jobCategoryIdSchema's own id-shape check (cuid2 or cuid or the
   * real jobcat_<slug> pattern) has no way to know whether a WELL-FORMED id
   * actually exists -- that is a database question, not a shape question.
   * Before this fix, nothing in apps/api/src/jobs checked existence, so a
   * shape-valid id for a row that was never seeded hit the JobCategory
   * foreign key on INSERT/UPDATE and surfaced as an unhandled Postgres
   * error (500), not a clean 400 naming the field.
   */
  it('MDF-1800: a well-formed but nonexistent jobCategoryId is a clean 400, not a 500 from the foreign key', async () => {
    const emp = await makeEmployer();
    // Passes jobCategoryIdSchema's cuid2 check (lowercase alphanumeric,
    // starts with a letter) but was never seeded or created -- exactly the
    // "well-formed, does not exist" case the id-shape validator cannot catch.
    const fakeId = 'cm2doesnotexist00000000000';

    const create = await post(emp.cookies, 'employer/jobs', {
      title: `Phantom Category ${uniq()}`,
      jobCategoryId: fakeId,
      employmentType: 'FULL_TIME',
      description: 'x'.repeat(30),
    });
    expect(create.status).toBe(400);
    expect(create.body.message).toMatch(/category/i);

    // Same check on edit: a draft that already has a real category cannot be
    // repointed at one that doesn't exist either.
    await ctx.prisma.$executeRaw`
      INSERT INTO "job_categories" ("id", "name", "slug", "isVisible", "sortOrder", "createdAt", "updatedAt")
      VALUES ('jobcat_other', 'Other', 'other', true, 200, now(), now())
      ON CONFLICT ("slug") DO NOTHING`;
    const draft = await post(emp.cookies, 'employer/jobs', {
      title: `Real Category ${uniq()}`,
      jobCategoryId: 'jobcat_other',
      employmentType: 'FULL_TIME',
      description: 'x'.repeat(30),
    });
    expect(draft.status).toBe(201);
    const edit = await patch(emp.cookies, `employer/jobs/${draft.body.id}`, { jobCategoryId: fakeId });
    expect(edit.status).toBe(400);
    expect(edit.body.message).toMatch(/category/i);
    // The job's real category must be untouched by the rejected edit.
    expect((await ctx.prisma.jobListing.findUniqueOrThrow({ where: { id: draft.body.id } })).jobCategoryId).toBe('jobcat_other');
  });

  /**
   * MDF-1774: jobCategoryId never got the '' -> null treatment every other
   * optional field in jobCore gets from optText. A cleared category select
   * sending '' (rather than omitting the field) failed jobCategoryIdSchema's
   * own strict id-shape check and surfaced as a confusing "Invalid cuid2" —
   * exactly Edward's reported error text, reproduced here at the HTTP
   * boundary rather than only at the schema level.
   */
  it("MDF-1774: an empty-string jobCategoryId is treated as 'no category', not rejected", async () => {
    const emp = await makeEmployer();
    const create = await post(emp.cookies, 'employer/jobs', {
      title: `Cleared Category ${uniq()}`,
      jobCategoryId: '',
      employmentType: 'FULL_TIME',
      description: 'No category selected on purpose. '.repeat(2),
    });
    expect(create.status).toBe(201);
    // serializeFull echoes the joined category relation as `category`, not a
    // raw `jobCategoryId` -- null here means the relation resolved to none.
    expect(create.body.category).toBeNull();
    expect((await ctx.prisma.jobListing.findUniqueOrThrow({ where: { id: create.body.id } })).jobCategoryId).toBeNull();

    // Same treatment on edit: clearing a previously-set category with '' nulls
    // it out instead of failing.
    const withCategory = await post(emp.cookies, 'employer/jobs', {
      title: `Then Cleared ${uniq()}`,
      jobCategoryId: 'jobcat_other',
      employmentType: 'FULL_TIME',
      description: 'Has a category, then clears it. '.repeat(2),
    });
    expect(withCategory.status).toBe(201);
    const cleared = await patch(emp.cookies, `employer/jobs/${withCategory.body.id}`, { jobCategoryId: '' });
    expect(cleared.status).toBe(200);
    expect(cleared.body.category).toBeNull();
    expect((await ctx.prisma.jobListing.findUniqueOrThrow({ where: { id: withCategory.body.id } })).jobCategoryId).toBeNull();
  });
});

describe('applications: submit rules + pipeline + privacy', () => {
  it('enforces guest denial, required questions, résumé ownership, and duplicate prevention', async () => {
    const emp = await makeEmployer();
    const { jobId, questionId } = await publishJob(emp);
    const seeker = await makeSeekerWithResume();

    // guest cannot apply
    expect((await request(ctx.server).post('/api/job-seeker/applications').send({ jobId })).status).toBe(401);
    // missing required answer → 400
    expect((await post(seeker.cookies, 'job-seeker/applications', { jobId, resumeId: seeker.resumeId })).status).toBe(400);
    // résumé belonging to someone else → 400
    const other = await makeSeekerWithResume();
    expect((await post(seeker.cookies, 'job-seeker/applications', { jobId, resumeId: other.resumeId, answers: [{ questionId, text: 'hi' }] })).status).toBe(400);
    // valid submission
    const ok = await post(seeker.cookies, 'job-seeker/applications', { jobId, resumeId: seeker.resumeId, answers: [{ questionId, text: 'Because I am great.' }] });
    expect(ok.status).toBe(201);
    expect(ok.body.status).toBe('SUBMITTED');
    expect(ok.body.answers[0]).toMatchObject({ prompt: 'Why you?', text: 'Because I am great.' }); // snapshot
    // duplicate active application → 400
    expect((await post(seeker.cookies, 'job-seeker/applications', { jobId, resumeId: seeker.resumeId, answers: [{ questionId, text: 'again' }] })).status).toBe(400);
  });

  it('runs the pipeline with validated transitions, private notes, résumé access + isolation, and notifies the applicant', async () => {
    const emp = await makeEmployer();
    const other = await makeEmployer();
    const { jobId, questionId } = await publishJob(emp);
    const seeker = await makeSeekerWithResume();
    const appId = (await post(seeker.cookies, 'job-seeker/applications', { jobId, resumeId: seeker.resumeId, answers: [{ questionId, text: 'pick me' }] })).body.id;

    // employer sees only their own applicants
    expect((await get(emp.cookies, 'employer/applications')).body.some((a: { id: string }) => a.id === appId)).toBe(true);
    expect((await get(other.cookies, `employer/applications/${appId}`)).status).toBe(404);
    // résumé access: owning employer yes, other employer no
    expect((await get(emp.cookies, `employer/applications/${appId}/resume-url`)).body.url).toContain('http');
    expect((await get(other.cookies, `employer/applications/${appId}/resume-url`)).status).toBe(404);
    // invalid transition rejected (SUBMITTED → HIRED)
    expect((await post(emp.cookies, `employer/applications/${appId}/status`, { status: 'HIRED' })).status).toBe(400);
    // valid pipeline: SHORTLISTED, then interview, then offer, then hired
    expect((await post(emp.cookies, `employer/applications/${appId}/status`, { status: 'SHORTLISTED' })).body.status).toBe('SHORTLISTED');
    await post(emp.cookies, `employer/applications/${appId}/notes`, { note: 'Strong candidate — internal only' });
    const sched = await post(emp.cookies, `employer/applications/${appId}/interviews`, { scheduledAt: new Date(Date.now() + 86400000).toISOString(), mode: 'VIDEO', location: 'https://meet.example/x' });
    expect(sched.body.status).toBe('INTERVIEW_SCHEDULED');
    expect((await post(emp.cookies, `employer/applications/${appId}/status`, { status: 'OFFER_EXTENDED' })).body.status).toBe('OFFER_EXTENDED');
    expect((await post(emp.cookies, `employer/applications/${appId}/status`, { status: 'HIRED' })).body.status).toBe('HIRED');

    // applicant view: sees status + timeline + interview, NEVER the private employer note
    const mine = await get(seeker.cookies, `job-seeker/applications/${appId}`);
    expect(mine.body.status).toBe('HIRED');
    expect(mine.body.employerNotes).toBeUndefined();
    expect(JSON.stringify(mine.body)).not.toContain('internal only');
    expect(mine.body.timeline.length).toBeGreaterThanOrEqual(4);
    expect(mine.body.interviews.length).toBe(1);
    // applicant was notified (JOB category notifications exist)
    const notes = await get(seeker.cookies, 'notifications?category=JOB');
    expect(notes.body.items.length).toBeGreaterThan(0);
    // employer↔applicant conversation is context-scoped and openable by both
    expect((await post(seeker.cookies, `job-seeker/applications/${appId}/conversation`)).status).toBe(201);
    expect((await post(emp.cookies, `employer/applications/${appId}/conversation`)).status).toBe(201);
  });

  it('blocks applications to closed/expired jobs and supports withdraw', async () => {
    const emp = await makeEmployer();
    // expired job
    const expired = await publishJob(emp, { deadline: new Date(Date.now() - 3 * 86400000) });
    const seeker = await makeSeekerWithResume();
    expect((await post(seeker.cookies, 'job-seeker/applications', { jobId: expired.jobId, resumeId: seeker.resumeId, answers: [{ questionId: expired.questionId, text: 'x' }] })).status).toBe(400);
    // closed job
    const open = await publishJob(emp);
    const appId = (await post(seeker.cookies, 'job-seeker/applications', { jobId: open.jobId, resumeId: seeker.resumeId, answers: [{ questionId: open.questionId, text: 'x' }] })).body.id;
    // withdraw, then re-apply is allowed (documented policy)
    expect((await post(seeker.cookies, `job-seeker/applications/${appId}/withdraw`)).body.status).toBe('WITHDRAWN');
    expect((await post(seeker.cookies, 'job-seeker/applications', { jobId: open.jobId, resumeId: seeker.resumeId, answers: [{ questionId: open.questionId, text: 'retry' }] })).status).toBe(201);
    // once closed, no new applications
    await post(emp.cookies, `employer/jobs/${open.jobId}/close`);
    const seeker2 = await makeSeekerWithResume();
    expect((await post(seeker2.cookies, 'job-seeker/applications', { jobId: open.jobId, resumeId: seeker2.resumeId, answers: [{ questionId: open.questionId, text: 'x' }] })).status).toBe(404);
  });
});

/**
 * Employer reads the APPLICANT's structured job-seeker profile (MDF —
 * SEEKER-PROFILE-REACHABILITY/EMPLOYER-APPLICANT-PROFILE). Bound to an
 * existing application and nothing wider — candidate search/browse is a
 * different, unauthorized feature and is never exercised here. Gated on
 * JobSeekerProfile.visibility: PRIVATE withholds it (and is the schema
 * default, so every pre-existing seeker stays inert); EMPLOYERS_ONLY and
 * PUBLIC_SUMMARY both return the full profile — no invented "summary" trim.
 */
describe('employer reads the applicant profile: application-bound, visibility-gated', () => {
  async function applyWithVisibility(visibility?: 'PRIVATE' | 'EMPLOYERS_ONLY' | 'PUBLIC_SUMMARY') {
    const emp = await makeEmployer();
    const { jobId, questionId } = await publishJob(emp);
    const seeker = await makeSeekerWithResume();
    if (visibility) {
      const upd = await request(ctx.server).put('/api/job-seeker/profile').set('Cookie', seeker.cookies).send({ preferredName: 'Visibility Test Seeker', visibility });
      expect(upd.status).toBe(200);
    }
    const skill = await request(ctx.server).post('/api/job-seeker/skills').set('Cookie', seeker.cookies).send({ name: 'Welding' });
    expect(skill.status).toBe(201);
    const appId = (await post(seeker.cookies, 'job-seeker/applications', { jobId, resumeId: seeker.resumeId, answers: [{ questionId, text: 'pick me' }] })).body.id;
    return { emp, seeker, appId };
  }

  it('PRIVATE withholds the profile, and the rest of the response is unchanged', async () => {
    const { emp, appId } = await applyWithVisibility('PRIVATE');
    const r = await get(emp.cookies, `employer/applications/${appId}`);
    expect(r.status).toBe(200);
    expect(r.body.applicantProfile).toBeUndefined();
    expect(r.body.status).toBe('SUBMITTED');
    expect(r.body.applicant.name).toBeTruthy();
  });

  it('MDF-1621: a brand-new profile with no explicit visibility carries the new default, EMPLOYERS_ONLY — visible to an employer holding its application, invisible to one who does not', async () => {
    const { emp, appId } = await applyWithVisibility(); // no visibility set -> schema default EMPLOYERS_ONLY
    const r = await get(emp.cookies, `employer/applications/${appId}`);
    expect(r.status).toBe(200);
    expect(r.body.applicantProfile).toBeTruthy();
    expect(r.body.applicantProfile.skills.some((s: { name: string }) => s.name === 'Welding')).toBe(true);

    const stranger = await makeEmployer();
    expect((await get(stranger.cookies, `employer/applications/${appId}`)).status).toBe(404);
  });

  it('MDF-1621: an already-stored PRIVATE profile is untouched by the new default — a later, unrelated profile edit does not flip it', async () => {
    const { emp, seeker, appId } = await applyWithVisibility('PRIVATE');

    // An unrelated field update (no visibility in the body) must leave the
    // stored PRIVATE value exactly as it was — the column default applies
    // only at INSERT, and the service passes visibility: undefined through
    // to Prisma when the DTO omits it, which Prisma treats as "don't touch
    // this field" on an update. This is the owner's approval condition for
    // MDF-1621: no existing profile changes.
    const upd = await request(ctx.server)
      .put('/api/job-seeker/profile')
      .set('Cookie', seeker.cookies)
      .send({ preferredName: 'Visibility Test Seeker (edited)' });
    expect(upd.status).toBe(200);
    expect(upd.body.visibility).toBe('PRIVATE');

    const r = await get(emp.cookies, `employer/applications/${appId}`);
    expect(r.status).toBe(200);
    expect(r.body.applicantProfile).toBeUndefined();
  });

  it('EMPLOYERS_ONLY returns the real structured profile', async () => {
    const { emp, appId } = await applyWithVisibility('EMPLOYERS_ONLY');
    const r = await get(emp.cookies, `employer/applications/${appId}`);
    expect(r.body.applicantProfile).toBeTruthy();
    expect(r.body.applicantProfile.preferredName).toBe('Visibility Test Seeker');
    expect(r.body.applicantProfile.skills.some((s: { name: string }) => s.name === 'Welding')).toBe(true);
  });

  it('PUBLIC_SUMMARY also returns the full profile — a seeker who chose PUBLIC chose MORE openness than employers-only', async () => {
    const { emp, appId } = await applyWithVisibility('PUBLIC_SUMMARY');
    const r = await get(emp.cookies, `employer/applications/${appId}`);
    expect(r.body.applicantProfile).toBeTruthy();
    expect(r.body.applicantProfile.preferredName).toBe('Visibility Test Seeker');
  });

  it('an employer with NO application from this seeker is refused, even when the profile is visible', async () => {
    const { appId } = await applyWithVisibility('EMPLOYERS_ONLY');
    const stranger = await makeEmployer();
    expect((await get(stranger.cookies, `employer/applications/${appId}`)).status).toBe(404);
  });

  it('a second employer who DOES hold an application from the same seeker is allowed — the gate is "holds an application", not "is this one company"', async () => {
    const empA = await makeEmployer();
    const empB = await makeEmployer();
    const jobA = await publishJob(empA);
    const jobB = await publishJob(empB);
    const seeker = await makeSeekerWithResume();
    const upd = await request(ctx.server).put('/api/job-seeker/profile').set('Cookie', seeker.cookies).send({ preferredName: 'Two Employers Seeker', visibility: 'EMPLOYERS_ONLY' });
    expect(upd.status).toBe(200);
    const appA = (await post(seeker.cookies, 'job-seeker/applications', { jobId: jobA.jobId, resumeId: seeker.resumeId, answers: [{ questionId: jobA.questionId, text: 'x' }] })).body.id;
    const appB = (await post(seeker.cookies, 'job-seeker/applications', { jobId: jobB.jobId, resumeId: seeker.resumeId, answers: [{ questionId: jobB.questionId, text: 'y' }] })).body.id;
    expect((await get(empA.cookies, `employer/applications/${appA}`)).body.applicantProfile?.preferredName).toBe('Two Employers Seeker');
    expect((await get(empB.cookies, `employer/applications/${appB}`)).body.applicantProfile?.preferredName).toBe('Two Employers Seeker');
  });
});

/**
 * EMPLOYER-PROFILE-PROJECTION: the applicantProfile above is now an ALLOWLIST
 * (JobSeekerService.getForEmployer), not a reuse of getOwn(). Two things
 * getOwn() happily includes must never reach an employer this way:
 *   1. salaryExpectMinor — gated on its OWN consent, salaryExpectPublic, a
 *      narrower opt-in than the profile-wide `visibility` the describe block
 *      above already covers. Scanning the whole body, not one field, is the
 *      same discipline as the PIN leak checks elsewhere in this suite: a
 *      number that escaped through a field nobody named would still be a
 *      leak, and a narrow `expect(body.salaryExpectMinor).toBeNull()` cannot
 *      see that.
 *   2. The seeker's full résumé list — an employer's only résumé access is
 *      the ONE file attached to THEIR application (employerResumeUrl),
 *      never a profile-wide listing of every résumé the seeker has ever
 *      uploaded, some of which may name other employers.
 */
describe('EMPLOYER-PROFILE-PROJECTION: salary consent and résumé-list leak', () => {
  const SALARY_MINOR = 250000; // BZD 2,500.00 — distinctive enough to find anywhere in the body
  async function applyWithSalary(salaryExpectPublic: boolean) {
    const emp = await makeEmployer();
    const { jobId, questionId } = await publishJob(emp);
    const seeker = await makeSeekerWithResume();
    const upd = await request(ctx.server)
      .put('/api/job-seeker/profile')
      .set('Cookie', seeker.cookies)
      .send({ preferredName: 'Salary Test Seeker', visibility: 'EMPLOYERS_ONLY', salaryExpectMinor: SALARY_MINOR, salaryPeriod: 'MONTH', salaryExpectPublic });
    expect(upd.status).toBe(200);
    // A second résumé the seeker never attaches to this application — its
    // label is the thing that must never reach this employer.
    const pre2 = await post(seeker.cookies, 'job-seeker/resumes/presign', { fileName: 'other.pdf', contentType: 'application/pdf', sizeBytes: PDF.length });
    expect(pre2.status).toBe(201);
    expect(await putToPresigned(pre2.body.uploadUrl, PDF, 'application/pdf')).toBe(200);
    const conf2 = await post(seeker.cookies, 'job-seeker/resumes', { storageKey: pre2.body.key, label: 'Decoy CV for Another Employer' });
    expect(conf2.status).toBe(201);
    const appId = (await post(seeker.cookies, 'job-seeker/applications', { jobId, resumeId: seeker.resumeId, answers: [{ questionId, text: 'pick me' }] })).body.id;
    return { emp, seeker, appId };
  }

  it('salaryExpectPublic false: the response carries no salary figure anywhere, under any field name', async () => {
    const { emp, appId } = await applyWithSalary(false);
    const r = await get(emp.cookies, `employer/applications/${appId}`);
    expect(r.status).toBe(200);
    expect(r.body.applicantProfile.salaryExpectMinor).toBeNull();
    expect(findPinLeak(r.body, String(SALARY_MINOR))).toBeNull();
  });

  it('salaryExpectPublic true: the salary figure is present', async () => {
    const { emp, appId } = await applyWithSalary(true);
    const r = await get(emp.cookies, `employer/applications/${appId}`);
    expect(r.body.applicantProfile.salaryExpectMinor).toBe(SALARY_MINOR);
    expect(r.body.applicantProfile.salaryPeriod).toBe('MONTH');
  });

  it('the employer response carries no résumé metadata beyond what the application itself already carried', async () => {
    const { emp, appId } = await applyWithSalary(true);
    const r = await get(emp.cookies, `employer/applications/${appId}`);
    expect(r.status).toBe(200);
    expect(r.body.applicantProfile.resumes).toBeUndefined();
    // The decoy résumé's own label must not surface anywhere in the body —
    // not in applicantProfile, not folded into any other field.
    expect(JSON.stringify(r.body)).not.toContain('Decoy CV for Another Employer');
    // The attached résumé's OWN metadata (the application's own "resume"
    // field, unrelated to the profile projection) is unaffected.
    expect(r.body.resume.label).toBe('My CV');
  });

  it("the seeker's own profile view is unchanged: salary and the full résumé list both still return, consent or not", async () => {
    const { seeker } = await applyWithSalary(false); // salaryExpectPublic:false — getOwn ignores that; it's the owner
    const mine = await get(seeker.cookies, 'job-seeker/profile');
    expect(mine.status).toBe(200);
    expect(mine.body.salaryExpectMinor).toBe(SALARY_MINOR);
    expect(mine.body.resumes).toHaveLength(2);
    expect(mine.body.resumes.map((r: { label: string }) => r.label).sort()).toEqual(['Decoy CV for Another Employer', 'My CV']);
  });

  it("confirms the résumé metadata's own downloadUrl is a dead end for an employer: ownResumeUrl scopes to the CALLER's own profile, so the seeker's résumé id never resolves under the employer's session", async () => {
    const { seeker } = await applyWithSalary(true);
    const emp = await makeEmployer();
    // The employer has no job-seeker profile at all — requireProfile() 404s
    // before the résumé lookup even runs.
    expect((await get(emp.cookies, `job-seeker/resumes/${seeker.resumeId}/url`)).status).toBe(404);
    // Even an employer who ALSO happens to hold their own seeker profile
    // cannot reach it: ownResumeUrl scopes the résumé lookup to the
    // CALLER's own profileId, and the seeker's résumé belongs to a
    // different profile entirely.
    await request(ctx.server).put('/api/job-seeker/profile').set('Cookie', emp.cookies).send({ preferredName: 'Also A Seeker' });
    expect((await get(emp.cookies, `job-seeker/resumes/${seeker.resumeId}/url`)).status).toBe(404);
  });
});

describe('résumé privacy + saved jobs + admin gating', () => {
  it('keeps résumés private (owner signed URL; no public field) and supports saved jobs', async () => {
    const emp = await makeEmployer();
    const { jobId, slug } = await publishJob(emp);
    const seeker = await makeSeekerWithResume();
    // owner gets a signed URL; the public job detail never exposes résumé/storage keys
    expect((await get(seeker.cookies, `job-seeker/resumes/${seeker.resumeId}/url`)).body.url).toContain('http');
    expect(JSON.stringify((await guest(`jobs/${slug}`)).body)).not.toContain('jobs/resumes/');
    // save / list / unsave
    expect((await post(seeker.cookies, `job-seeker/saved/${jobId}`)).body).toEqual({ saved: true });
    expect((await get(seeker.cookies, 'job-seeker/saved')).body.items.length).toBe(1);
    expect((await get(seeker.cookies, 'job-seeker/saved/ids')).body.jobIds).toContain(jobId);
    expect((await request(ctx.server).post(`/api/job-seeker/saved/${jobId}`)).status).toBe(401); // guest
  });

  /**
   * MDF-1803 finding 5: JobCard.category was dropped by 3 of card()'s 4
   * callers in JobDiscoveryService (related/listSaved/listRecentlyViewed) --
   * card()'s own input type never included jobCategory, so category was
   * structurally impossible to add without changing card() itself. Fixed
   * inside card(), not at the three call sites.
   */
  it('MDF-1803: saved, recently-viewed and related jobs all carry their category', async () => {
    await ctx.prisma.$executeRaw`
      INSERT INTO "job_categories" ("id", "name", "slug", "isVisible", "sortOrder", "createdAt", "updatedAt")
      VALUES ('jobcat_mdf1803-test', 'MDF-1803 Category', 'mdf1803-category', true, 50, now(), now())
      ON CONFLICT ("slug") DO NOTHING`;

    const emp = await makeEmployer();
    async function publishCategorized(title: string) {
      const create = await post(emp.cookies, 'employer/jobs', { title, jobCategoryId: 'jobcat_mdf1803-test', employmentType: 'FULL_TIME', description: 'x'.repeat(30) });
      expect(create.status).toBe(201);
      const jobId = create.body.id;
      expect((await post(emp.cookies, `employer/jobs/${jobId}/questions`, { prompt: 'Why you?', type: 'SHORT_TEXT', required: true })).status).toBe(201);
      expect((await post(emp.cookies, `employer/jobs/${jobId}/submit`)).body.status).toBe('SUBMITTED');
      expect((await post(adminCookies, `admin/jobs/${jobId}/moderate`, { action: 'APPROVE' })).status).toBe(201);
      return { jobId, slug: create.body.slug as string };
    }
    const first = await publishCategorized(`Categorized Job ${uniq()}`);
    const second = await publishCategorized(`Sibling Categorized Job ${uniq()}`);

    const seeker = await register(`seek_mdf1803_${uniq()}@example.bz`);
    expect((await post(seeker.cookies, `job-seeker/saved/${second.jobId}`)).body).toEqual({ saved: true });
    expect((await post(seeker.cookies, `job-seeker/recently-viewed/${second.jobId}`)).status).toBe(201);

    const saved = await get(seeker.cookies, 'job-seeker/saved');
    expect(saved.body.items[0].category?.slug).toBe('mdf1803-category');

    const recentlyViewed = await get(seeker.cookies, 'job-seeker/recently-viewed');
    expect(recentlyViewed.body.items[0].category?.slug).toBe('mdf1803-category');

    const detail = await guest(`jobs/${first.slug}`);
    expect(detail.status).toBe(200);
    const related = detail.body.related as Array<{ id: string; category: { slug: string } | null }>;
    expect(related.some((r) => r.id === second.jobId && r.category?.slug === 'mdf1803-category')).toBe(true);
  });

  it('gates admin moderation + reports behind permissions', async () => {
    const emp = await makeEmployer();
    const { jobId } = await publishJob(emp);
    const cust = await register(`c_${uniq()}@example.bz`);
    // report a job (any authed user)
    expect((await post(cust.cookies, `job-seeker/report/${jobId}`, { reason: 'SCAM' })).status).toBe(201);
    // customer cannot reach admin moderation
    expect((await get(cust.cookies, 'admin/jobs')).status).toBe(403);
    expect((await get(cust.cookies, 'admin/jobs/reports')).status).toBe(403);
    // admin sees the report + moderation list
    expect((await get(adminCookies, 'admin/jobs/reports')).body.some((r: { jobId: string }) => r.jobId === jobId)).toBe(true);
    expect((await get(adminCookies, 'admin/jobs?reported=true')).body.some((j: { id: string }) => j.id === jobId)).toBe(true);
    expect((await get(adminCookies, 'admin/jobs/analytics')).status).toBe(200);
  });
});

// Permission-coverage sweep (MDF-758 follow-up): the "admin gating" test above
// proves an ordinary customer is refused, but every existing admin/jobs caller
// in this file used the full super-admin session -- nothing proved that an
// ADMIN holding some OTHER permission is refused these four specific gates.
describe('permission boundary: jobs.read / employers.read / employers.moderate / jobs.moderate', () => {
  it('forbids an admin WITHOUT jobs.read from listing jobs', async () => {
    const limited = await seedLimitedAdmin(ctx.prisma, `nojobsread_${uniq()}@example.bz`, ['users.read']);
    const limitedCookies = await login(limited.email, limited.password);
    expect((await get(limitedCookies, 'admin/jobs')).status).toBe(403);
  });

  it('succeeds for the same kind of administrator once jobs.read is granted', async () => {
    const emp = await makeEmployer();
    const { jobId } = await publishJob(emp);
    const granted = await seedLimitedAdmin(ctx.prisma, `withjobsread_${uniq()}@example.bz`, ['users.read', 'jobs.read']);
    const grantedCookies = await login(granted.email, granted.password);
    const res = await get(grantedCookies, 'admin/jobs');
    expect(res.status).toBe(200);
    expect(res.body.some((j: { id: string }) => j.id === jobId)).toBe(true);
  });

  it('forbids an admin WITHOUT employers.read from listing employers', async () => {
    const limited = await seedLimitedAdmin(ctx.prisma, `noempread_${uniq()}@example.bz`, ['jobs.read']);
    const limitedCookies = await login(limited.email, limited.password);
    expect((await get(limitedCookies, 'admin/jobs/employers')).status).toBe(403);
  });

  it('succeeds for the same kind of administrator once employers.read is granted', async () => {
    const emp = await makeEmployer();
    const granted = await seedLimitedAdmin(ctx.prisma, `withempread_${uniq()}@example.bz`, ['jobs.read', 'employers.read']);
    const grantedCookies = await login(granted.email, granted.password);
    const res = await get(grantedCookies, 'admin/jobs/employers');
    expect(res.status).toBe(200);
    const mine = await ctx.prisma.employerProfile.findUniqueOrThrow({ where: { userId: emp.userId } });
    expect(res.body.some((e: { id: string }) => e.id === mine.id)).toBe(true);
  });

  it('forbids an admin WITHOUT employers.moderate from suspending an employer', async () => {
    const emp = await makeEmployer();
    const profile = await ctx.prisma.employerProfile.findUniqueOrThrow({ where: { userId: emp.userId } });
    const limited = await seedLimitedAdmin(ctx.prisma, `noempmod_${uniq()}@example.bz`, ['employers.read']);
    const limitedCookies = await login(limited.email, limited.password);
    const res = await post(limitedCookies, `admin/jobs/employers/${profile.id}/suspend`, { reason: 'should not work' });
    expect(res.status).toBe(403);
    const after = await ctx.prisma.employerProfile.findUniqueOrThrow({ where: { id: profile.id } });
    expect(after.approvalStatus).toBe('APPROVED');
  });

  it('succeeds for the same kind of administrator once employers.moderate is granted', async () => {
    const emp = await makeEmployer();
    const profile = await ctx.prisma.employerProfile.findUniqueOrThrow({ where: { userId: emp.userId } });
    const granted = await seedLimitedAdmin(ctx.prisma, `withempmod_${uniq()}@example.bz`, ['employers.read', 'employers.moderate']);
    const grantedCookies = await login(granted.email, granted.password);
    const res = await post(grantedCookies, `admin/jobs/employers/${profile.id}/suspend`, { reason: 'should work' });
    expect(res.status).toBe(201);
    const after = await ctx.prisma.employerProfile.findUniqueOrThrow({ where: { id: profile.id } });
    expect(after.approvalStatus).toBe('SUSPENDED');
  });

  it('forbids an admin WITHOUT jobs.moderate from moderating a job', async () => {
    const emp = await makeEmployer();
    const { jobId } = await publishJob(emp);
    const limited = await seedLimitedAdmin(ctx.prisma, `nojobsmod_${uniq()}@example.bz`, ['jobs.read']);
    const limitedCookies = await login(limited.email, limited.password);
    const res = await post(limitedCookies, `admin/jobs/${jobId}/moderate`, { action: 'SUSPEND' });
    expect(res.status).toBe(403);
    const job = await ctx.prisma.jobListing.findUniqueOrThrow({ where: { id: jobId } });
    expect(job.status).toBe('PUBLISHED');
  });

  it('succeeds for the same kind of administrator once jobs.moderate is granted', async () => {
    const emp = await makeEmployer();
    const { jobId } = await publishJob(emp);
    const granted = await seedLimitedAdmin(ctx.prisma, `withjobsmod_${uniq()}@example.bz`, ['jobs.read', 'jobs.moderate']);
    const grantedCookies = await login(granted.email, granted.password);
    const res = await post(grantedCookies, `admin/jobs/${jobId}/moderate`, { action: 'SUSPEND' });
    expect(res.status).toBe(201);
    const job = await ctx.prisma.jobListing.findUniqueOrThrow({ where: { id: jobId } });
    expect(job.status).toBe('SUSPENDED');
  });
});

/**
 * Interviews: the least-tested corner of the vertical (BMPL-141 follow-up).
 *
 * Two decided facts are PINNED here so nobody later "fixes" them server-side:
 * the orchestrator ruled (2026-09-22) that interview notes and status-change
 * notes ARE candidate-visible — the private channel is employerNotes, and only
 * employerNotes. And the interview PATCH carries the one ownership check in
 * the module that does not go through ownedApplication; until now nothing
 * proved it refuses a foreign employer.
 */
describe('interviews: ownership, and which notes the candidate sees', () => {
  /** Employer + published job + a submitted application from a fresh seeker. */
  async function applied() {
    const emp = await makeEmployer();
    const { jobId, questionId } = await publishJob(emp);
    const seeker = await makeSeekerWithResume();
    const ok = await post(seeker.cookies, 'job-seeker/applications', {
      jobId, resumeId: seeker.resumeId, answers: [{ questionId, text: 'Because I am great.' }],
    });
    expect(ok.status).toBe(201);
    return { emp, seeker, appId: ok.body.id as string };
  }

  it('a foreign employer updating an interview reads exactly like a missing one', async () => {
    const { emp, appId } = await applied();
    const sched = await post(emp.cookies, `employer/applications/${appId}/interviews`, {
      scheduledAt: new Date(Date.now() + 86400000).toISOString(), mode: 'VIDEO', location: 'https://meet.example/x',
    });
    expect(sched.status).toBe(201);
    const interviewId = sched.body.interviews[0].id;

    const rival = await makeEmployer();
    const foreign = await patch(rival.cookies, `employer/interviews/${interviewId}`, { status: 'CANCELLED' });
    const missing = await patch(rival.cookies, 'employer/interviews/nonexistent00000000000000', { status: 'CANCELLED' });
    expect(foreign.status).toBe(404);
    expect(missing.status).toBe(404);
    expect(foreign.body).toEqual(missing.body);
    // And the probe changed nothing.
    const row = await ctx.prisma.jobInterview.findUniqueOrThrow({ where: { id: interviewId } });
    expect(row.status).not.toBe('CANCELLED');
  });

  it('the candidate sees interview notes and status notes — and never employerNotes', async () => {
    const { emp, seeker, appId } = await applied();
    // The three note channels, with distinguishable sentinels.
    expect((await post(emp.cookies, `employer/applications/${appId}/status`, {
      status: 'UNDER_REVIEW', note: 'STATUSNOTE-VISIBLE-SENTINEL',
    })).status).toBe(201);
    expect((await post(emp.cookies, `employer/applications/${appId}/interviews`, {
      scheduledAt: new Date(Date.now() + 86400000).toISOString(), mode: 'IN_PERSON', location: 'Front desk',
      notes: 'IVNOTE-VISIBLE-SENTINEL bring two forms of ID',
    })).status).toBe(201);
    expect((await post(emp.cookies, `employer/applications/${appId}/notes`, {
      note: 'EMPLOYERNOTE-PRIVATE-SENTINEL weak references',
    })).status).toBe(201);

    const mine = await get(seeker.cookies, `job-seeker/applications/${appId}`);
    expect(mine.status).toBe(200);
    const raw = JSON.stringify(mine.body);
    // Ruled candidate-visible: the interview note and the status-change note.
    expect(raw).toContain('IVNOTE-VISIBLE-SENTINEL');
    expect(raw).toContain('STATUSNOTE-VISIBLE-SENTINEL');
    // The one private channel stays private — not under any key, anywhere.
    expect(raw).not.toContain('EMPLOYERNOTE-PRIVATE-SENTINEL');

    // The employer's own view still carries it.
    const theirs = await get(emp.cookies, `employer/applications/${appId}`);
    expect(JSON.stringify(theirs.body)).toContain('EMPLOYERNOTE-PRIVATE-SENTINEL');
  });

  it('the owner reschedules and cancels, and the candidate sees the outcome', async () => {
    const { emp, seeker, appId } = await applied();
    const sched = await post(emp.cookies, `employer/applications/${appId}/interviews`, {
      scheduledAt: new Date(Date.now() + 86400000).toISOString(), mode: 'VIDEO', location: 'https://meet.example/x',
    });
    expect(sched.status).toBe(201);
    const interviewId = sched.body.interviews[0].id;

    // Reschedule: a new time flips the status without it being spelled out.
    const newTime = new Date(Date.now() + 2 * 86400000).toISOString();
    const moved = await patch(emp.cookies, `employer/interviews/${interviewId}`, { scheduledAt: newTime });
    expect(moved.status).toBe(200);
    expect(moved.body.interviews.find((iv: { id: string }) => iv.id === interviewId).status).toBe('RESCHEDULED');

    // Cancel: an explicit status the candidate's view reflects.
    expect((await patch(emp.cookies, `employer/interviews/${interviewId}`, { status: 'CANCELLED' })).status).toBe(200);
    const mine = await get(seeker.cookies, `job-seeker/applications/${appId}`);
    expect(mine.body.interviews.find((iv: { id: string }) => iv.id === interviewId).status).toBe('CANCELLED');
  });
});

/**
 * Notification event codes (BMPL-149): every one of these used to reuse the
 * marketplace's PRODUCT_MODERATED, so notification analytics could not tell a
 * job event from a product one. The protected state is the stored `event`
 * column on the notification row, not the 200/201 the action already returns
 * — asserted directly, per the floor's state-not-shape standard.
 */
describe('notification event codes are job-specific, not PRODUCT_MODERATED (BMPL-149)', () => {
  // LATEST-ROW ASSUMPTION (BMPL-243): same shape as dispatch.integration.
  // spec.ts's latestEvent -- see that comment for the full explanation and
  // the real precedent. Here it covers two distinct fragile uses: the
  // 4-step seeker chain below (JOB_APPLICATION_SUBMITTED -> STATUS_CHANGED ->
  // JOB_INTERVIEW_SCHEDULED -> JOB_INTERVIEW_UPDATED, all mutually distinct
  // today), and adminUserId being checked in two SEPARATE tests in this file
  // (ADMIN_JOB_LISTING_SUBMITTED, then JOB_REPORTED) -- safe only as long as
  // those two codes never collide with each other or with anything else this
  // shared admin account gets notified about elsewhere in this file.
  async function latestEvent(userId: string) {
    const row = await ctx.prisma.notificationRecipient.findFirstOrThrow({
      where: { userId },
      include: { notification: true },
      orderBy: { id: 'desc' },
    });
    return row.notification.event;
  }

  it('a job listing submitted for review tells admins with its own event, and approval tells the employer with its own', async () => {
    const emp = await makeEmployer();
    // publishJob() submits then approves; check admins were told at submit time
    // by reading the admin recipient's row directly rather than re-deriving it.
    const create = await post(emp.cookies, 'employer/jobs', { title: `Event Job ${uniq()}`, employmentType: 'FULL_TIME', description: 'Build things. '.repeat(5), workArrangement: 'ONSITE', district: 'BELIZE' });
    expect(create.status).toBe(201);
    expect((await post(emp.cookies, `employer/jobs/${create.body.id}/submit`)).status).toBe(201);
    expect(await latestEvent(adminUserId)).toBe('ADMIN_JOB_LISTING_SUBMITTED');

    const mod = await post(adminCookies, `admin/jobs/${create.body.id}/moderate`, { action: 'APPROVE' });
    expect(mod.status).toBe(201);
    expect(await latestEvent(emp.userId)).toBe('JOB_LISTING_MODERATED');
  });

  it('the application pipeline carries its own event at every step', async () => {
    const emp = await makeEmployer();
    const { jobId, questionId } = await publishJob(emp);
    const seeker = await makeSeekerWithResume();

    const applied = await post(seeker.cookies, 'job-seeker/applications', { jobId, resumeId: seeker.resumeId, answers: [{ questionId, text: 'pick me' }] });
    expect(applied.status).toBe(201);
    expect(await latestEvent(emp.userId)).toBe('JOB_APPLICATION_RECEIVED');
    expect(await latestEvent(seeker.userId)).toBe('JOB_APPLICATION_SUBMITTED');
    const appId = applied.body.id;

    expect((await post(emp.cookies, `employer/applications/${appId}/status`, { status: 'SHORTLISTED' })).status).toBe(201);
    expect(await latestEvent(seeker.userId)).toBe('JOB_APPLICATION_STATUS_CHANGED');

    const sched = await post(emp.cookies, `employer/applications/${appId}/interviews`, { scheduledAt: new Date(Date.now() + 86400000).toISOString(), mode: 'VIDEO', location: 'https://meet.example/x' });
    expect(sched.status).toBe(201);
    expect(await latestEvent(seeker.userId)).toBe('JOB_INTERVIEW_SCHEDULED');
    const interviewId = sched.body.interviews[0].id;

    expect((await patch(emp.cookies, `employer/interviews/${interviewId}`, { location: 'https://meet.example/y' })).status).toBe(200);
    expect(await latestEvent(seeker.userId)).toBe('JOB_INTERVIEW_UPDATED');
  });

  it('a withdrawal tells the employer with its own event', async () => {
    const emp = await makeEmployer();
    const { jobId, questionId } = await publishJob(emp);
    const seeker = await makeSeekerWithResume();
    const appId = (await post(seeker.cookies, 'job-seeker/applications', { jobId, resumeId: seeker.resumeId, answers: [{ questionId, text: 'x' }] })).body.id;

    expect((await post(seeker.cookies, `job-seeker/applications/${appId}/withdraw`)).status).toBe(201);
    expect(await latestEvent(emp.userId)).toBe('JOB_APPLICATION_WITHDRAWN');
  });

  it('a reported job tells admins under its own event, not the settlement-failure code (BMPL-214)', async () => {
    const emp = await makeEmployer();
    const { jobId } = await publishJob(emp);
    const cust = await register(`c_${uniq()}@example.bz`);
    expect((await post(cust.cookies, `job-seeker/report/${jobId}`, { reason: 'SCAM' })).status).toBe(201);
    expect(await latestEvent(adminUserId)).toBe('JOB_REPORTED');
  });
});

describe('cap/CAS guards under a real race (MDF-1827)', () => {
  /**
   * submit() is a plain status CAS (BMPL-style: updateMany re-checks status, loser gets
   * the same refusal it would have gotten from a stale read, never a duplicate success).
   * Before the fix this was a read-then-unconditional-update: two concurrent submits both
   * read DRAFT, both passed the EDITABLE check, and both updated + both recorded their own
   * JOB_SUBMITTED audit row — the property to prove is that duplicate audit row, since the
   * final status (SUBMITTED) looks identical either way.
   */
  it('twenty concurrent submits leave exactly one SUBMITTED claim, not several', async () => {
    const emp = await makeEmployer();
    const create = await post(emp.cookies, 'employer/jobs', { title: `Submit Race ${uniq()}`, employmentType: 'FULL_TIME', description: 'Build things. '.repeat(5), workArrangement: 'ONSITE', district: 'BELIZE' });
    expect(create.status).toBe(201);
    const jobId = create.body.id;

    // Twenty racers, not two — a plain read-then-update's critical window is narrow
    // enough that a couple of callers alone land outside it too often to prove anything
    // (measured empirically: 5 never reproduced the duplicate against the unfixed code
    // in several tries; 20 reliably did). More concurrent callers raises the odds that
    // some pair's reads genuinely overlap before either's write commits.
    const probe = await raceWithRequiredOverlap(
      ctx.prisma,
      Array.from({ length: 20 }, () => () => post(emp.cookies, `employer/jobs/${jobId}/submit`)),
    );
    const oks = probe.responses.filter((r) => r.status === 201);
    for (const r of probe.responses) if (r.status !== 201) expect(r.status).toBe(400);
    expect(oks).toHaveLength(1);

    const job = await ctx.prisma.jobListing.findUniqueOrThrow({ where: { id: jobId } });
    expect(job.status).toBe('SUBMITTED');
    const submittedRows = await ctx.prisma.auditLog.findMany({ where: { action: 'JOB_SUBMITTED' } });
    expect(submittedRows.filter((r) => (r.newValue as { jobId?: string } | null)?.jobId === jobId)).toHaveLength(1);
  });

  /**
   * scheduleInterview() has no numeric cap (several interviews over time is legitimate) —
   * its guard is a closed-status check with no marker to claim, so the fix locks the whole
   * read-check-create-transition sequence on the parent application row. Before the fix, the
   * SHORTLISTED -> INTERVIEW_REQUESTED -> INTERVIEW_SCHEDULED chain ran off a stale read with
   * no lock at all, so concurrent callers all replayed the full chain, writing N of each event
   * instead of 1. The interview rows themselves (N, one per call) are NOT the bug — duplicating
   * the transition's own event trail is, so that is what this asserts. Twenty racers, not two —
   * same reason as the submit() race above: measured empirically, two callers alone passed by
   * accident against the unfixed code too often to prove anything.
   */
  it('twenty concurrent interview schedules replay the SHORTLISTED transition only once', async () => {
    const emp = await makeEmployer();
    const { jobId, questionId } = await publishJob(emp);
    const seeker = await makeSeekerWithResume();
    const applied = await post(seeker.cookies, 'job-seeker/applications', { jobId, resumeId: seeker.resumeId, answers: [{ questionId, text: 'pick me' }] });
    expect(applied.status).toBe(201);
    const appId = applied.body.id;
    expect((await post(emp.cookies, `employer/applications/${appId}/status`, { status: 'SHORTLISTED' })).status).toBe(201);

    const body = { scheduledAt: new Date(Date.now() + 86400000).toISOString(), mode: 'VIDEO', location: 'https://meet.example/race' };
    const probe = await raceWithRequiredOverlap(
      ctx.prisma,
      Array.from({ length: 20 }, () => () => post(emp.cookies, `employer/applications/${appId}/interviews`, body)),
    );
    for (const r of probe.responses) expect(r.status).toBe(201);

    const app = await ctx.prisma.jobApplication.findUniqueOrThrow({ where: { id: appId } });
    expect(app.status).toBe('INTERVIEW_SCHEDULED');
    const events = await ctx.prisma.jobApplicationEvent.findMany({ where: { applicationId: appId } });
    expect(events.filter((e) => e.toStatus === 'INTERVIEW_REQUESTED')).toHaveLength(1);
    expect(events.filter((e) => e.toStatus === 'INTERVIEW_SCHEDULED')).toHaveLength(1);
  });

  /**
   * confirmResume() is a genuine count cap (MAX_RESUMES_PER_SEEKER) with no marker and no
   * unique constraint behind it — the only thing stopping a 6th résumé is the count read.
   * Fill to one below the cap directly via Prisma (this test is about the cap's atomicity
   * under a race, not about exercising real uploads for the filler rows), then race twenty
   * calls that would all read the same pre-lock count without the lock. Twenty, not two —
   * same reason as the submit()/scheduleInterview() races above: measured empirically, two
   * callers alone passed by accident against the unfixed code too often to prove anything.
   */
  it('twenty concurrent résumé confirms only let one claim the last slot', async () => {
    // MDF-1827 (round 2): this test used to generate its 20 racing keys with a REAL
    // presigned PUT per racer (chunked 4-at-a-time), and confirmResume() itself then
    // calls storage.headObject() — ALSO real — between its count and its create,
    // fired 20-way concurrently by the race below. CI's MinIO is a bare, unlimited
    // `docker run`, and god's report on MDF-1827 is that it drops connections
    // (ECONNRESET) under the race's 20-way concurrent HEAD specifically. Measured
    // directly here (not inferred): the chunked real-PUT SETUP phase alone — before
    // the race ever starts — reproduced the identical ECONNRESET locally in roughly
    // half of a half-dozen runs, so the setup upload is a second, independent real
    // dependency on MinIO surviving concurrency, not only the race's own HEAD calls.
    //
    // The race's SUBJECT is the Postgres CAS guard; nothing in it reads
    // the uploaded bytes, so neither real call is load-bearing for what this test
    // asserts — both are incidental plumbing confirmResume happens to pass through.
    // Removed both: `storage.buildKey()` is the exact, no-network key-generation call
    // `presignUpload` itself makes, so these 20 keys are real-shaped without a real
    // upload; `headObject` is stubbed to return metadata consistent with the PDF this
    // test would otherwise have PUT for real. Their real behaviour against MinIO is
    // already proven — serially, with no stub, on the SAME storage namespace — by
    // `makeSeekerWithResume()` (line 66) and the duplicate-résumé test (line ~574).
    const storage = ctx.app.get(StorageService);
    const headSpy = vi.spyOn(storage, 'headObject').mockResolvedValue({ contentType: 'application/pdf', sizeBytes: PDF.length });
    let profileId = '';
    try {
      // MDF-1827 (round 4): confirmResume's claim is now one bare `UPDATE
      // ... RETURNING`, not a FOR UPDATE transaction — fast enough that a
      // single-shot 20-way race frequently finishes before
      // raceOverSeparateConnections' pg_stat_activity poll ever samples 2+
      // backends active at once (observed directly: a real run here threw
      // "peakConcurrentActive=1 observed=false" at 387ms total). That is an
      // inconclusive run, per raceWithRequiredOverlap's own doc, not a
      // failing assertion about the guard — so this follows that doc's
      // documented answer (`raceTrialWithOverlapRetry`, MDF-1828) rather
      // than a one-shot `raceWithRequiredOverlap`: retry the whole trial,
      // fresh fixture included, until the database proves genuine overlap.
      const probe = await raceTrialWithOverlapRetry(async () => {
        const seeker = await makeSeekerWithResume();
        const profile = await ctx.prisma.jobSeekerProfile.findUniqueOrThrow({ where: { userId: seeker.userId } });
        profileId = profile.id;
        await ctx.prisma.jobSeekerResume.createMany({
          data: Array.from({ length: 3 }, (_, i) => ({
            profileId: profile.id, label: `Filler ${i}`, storageKey: `filler/${profile.id}/${i}`, mimeType: 'application/pdf', fileSizeBytes: 100,
          })),
        });
        // resumeCount is now the cap's own source of truth (confirmResume
        // reads IT, not a live jobSeekerResume count) — this fixture writes
        // résumé rows directly via Prisma, bypassing the service entirely,
        // so it must also keep the shadow counter honest or the race below
        // would be racing against a stale cap.
        await ctx.prisma.jobSeekerProfile.update({ where: { id: profile.id }, data: { resumeCount: { increment: 3 } } });
        // 4 résumés now exist (1 from makeSeekerWithResume + 3 filler); MAX_RESUMES_PER_SEEKER is 5.
        const prefix = STORAGE_PREFIX.jobSeekerResume(seeker.userId);
        const keys = Array.from({ length: 20 }, (_, i) => storage.buildKey(prefix, `race-${i}.pdf`));
        return raceOverSeparateConnections(
          ctx.prisma,
          keys.map((key, i) => () => post(seeker.cookies, 'job-seeker/resumes', { storageKey: key, label: `Race ${i}` })),
        );
      });
      const oks = probe.responses.filter((r) => r.status === 201);
      for (const r of probe.responses) if (r.status !== 201) expect(r.status).toBe(400);
      expect(oks).toHaveLength(1);
    } finally {
      headSpy.mockRestore();
    }

    const count = await ctx.prisma.jobSeekerResume.count({ where: { profileId } });
    expect(count).toBe(5);
    // MDF-1827 (round 4): resumeCount is the cap's own source of truth now —
    // after a genuine 20-way burst it must still equal the real row count,
    // not just happen to cap the row count at 5. This is the invariant the
    // whole CAS rewrite depends on; a counter that drifted from reality here
    // would still "pass" the row-count assertion above by coincidence.
    const refreshedProfile = await ctx.prisma.jobSeekerProfile.findUniqueOrThrow({ where: { id: profileId } });
    expect(refreshedProfile.resumeCount).toBe(5);
  });

  /**
   * MDF-1827 (round 4): confirmResume()'s claim (an atomic UPDATE ... RETURNING
   * against resumeCount) and its create are two separate statements, not one
   * transaction — a deliberate trade, made explicit in the service's own
   * comment, to remove the FOR UPDATE convoy. That trade needs its own proof:
   * a create that fails AFTER a successful claim must not leave resumeCount
   * permanently inflated. Forced here with a REAL failure (a duplicate
   * storageKey, which jobSeekerResume's own unique constraint refuses) rather
   * than a mock, so this proves the actual compensating code path, not a
   * stand-in for it.
   */
  it('a résumé create that fails after a successful claim gives its slot back (MDF-1827 round 4)', async () => {
    const seeker = await makeSeekerWithResume();
    const profile = await ctx.prisma.jobSeekerProfile.findUniqueOrThrow({ where: { userId: seeker.userId } });
    const before = profile.resumeCount;

    const storage = ctx.app.get(StorageService);
    const prefix = STORAGE_PREFIX.jobSeekerResume(seeker.userId);
    const dupeKey = storage.buildKey(prefix, 'dupe.pdf');
    const headSpy = vi.spyOn(storage, 'headObject').mockResolvedValue({ contentType: 'application/pdf', sizeBytes: PDF.length });
    try {
      // First confirm with this key succeeds and claims a slot for real.
      const first = await post(seeker.cookies, 'job-seeker/resumes', { storageKey: dupeKey, label: 'First' });
      expect(first.status).toBe(201);

      // Second confirm reuses the SAME storageKey — the claim succeeds (the
      // counter has no idea the key is a duplicate), but the create then hits
      // jobSeekerResume's own `storageKey @unique` and fails for real.
      const second = await post(seeker.cookies, 'job-seeker/resumes', { storageKey: dupeKey, label: 'Duplicate' });
      expect(second.status).toBe(500);
    } finally {
      headSpy.mockRestore();
    }

    const afterRowCount = await ctx.prisma.jobSeekerResume.count({ where: { profileId: profile.id } });
    const afterProfile = await ctx.prisma.jobSeekerProfile.findUniqueOrThrow({ where: { id: profile.id } });
    // Exactly one résumé was actually created (the first call) on top of
    // whatever existed before (makeSeekerWithResume's own one résumé) — the
    // second call's claim was given back, not left inflated.
    expect(afterRowCount).toBe(before + 1);
    expect(afterProfile.resumeCount).toBe(before + 1);
  });
});
