import { request, type APIRequestContext } from '@playwright/test';
import { EMPLOYER_WITH_PROFILE_EMAIL, FIXTURE_PASSWORD, ROLE_FIXTURES, SUPER_ADMIN_EMAIL, SUPER_ADMIN_PASSWORD } from './auth';

/**
 * Node-side setup that builds the one job + one application the Belize Connect
 * DETAIL-page contrast specs need, because no seeded job or application exists
 * in CI (seed.ts creates the employer, never a listing). Everything goes
 * through the real API as the real roles, exactly the pipeline a user would
 * travel: employer creates and submits a job -> admin approves it -> a
 * job-seeker applies. No direct database write. Same non-browser request
 * convention as ws1-checkout-fixtures.ts: no Origin header, so the CSRF guard
 * treats the caller as non-browser, and each APIRequestContext keeps its own
 * cookie jar (one context = one logged-in session).
 *
 * RESIDUE, stated plainly (same class as employer-job-draft-defaults.spec.ts):
 * every worker that runs a detail spec creates ONE new synthetic PUBLISHED job
 * and ONE application under the seeded fixture accounts, with an obviously fake
 * title. The CI database is disposable; on a developer database it is clutter.
 * Memoised per worker process, so nine widths share one job.
 *
 * Returns null when any step cannot happen (no live API, a missing fixture
 * password, a refused login): the caller SKIPS, which assertAllWidthsExamined
 * then reports as widths that never ran -- never as a pass.
 */

const API_BASE = process.env.NEXT_PUBLIC_API_URL ?? process.env.UAT_SEED_API_URL ?? 'http://localhost:4000';

export interface BelizeConnectFixture {
  jobId: string;
  slug: string;
  applicationId: string;
  /** A second job left as DRAFT: the editable form (and the screening-question manager) only renders for a draft. */
  draftJobId: string;
}

async function login(email: string, password: string | undefined): Promise<APIRequestContext | null> {
  if (!password) return null;
  const ctx = await request.newContext();
  const res = await ctx.post(`${API_BASE}/api/auth/login`, { data: { email, password } });
  if (!res.ok()) {
    await ctx.dispose();
    return null;
  }
  return ctx;
}

async function json<T>(res: Awaited<ReturnType<APIRequestContext['fetch']>>, what: string): Promise<T> {
  if (!res.ok()) throw new Error(`${what} failed: HTTP ${res.status()} ${(await res.text()).slice(0, 300)}`);
  return (await res.json()) as T;
}

/** Synthetic job payload (BZD minor units; obviously fake text -- never a real vacancy or salary). */
function jobBody(title: string) {
  return {
    title,
    employmentType: 'FULL_TIME',
    workArrangement: 'ONSITE',
    district: 'CAYO',
    city: 'Fixtureville',
    description: 'Synthetic listing created by the contrast specs. Not a real vacancy.',
    responsibilities: 'Synthetic responsibilities text for layout measurement.',
    requirements: 'Synthetic requirements text for layout measurement.',
    preferredQualifications: 'Synthetic preferred qualifications.',
    experienceLevel: 'MID',
    educationLevel: 'SECONDARY',
    salaryMinMinor: 100000,
    salaryMaxMinor: 200000,
    salaryPeriod: 'MONTH',
    salaryVisibility: 'RANGE',
    openings: 1,
    skills: [{ name: 'Synthetic skill', required: true }, { name: 'Another synthetic skill' }],
    benefits: ['Synthetic benefit'],
  };
}

let memo: Promise<BelizeConnectFixture | null> | null = null;

export function belizeConnectFixture(): Promise<BelizeConnectFixture | null> {
  if (!memo) memo = build().catch((e) => {
    console.log(`[contrast-fixture] could not build the Belize Connect fixture: ${(e as Error).message}`);
    return null;
  });
  return memo;
}

async function build(): Promise<BelizeConnectFixture | null> {
  const employer = await login(EMPLOYER_WITH_PROFILE_EMAIL, FIXTURE_PASSWORD);
  const admin = await login(SUPER_ADMIN_EMAIL, SUPER_ADMIN_PASSWORD);
  const seeker = await login(ROLE_FIXTURES.JOB_SEEKER.email, ROLE_FIXTURES.JOB_SEEKER.password);
  try {
    if (!employer || !admin || !seeker) return null;

    const stamp = Date.now();
    const created = await json<{ id: string; slug: string }>(
      await employer.post(`${API_BASE}/api/employer/jobs`, { data: jobBody(`Contrast fixture job ${stamp}`) }),
      'create job',
    );
    await json(await employer.post(`${API_BASE}/api/employer/jobs/${created.id}/submit`), 'submit job');
    await json(await admin.post(`${API_BASE}/api/admin/jobs/${created.id}/moderate`, { data: { action: 'APPROVE' } }), 'approve job');
    const app = await json<{ id: string }>(
      await seeker.post(`${API_BASE}/api/job-seeker/applications`, { data: { jobId: created.id, coverLetter: 'Synthetic cover letter for the contrast specs.' } }),
      'apply',
    );
    const draft = await json<{ id: string }>(await employer.post(`${API_BASE}/api/employer/jobs`, { data: jobBody(`Contrast fixture DRAFT job ${stamp}`) }), 'create draft job');
    // Saved-jobs list needs a row too.
    await json(await seeker.post(`${API_BASE}/api/job-seeker/saved/${created.id}`), 'save job');
    return { jobId: created.id, slug: created.slug, applicationId: app.id, draftJobId: draft.id };
  } finally {
    await Promise.all([employer?.dispose(), admin?.dispose(), seeker?.dispose()]);
  }
}
