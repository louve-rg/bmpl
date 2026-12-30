import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * MDF-1843: the API pages the audit log 25 rows at a time, and this screen
 * never asked for a second page — so an audited exception stopped being
 * reachable as soon as 25 newer actions existed.
 */
const serverGet = vi.fn();
vi.mock('../../../lib/server-api', () => ({ serverGet: (path: string) => serverGet(path) }));

const { default: AuditPage } = await import('./page');

const row = (i: number) => ({
  id: `row_${i}`,
  action: 'SHIPMENT_LEG_EXCEPTION',
  reason: `reason ${i}`,
  targetRole: null,
  ipAddress: null,
  createdAt: '2026-12-01T12:00:00.000Z',
  actor: null,
  targetUser: null,
});

const answer = (page: number, total: number, count: number) =>
  serverGet.mockResolvedValue({
    ok: true,
    data: { total, page, pageSize: 25, items: Array.from({ length: count }, (_, i) => row(i)) },
  });

const render = async (searchParams: { targetUserId?: string; page?: string } = {}) =>
  renderToStaticMarkup(await AuditPage({ searchParams }));

describe('admin audit log paging', () => {
  beforeEach(() => serverGet.mockReset());

  it('offers the older entries when there are more than one page', async () => {
    answer(1, 60, 25);
    const html = await render();
    expect(serverGet).toHaveBeenCalledWith('/admin/audit?page=1');
    expect(html).toContain('Showing 1–25 of 60');
    expect(html).toContain('href="/dashboard/audit?page=2"');
    expect(html).not.toContain('Newer');
  });

  it('asks the API for the requested page and links both ways', async () => {
    answer(2, 60, 25);
    const html = await render({ page: '2' });
    expect(serverGet).toHaveBeenCalledWith('/admin/audit?page=2');
    expect(html).toContain('Showing 26–50 of 60');
    expect(html).toContain('href="/dashboard/audit?page=1"');
    expect(html).toContain('href="/dashboard/audit?page=3"');
  });

  it('keeps the person filter while paging', async () => {
    answer(1, 30, 25);
    const html = await render({ targetUserId: 'user_1' });
    expect(serverGet).toHaveBeenCalledWith('/admin/audit?page=1&targetUserId=user_1');
    expect(html).toContain('href="/dashboard/audit?page=2&amp;targetUserId=user_1"');
  });

  it('stops at the last page', async () => {
    answer(3, 60, 10);
    const html = await render({ page: '3' });
    expect(html).toContain('Showing 51–60 of 60');
    expect(html).not.toContain('Older');
  });

  it.each(['0', '-4', 'abc', '1.5'])('treats page=%s as the first page', async (page) => {
    answer(1, 60, 25);
    await render({ page });
    expect(serverGet).toHaveBeenCalledWith('/admin/audit?page=1');
  });

  it('does not call a page past the end an empty log', async () => {
    answer(9, 60, 0);
    const html = await render({ page: '9' });
    expect(html).not.toContain('No audit entries yet');
    expect(html).toContain('href="/dashboard/audit?page=3"');
  });
});
