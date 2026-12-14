// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/**
 * The employer applicant page rendered a completely BLANK body for every new
 * application: the API returns `employerNotes: null` (nullable text column,
 * one appended blob once a note exists) while the page assumed an array of
 * { note, at } and called `.length`/`.map` on it. This renders the page
 * against the API's REAL response shape (applications.service serialize),
 * including the state every new application is in: null notes.
 */

const routerPush = vi.fn();
vi.mock('next/navigation', () => ({
  useParams: () => ({ id: 'app1' }),
  useRouter: () => ({ push: routerPush, replace: vi.fn(), refresh: vi.fn() }),
}));
vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

import EmployerApplicantPage from './page';
import type { EmployerApplicantProfile } from '../../../../../lib/jobs';

let root: Root | null = null;
let container: HTMLDivElement | null = null;

/** Shape produced by apps/api/src/jobs/applications.service.ts serialize(privileged = true). */
function apiApplication(employerNotes: string | null, extra: Record<string, unknown> = {}) {
  return {
    id: 'app1',
    jobId: 'job1',
    jobSlug: 'fixture-cook',
    jobTitle: 'Fixture Cook',
    company: 'Fixture Co Alpha',
    status: 'SUBMITTED',
    coverLetter: 'Synthetic cover letter.',
    submittedAt: '2026-11-28T12:00:00.000Z',
    withdrawnAt: null,
    resume: null,
    employerNotes,
    applicant: { name: 'Fixture Seeker', email: 'fixture-seeker@example.test' },
    answers: [],
    timeline: [{ from: null, to: 'SUBMITTED', note: null, at: '2026-11-28T12:00:00.000Z' }],
    interviews: [],
    ...extra,
  };
}

// Settable before mount() to exercise the interview PATCH's success/failure
// path; defaults to success so every existing test is unaffected.
let interviewPatchResponse = { status: 200, body: {} as unknown };
const interviewPatchCalls: unknown[] = [];

async function mount(employerNotes: string | null, extra: Record<string, unknown> = {}) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/api/employer/applications/app1')) {
        return new Response(JSON.stringify(apiApplication(employerNotes, extra)), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('/api/employer/applications/app1/conversation')) {
        return new Response(JSON.stringify({ id: 'conv42' }), { status: 201, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.includes('/api/employer/interviews/') && init?.method === 'PATCH') {
        interviewPatchCalls.push(JSON.parse(String(init.body)));
        return new Response(JSON.stringify(interviewPatchResponse.body), {
          status: interviewPatchResponse.status,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ message: 'not mocked: ' + url }), { status: 404 });
    }),
  );
  document.body.innerHTML = '<div id="root"></div>';
  container = document.getElementById('root') as HTMLDivElement;
  root = createRoot(container);
  await act(async () => {
    root!.render(<EmployerApplicantPage />);
  });
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
}

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  container = null;
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
  routerPush.mockClear();
  interviewPatchResponse = { status: 200, body: {} };
  interviewPatchCalls.length = 0;
});

describe('employer applicant detail page', () => {
  it('renders (not blank) for a new application whose employerNotes is null', async () => {
    await mount(null);
    const text = container!.textContent ?? '';
    expect(text).toContain('Fixture Seeker');
    expect(text).toContain('Private notes');
    expect(text).toContain('No notes yet.');
  });

  it('renders the notes text when notes exist (a single appended blob, not an array)', async () => {
    await mount('First note.\n\nSecond note.');
    const text = container!.textContent ?? '';
    expect(text).toContain('First note.');
    expect(text).toContain('Second note.');
    expect(text).not.toContain('No notes yet.');
  });

  it('Message applicant opens the conversation and lands ON that thread', async () => {
    await mount(null);
    const btn = Array.from(container!.querySelectorAll('button')).find((b) => b.textContent === 'Message applicant')!;
    await act(async () => {
      btn.click();
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(routerPush).toHaveBeenCalledWith('/dashboard/messages?c=conv42');
  });
});

function scheduledInterview(overrides: Record<string, unknown> = {}) {
  return {
    id: 'int1',
    scheduledAt: '2026-12-15T15:00:00.000Z',
    timezone: null,
    mode: 'VIDEO',
    location: null,
    notes: null,
    status: 'SCHEDULED',
    ...overrides,
  };
}

function dialog() {
  return document.body.querySelector('[role="alertdialog"]') as HTMLElement | null;
}
function dialogBtn(label: string) {
  return Array.from(dialog()!.querySelectorAll('button')).find((b) => b.textContent === label)!;
}

/**
 * MDF sprint — the other gap Edward's language covers directly ("interviews
 * and appointments"). "Cancel interview" used to PATCH the interview
 * straight to CANCELLED on click, with no confirmation of any kind. Now it
 * opens the shared ConfirmDialog first.
 */
describe('employer applicant detail page — interview cancel pop-up', () => {
  it('clicking "Cancel interview" opens the pop-up without calling the API', async () => {
    await mount(null, { interviews: [scheduledInterview()] });

    const trigger = Array.from(container!.querySelectorAll('button')).find((b) => b.textContent === 'Cancel interview')!;
    await act(async () => trigger.click());

    expect(dialog()).not.toBeNull();
    expect(interviewPatchCalls.length).toBe(0);
  });

  it('dismissing with "Keep interview" never calls the API', async () => {
    await mount(null, { interviews: [scheduledInterview()] });
    const trigger = Array.from(container!.querySelectorAll('button')).find((b) => b.textContent === 'Cancel interview')!;
    await act(async () => trigger.click());

    await act(async () => dialogBtn('Keep interview').click());

    expect(interviewPatchCalls.length).toBe(0);
    expect(dialog()).toBeNull();
  });

  it('dismissing with Escape never calls the API', async () => {
    await mount(null, { interviews: [scheduledInterview()] });
    const trigger = Array.from(container!.querySelectorAll('button')).find((b) => b.textContent === 'Cancel interview')!;
    await act(async () => trigger.click());

    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });

    expect(interviewPatchCalls.length).toBe(0);
    expect(dialog()).toBeNull();
  });

  it('confirming PATCHes the interview to CANCELLED and closes the pop-up', async () => {
    await mount(null, { interviews: [scheduledInterview()] });
    const trigger = Array.from(container!.querySelectorAll('button')).find((b) => b.textContent === 'Cancel interview')!;
    await act(async () => trigger.click());

    await act(async () => {
      dialogBtn('Cancel interview').click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(interviewPatchCalls).toEqual([{ status: 'CANCELLED' }]);
    expect(dialog()).toBeNull();
  });

  it('a server refusal is shown inside the pop-up, which stays open', async () => {
    interviewPatchResponse = { status: 409, body: { message: 'This interview has already been completed.' } };
    await mount(null, { interviews: [scheduledInterview()] });
    const trigger = Array.from(container!.querySelectorAll('button')).find((b) => b.textContent === 'Cancel interview')!;
    await act(async () => trigger.click());

    await act(async () => {
      dialogBtn('Cancel interview').click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(dialog()).not.toBeNull();
    expect(dialog()!.textContent).toContain('This interview has already been completed.');
  });

  it('a CANCELLED interview offers no controls at all, so there is nothing to confirm', async () => {
    await mount(null, { interviews: [scheduledInterview({ status: 'CANCELLED' })] });
    expect(container!.textContent).not.toContain('Cancel interview');
  });
});

/**
 * Shape produced by JobSeekerService.getForEmployer() (the ALLOWLIST payload applications.service
 * employerGet puts under `applicantProfile`). Distinctive strings so assertions
 * pin real values, not headings.
 */
function apiProfile(over: Record<string, unknown> = {}) {
  return {
    preferredName: 'Fixture Preferred Zed',
    headline: 'Fixture headline: night-shift line cook',
    summary: 'Fixture summary: ten years on the grill.',
    district: 'BELIZE',
    contactEmail: 'fixture-contact@example.test',
    contactPhone: '+501-600-0000',
    employmentStatus: 'OPEN_TO_WORK',
    preferredTypes: ['FULL_TIME'],
    preferredDistricts: ['CAYO'],
    remotePreference: 'ONSITE',
    availabilityDate: '2026-12-20T00:00:00.000Z',
    salaryExpectMinor: 123456,
    salaryPeriod: 'MONTH',
    salaryCurrency: 'BZD',
    skills: [{ id: 's1', name: 'Fixture-skill-fryer' }],
    education: [{ id: 'e1', institution: 'Fixture Institute Omega', level: null, fieldOfStudy: 'Fixture field', startYear: 2010, endYear: 2012, current: false }],
    experience: [{ id: 'x1', title: 'Fixture Sous Chef', company: 'Fixture Kitchen Ltd', district: null, startDate: '2020-01-01T00:00:00.000Z', endDate: null, current: true, description: 'Fixture duties.' }],
    certifications: [{ id: 'c1', name: 'Fixture Food Handler Cert', issuer: 'Fixture Issuer', issuedYear: 2021 }],
    languages: [{ id: 'l1', name: 'Fixture-Kriol', proficiency: 'Native' }],
    workCategories: [{ jobCategory: { id: 'jc1', name: 'Fixture Hospitality Work', slug: 'fixture-hospitality' } }],
    ...over,
  };
}

describe('employer applicant page: applicant profile', () => {
  it('renders the profile fields the API returned', async () => {
    await mount(null, { applicantProfile: apiProfile() });
    const text = container!.textContent ?? '';
    for (const v of [
      'Fixture Preferred Zed',
      'Fixture headline: night-shift line cook',
      'Fixture summary: ten years on the grill.',
      'fixture-contact@example.test',
      '+501-600-0000',
      'Open to work',
      'Fixture-skill-fryer',
      'Fixture Institute Omega',
      'Fixture Sous Chef',
      'Fixture Kitchen Ltd',
      'Fixture Food Handler Cert',
      'Fixture-Kriol (Native)',
      'Fixture Hospitality Work',
    ]) {
      expect(text).toContain(v);
    }
  });

  it('renders the salary when the API sends a figure (the server already applied the seeker consent)', async () => {
    await mount(null, { applicantProfile: apiProfile() });
    const text = container!.textContent ?? '';
    expect(text).toContain('Salary expectation');
    expect(text).toContain('$1234.56 per month');
  });

  it('shows NO salary when the API sends null for it, which is what a non-consenting seeker produces', async () => {
    await mount(null, {
      applicantProfile: apiProfile({ salaryExpectMinor: null, salaryCurrency: null, salaryPeriod: null }),
    });
    const text = container!.textContent ?? '';
    expect(text).toContain('Fixture headline: night-shift line cook');
    expect(text).not.toContain('1234.56');
    expect(text).not.toContain('Salary expectation');
  });

  it('the employer payload type is the allowlist, not the seeker-own shape (type-level)', () => {
    const p = apiProfile() as unknown as EmployerApplicantProfile;
    // Fields the employer endpoint does NOT send must not typecheck as readable.
    // @ts-expect-error legalName is not in the employer allowlist
    void p.legalName;
    // @ts-expect-error resumes is not in the employer allowlist
    void p.resumes;
    // @ts-expect-error salaryExpectPublic is consumed by the server, never sent
    void p.salaryExpectPublic;
    // @ts-expect-error visibility is the seeker's own setting, never sent
    void p.visibility;
    expect(p.preferredName).toBe('Fixture Preferred Zed');
  });

  it('renders NOTHING profile-shaped when the API omits applicantProfile, and the rest of the page is intact', async () => {
    await mount(null);
    const text = container!.textContent ?? '';
    expect(container!.querySelector('[data-testid="applicant-profile"]')).toBeNull();
    // No heading, placeholder or hidden/private/withheld wording of any kind.
    // ("Private notes" is the employer's own existing card, not a profile message.)
    const rest = text.replace('Private notes', '');
    for (const w of [/profile/i, /private/i, /hidden/i, /not (been )?shared/i, /withh[eo]ld/i, /has not provided/i, /keeps/i]) {
      expect(rest).not.toMatch(w);
    }
    // What employers had before is unchanged.
    expect(text).toContain('Fixture Seeker');
    expect(text).toContain('fixture-seeker@example.test');
    expect(text).toContain('Synthetic cover letter.');
    expect(text).toContain('Update status');
    expect(text).toContain('Status history');
    expect(text).toContain('No résumé submitted');
  });
});

/**
 * MDF-1697: an approved employer with no company profile hits
 * GET /employer/applications/:id and the API 404s with
 * NotFoundException('Create your company profile first.')
 * (apps/api/src/jobs/employer.service.ts:34, via ownedApplication's
 * requireProfile). This page used to collapse EVERY 404 into the hardcoded
 * string 'Application not found.', discarding that real message, and
 * returned only a bare alert with no way back into the app. Now it shows
 * whatever the API actually said and keeps a route into the workspace,
 * including straight to the page that lets the employer create a profile.
 */
describe('employer applicant detail page — a 404 shows the API\'s real message with a way out', () => {
  it('renders the API message verbatim (not the old generic "Application not found.") and links to Company', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith('/api/employer/applications/app1')) {
          return new Response(
            JSON.stringify({ statusCode: 404, message: 'Create your company profile first.', error: 'Not Found' }),
            { status: 404, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response(JSON.stringify({ message: 'not mocked: ' + url }), { status: 404 });
      }),
    );
    document.body.innerHTML = '<div id="root"></div>';
    container = document.getElementById('root') as HTMLDivElement;
    root = createRoot(container);
    await act(async () => {
      root!.render(<EmployerApplicantPage />);
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });

    const text = container!.textContent ?? '';
    expect(text).toContain('Create your company profile first.');
    expect(text).not.toContain('Application not found.');

    const companyLink = Array.from(container!.querySelectorAll('a')).find((a) => a.textContent === 'Company');
    expect(companyLink).toBeTruthy();
    expect(companyLink!.getAttribute('href')).toBe('/dashboard/employer');
  });
});
