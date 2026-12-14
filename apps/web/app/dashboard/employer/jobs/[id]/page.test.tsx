// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock('next/navigation', () => ({
  useParams: () => ({ id: 'job1' }),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
}));
vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

import EditJobPage from './page';

let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  container = null;
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

/**
 * MDF-1697: an approved employer with no company profile hits
 * GET /employer/jobs/:id and the API 404s with
 * NotFoundException('Create your company profile first.')
 * (apps/api/src/jobs/employer.service.ts:34, via ownedJob's requireProfile).
 * This page used to collapse EVERY 404 into the hardcoded string
 * 'Job not found.', discarding that real message, and returned only a bare
 * alert with no way back into the app. Now it shows whatever the API
 * actually said and keeps a route into the workspace, including straight to
 * the page that lets the employer create a profile.
 */
describe('employer edit-job page — a 404 shows the API\'s real message with a way out', () => {
  it('renders the API message verbatim (not the old generic "Job not found.") and links to Company', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith('/api/employer/jobs/job1')) {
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
      root!.render(<EditJobPage />);
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });

    const text = container!.textContent ?? '';
    expect(text).toContain('Create your company profile first.');
    expect(text).not.toContain('Job not found.');

    const companyLink = Array.from(container!.querySelectorAll('a')).find((a) => a.textContent === 'Company');
    expect(companyLink).toBeTruthy();
    expect(companyLink!.getAttribute('href')).toBe('/dashboard/employer');
  });

  it('a real "job not found" 404 still reaches the screen, worded by the API, not a client-invented string', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith('/api/employer/jobs/job1')) {
          return new Response(JSON.stringify({ statusCode: 404, message: 'Job not found.', error: 'Not Found' }), {
            status: 404,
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
      root!.render(<EditJobPage />);
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });

    const text = container!.textContent ?? '';
    expect(text).toContain('Job not found.');
  });
});
