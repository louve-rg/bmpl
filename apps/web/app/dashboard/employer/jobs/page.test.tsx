// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

const jobs = vi.fn();
vi.mock('../../../../lib/jobs', async () => {
  const actual = await vi.importActual<typeof import('../../../../lib/jobs')>('../../../../lib/jobs');
  return {
    ...actual,
    jobsApi: { ...actual.jobsApi, employer: { ...actual.jobsApi.employer, jobs: (...args: unknown[]) => jobs(...args) } },
  };
});

const { default: EmployerJobsPage } = await import('./page');

/**
 * MDF-1803 finding 6: EmployerJobRow.applications was typed required while
 * JobsService.employerList() (jobs.service.ts:213) returns the key as
 * `applicationCount` -- the page rendered `{j.applications}`, which was
 * always undefined.
 */
function jobRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 'job1',
    title: 'Accountant',
    slug: 'accountant',
    status: 'PUBLISHED',
    employmentType: 'FULL_TIME',
    workArrangement: null,
    district: null,
    city: null,
    applicationDeadline: null,
    publishedAt: new Date().toISOString(),
    applicationCount: 7,
    ...overrides,
  };
}

let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(() => {
  if (root) act(() => root!.unmount());
  if (container) container.remove();
  document.body.innerHTML = '';
  root = null;
  container = null;
  jobs.mockReset();
});

async function mount() {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(<EmployerJobsPage />);
  });
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
  return container;
}

describe('EmployerJobsPage — application count column (MDF-1803 finding 6)', () => {
  it('shows the real applicationCount, not "undefined"', async () => {
    jobs.mockResolvedValue([jobRow()]);

    const el = await mount();

    expect(el.textContent).toContain('7');
    expect(el.textContent).not.toContain('undefined');
  });
});
