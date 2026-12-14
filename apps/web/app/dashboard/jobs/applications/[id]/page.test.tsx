// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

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

import ApplicationDetailPage from './page';

let root: Root | null = null;
let container: HTMLDivElement | null = null;

// Settable before mount() to exercise the withdraw POST's success/failure
// path; defaults to success so every test that doesn't care is unaffected.
let withdrawResponse = { status: 200, body: {} as unknown };
const withdrawCalls: string[] = [];

function apiApplication(status: string) {
  return {
    id: 'app1',
    jobSlug: 'fixture-cook',
    jobTitle: 'Fixture Cook',
    company: 'Fixture Co Alpha',
    status,
    submittedAt: '2026-11-28T12:00:00.000Z',
    coverLetter: null,
    resume: null,
    answers: [],
    timeline: [{ from: null, to: status, note: null, at: '2026-11-28T12:00:00.000Z' }],
    interviews: [],
  };
}

async function mount(status: string) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/api/job-seeker/applications/app1')) {
        return new Response(JSON.stringify(apiApplication(status)), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.endsWith('/api/job-seeker/applications/app1/withdraw') && init?.method === 'POST') {
        withdrawCalls.push(url);
        return new Response(JSON.stringify(withdrawResponse.body), {
          status: withdrawResponse.status,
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
    root!.render(<ApplicationDetailPage />);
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
  withdrawResponse = { status: 200, body: {} };
  withdrawCalls.length = 0;
});

function dialog() {
  return document.body.querySelector('[role="alertdialog"]') as HTMLElement | null;
}
function dialogBtn(label: string) {
  return Array.from(dialog()!.querySelectorAll('button')).find((b) => b.textContent === label)!;
}

/**
 * MDF sprint — entry point #13, ruled in scope by god ("a seeker withdrawing
 * their own application is a user cancelling a commitment they made").
 * "Withdraw application" POSTed straight to the withdraw endpoint on click,
 * with no confirmation at all. Now opens the shared ConfirmDialog first.
 */
describe('job application detail page — withdraw pop-up', () => {
  it('clicking "Withdraw application" opens the pop-up without calling the API', async () => {
    await mount('SUBMITTED');

    const trigger = Array.from(container!.querySelectorAll('button')).find((b) => b.textContent === 'Withdraw application')!;
    await act(async () => trigger.click());

    expect(dialog()).not.toBeNull();
    expect(withdrawCalls.length).toBe(0);
  });

  it('dismissing with "Keep it" never calls the API', async () => {
    await mount('SUBMITTED');
    const trigger = Array.from(container!.querySelectorAll('button')).find((b) => b.textContent === 'Withdraw application')!;
    await act(async () => trigger.click());

    await act(async () => dialogBtn('Keep it').click());

    expect(withdrawCalls.length).toBe(0);
    expect(dialog()).toBeNull();
  });

  it('dismissing with Escape never calls the API', async () => {
    await mount('SUBMITTED');
    const trigger = Array.from(container!.querySelectorAll('button')).find((b) => b.textContent === 'Withdraw application')!;
    await act(async () => trigger.click());

    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });

    expect(withdrawCalls.length).toBe(0);
    expect(dialog()).toBeNull();
  });

  it('confirming withdraws the application and closes the pop-up', async () => {
    await mount('SUBMITTED');
    const trigger = Array.from(container!.querySelectorAll('button')).find((b) => b.textContent === 'Withdraw application')!;
    await act(async () => trigger.click());

    await act(async () => {
      dialogBtn('Withdraw it').click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(withdrawCalls).toEqual(['/api/job-seeker/applications/app1/withdraw']);
    expect(dialog()).toBeNull();
  });

  it('a server refusal is shown inside the pop-up, which stays open', async () => {
    withdrawResponse = { status: 409, body: { message: 'This application has already been withdrawn.' } };
    await mount('SUBMITTED');
    const trigger = Array.from(container!.querySelectorAll('button')).find((b) => b.textContent === 'Withdraw application')!;
    await act(async () => trigger.click());

    await act(async () => {
      dialogBtn('Withdraw it').click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(dialog()).not.toBeNull();
    expect(dialog()!.textContent).toContain('This application has already been withdrawn.');
  });

  it('a WITHDRAWN application offers no withdraw control at all, so there is nothing to confirm', async () => {
    await mount('WITHDRAWN');
    expect(container!.textContent).not.toContain('Withdraw application');
  });
});

/**
 * MDF-1701: this page collapsed EVERY 404 into the hardcoded string
 * 'Application not found.', discarding whatever the API actually said. Now
 * it shows the API's own message, like every other failure already did.
 */
describe('job application detail page — a 404 shows the API\'s real message', () => {
  async function mount404(message: string) {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith('/api/job-seeker/applications/app1')) {
          return new Response(JSON.stringify({ statusCode: 404, message, error: 'Not Found' }), {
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
      root!.render(<ApplicationDetailPage />);
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }

  it('renders the API message verbatim, not the old hardcoded string', async () => {
    await mount404('This application was withdrawn and is no longer visible.');

    const text = container!.textContent ?? '';
    expect(text).toContain('This application was withdrawn and is no longer visible.');
    expect(text).not.toContain('Application not found.');

    const backLink = Array.from(container!.querySelectorAll('a')).find((a) => a.textContent === '← My applications');
    expect(backLink).toBeTruthy();
    expect(backLink!.getAttribute('href')).toBe('/dashboard/jobs/applications');
  });

  it('a genuinely-missing application still renders sensibly, worded by the API', async () => {
    await mount404('Application not found.');

    const text = container!.textContent ?? '';
    expect(text).toContain('Application not found.');
    const backLink = Array.from(container!.querySelectorAll('a')).find((a) => a.textContent === '← My applications');
    expect(backLink).toBeTruthy();
  });
});
