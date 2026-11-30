// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

const recentlyViewed = vi.fn();
vi.mock('../../lib/jobs', async () => {
  const actual = await vi.importActual<typeof import('../../lib/jobs')>('../../lib/jobs');
  return { ...actual, jobsApi: { recentlyViewed: (...a: unknown[]) => recentlyViewed(...a) } };
});
vi.mock('./JobCard', () => ({
  JobCard: ({ job }: { job: { title: string } }) => <div data-testid="card">{job.title}</div>,
}));

import { RecentlyViewed } from './RecentlyViewed';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLDivElement | null = null;
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
  recentlyViewed.mockReset();
});

async function mount(): Promise<HTMLDivElement> {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(<RecentlyViewed />);
  });
  return host;
}

describe('Jobs RecentlyViewed', () => {
  it('shows the API list, in the API order', async () => {
    recentlyViewed.mockResolvedValue({
      items: [
        { id: 'a', title: 'Newest view', viewedAt: '2026-11-29T10:00:00Z', applicationDeadline: null },
        { id: 'b', title: 'Older view', viewedAt: '2026-11-28T10:00:00Z', applicationDeadline: null },
      ],
    });
    const h = await mount();
    expect(Array.from(h.querySelectorAll('[data-testid=card]')).map((c) => c.textContent)).toEqual(['Newest view', 'Older view']);
  });
  it('a job past its deadline is badged Closed; an open one is not', async () => {
    recentlyViewed.mockResolvedValue({
      items: [
        { id: 'a', title: 'Past deadline', viewedAt: '2026-11-29T10:00:00Z', applicationDeadline: '2020-01-01T00:00:00Z' },
        { id: 'b', title: 'No deadline', viewedAt: '2026-11-28T10:00:00Z', applicationDeadline: null },
      ],
    });
    const h = await mount();
    const [first, second] = Array.from(h.querySelectorAll('[data-testid=viewed-row]'));
    expect(first?.textContent).toContain('Closed');
    expect(second?.textContent).not.toContain('Closed');
  });
  it('a seeker who has viewed nothing gets a real empty state, not a spinner', async () => {
    recentlyViewed.mockResolvedValue({ items: [] });
    const h = await mount();
    expect(h.textContent).toContain('Nothing viewed yet');
    expect(h.textContent).not.toContain('Loading');
  });
  it('a failed load shows the error, not an empty state', async () => {
    recentlyViewed.mockRejectedValue({ message: 'boom' });
    const h = await mount();
    expect(h.textContent).toContain('boom');
    expect(h.textContent).not.toContain('Nothing viewed yet');
  });
});
