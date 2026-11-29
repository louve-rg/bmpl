// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/**
 * JobApplyPanel decides what a visitor can do about a listing. Pins: a seeker
 * who already applied sees their live status and a track link instead of a
 * second Apply button (a WITHDRAWN application does not count); a closed or
 * expired listing offers no Apply action and says why; a guest is sent to
 * sign in. The server refuses closed/duplicate applications regardless; this
 * guards the screen from implying otherwise.
 */

vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

const apiGet = vi.fn();
vi.mock('../../lib/api', () => ({ api: { get: (...a: unknown[]) => apiGet(...a), post: vi.fn() } }));
const applications = vi.fn();
vi.mock('../../lib/jobs', async (orig) => {
  const real = await orig<typeof import('../../lib/jobs')>();
  return { ...real, jobsApi: { ...real.jobsApi, applications: (...a: unknown[]) => applications(...a) } };
});

import { JobApplyPanel } from './JobApplyPanel';
import type { JobDetail } from '../../lib/jobs';

let root: Root | null = null;
let container: HTMLDivElement | null = null;

const FUTURE = new Date(Date.now() + 5 * 86400000).toISOString();

function job(over: Partial<JobDetail> = {}): JobDetail {
  return {
    id: 'j1',
    slug: 'fixture-cook',
    title: 'Fixture Cook',
    applicationMethod: 'INTERNAL',
    externalUrl: null,
    applicationEmail: null,
    applicationDeadline: FUTURE,
    questions: [],
    ...over,
  } as unknown as JobDetail;
}

async function render(j: JobDetail) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(<JobApplyPanel job={j} />);
  });
  await act(async () => {
    await Promise.resolve();
  });
}

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  vi.clearAllMocks();
});

const text = () => container?.textContent ?? '';
const buttons = () => Array.from(container?.querySelectorAll('button') ?? []).map((b) => b.textContent);

describe('JobApplyPanel', () => {
  it('shows the live status and a track link when the seeker already applied', async () => {
    apiGet.mockResolvedValue({ id: 'u1' });
    applications.mockResolvedValue([{ id: 'a1', jobSlug: 'fixture-cook', status: 'SHORTLISTED' }]);
    await render(job());
    expect(text()).toContain('You applied: Shortlisted');
    expect(container!.querySelector('a[href="/dashboard/jobs/applications/a1"]')).not.toBeNull();
    expect(buttons()).not.toContain('Apply now');
  });

  it('ignores a withdrawn application and offers Apply again', async () => {
    apiGet.mockResolvedValue({ id: 'u1' });
    applications.mockResolvedValue([{ id: 'a1', jobSlug: 'fixture-cook', status: 'WITHDRAWN' }]);
    await render(job());
    expect(buttons()).toContain('Apply now');
    expect(text()).not.toContain('You applied');
  });

  it('offers Apply for a signed-in seeker with no application', async () => {
    apiGet.mockResolvedValue({ id: 'u1' });
    applications.mockResolvedValue([]);
    await render(job());
    expect(buttons()).toContain('Apply now');
  });

  it('shows no Apply action and the reason for a closed listing', async () => {
    apiGet.mockResolvedValue({ id: 'u1' });
    applications.mockResolvedValue([]);
    await render(job({ availability: 'CLOSED' }));
    expect(text()).toContain('No longer accepting applications');
    expect(text()).toContain('The employer has closed this listing.');
    expect(buttons()).not.toContain('Apply now');
  });

  it('sends a guest to sign in', async () => {
    apiGet.mockRejectedValue(new Error('401'));
    await render(job());
    expect(container!.querySelector('a[href^="/login?next="]')).not.toBeNull();
    expect(applications).not.toHaveBeenCalled();
  });
});
