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

let root: Root | null = null;
let container: HTMLDivElement | null = null;

/** Shape produced by apps/api/src/jobs/applications.service.ts serialize(privileged = true). */
function apiApplication(employerNotes: string | null) {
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
  };
}

async function mount(employerNotes: string | null) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/api/employer/applications/app1')) {
        return new Response(JSON.stringify(apiApplication(employerNotes)), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('/api/employer/applications/app1/conversation')) {
        return new Response(JSON.stringify({ id: 'conv42' }), { status: 201, headers: { 'Content-Type': 'application/json' } });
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
