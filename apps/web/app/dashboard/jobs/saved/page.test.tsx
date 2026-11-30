// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../../lib/jobs', async () => {
  const actual = await vi.importActual<typeof import('../../../../lib/jobs')>('../../../../lib/jobs');
  return {
    ...actual,
    jobsApi: {
      savedJobs: () => Promise.resolve({ items: [] }),
      recentlyViewed: () =>
        Promise.resolve({ items: [{ id: 'v1', title: 'Viewed job', viewedAt: '2026-11-29T10:00:00Z', applicationDeadline: null }] }),
    },
  };
});
vi.mock('../../../../components/jobs/JobCard', () => ({
  JobCard: ({ job }: { job: { title: string } }) => <div data-testid="card">{job.title}</div>,
}));
vi.mock('../../../../components/jobs/SavedSearches', () => ({ SavedSearches: () => null }));

import SavedJobsPage from './page';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLDivElement | null = null;
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
});

describe('Saved jobs page', () => {
  it('shows the recently viewed list as its own section, even with nothing saved', async () => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    await act(async () => {
      root!.render(<SavedJobsPage />);
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(host.textContent).toContain('No saved jobs yet');
    const section = host.querySelector('section[aria-labelledby="recently-viewed-heading"]');
    expect(section?.textContent).toContain('Viewed job');
  });
});
