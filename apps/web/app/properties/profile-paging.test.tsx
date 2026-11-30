import { beforeEach, describe, expect, it, vi } from 'vitest';

// The two profile pages call serverGetSafe directly with a literal path, NOT the realEstateApi
// wrappers. This asserts the call each page actually makes, which is the thing that runs.
const serverGetSafe = vi.fn();
vi.mock('../../lib/server-api', () => ({ serverGetSafe: (...a: unknown[]) => serverGetSafe(...a) }));
vi.mock('next/navigation', () => ({ notFound: () => { throw new Error('notFound'); } }));

import AgentPublicPage from './agents/[slug]/page';
import AgencyPublicPage from './agencies/[slug]/page';

beforeEach(() => {
  serverGetSafe.mockReset();
  serverGetSafe.mockResolvedValue({ ok: false, notFound: false });
});

describe('profile pages request the page the URL asks for', () => {
  it('agent page: ?page=2 reaches the API call', async () => {
    await AgentPublicPage({ params: { slug: 'jo' }, searchParams: { page: '2' } });
    expect(serverGetSafe).toHaveBeenCalledWith('/properties/agents/jo?page=2');
  });
  it('agent page: no page and junk page both ask for page 1', async () => {
    await AgentPublicPage({ params: { slug: 'jo' }, searchParams: {} });
    await AgentPublicPage({ params: { slug: 'jo' }, searchParams: { page: 'abc' } });
    expect(serverGetSafe.mock.calls.map((c) => c[0])).toEqual(['/properties/agents/jo', '/properties/agents/jo']);
  });
  it('agency page: ?page=3 reaches the API call', async () => {
    await AgencyPublicPage({ params: { slug: 'acme' }, searchParams: { page: '3' } });
    expect(serverGetSafe).toHaveBeenCalledWith('/properties/agencies/acme?page=3');
  });
});

import { ProfileListingsPager } from '../../components/realestate/ProfileListingsPager';
import type { ReactNode } from 'react';

function find(node: ReactNode, type: unknown): { props: Record<string, unknown> } | null {
  if (!node || typeof node !== 'object') return null;
  if (Array.isArray(node)) {
    for (const n of node) { const r = find(n, type); if (r) return r; }
    return null;
  }
  const el = node as { type?: unknown; props?: { children?: ReactNode } };
  if (el.type === type) return el as { props: Record<string, unknown> };
  return find(el.props?.children, type);
}

describe('profile pages render the pager with the API total', () => {
  const agent = { displayName: 'Jo', initials: 'J', specialties: [], serviceDistricts: [], activeListings: 130, agency: null, photoUrl: null, bio: null, phone: null, email: null, website: null, yearsExperience: null, ratingCount: 0, ratingAverage: null };
  const agency = { name: 'Acme', slug: 'acme', description: null, website: null, district: null, city: null, contactEmail: 'a@b.c', contactPhone: null, logoUrl: null, bannerUrl: null, activeListings: 130, agents: [] };
  it('agent', async () => {
    serverGetSafe.mockResolvedValue({ ok: true, data: { agent, total: 130, page: 2, pageSize: 50, items: [], listings: [] } });
    const tree = await AgentPublicPage({ params: { slug: 'jo' }, searchParams: { page: '2' } });
    const pager = find(tree as ReactNode, ProfileListingsPager);
    expect(pager?.props.kind).toBe('agents');
    expect((pager?.props.view as { total: number }).total).toBe(130);
  });
  it('agency', async () => {
    serverGetSafe.mockResolvedValue({ ok: true, data: { agency, total: 130, page: 1, pageSize: 50, items: [], listings: [] } });
    const tree = await AgencyPublicPage({ params: { slug: 'acme' }, searchParams: {} });
    const pager = find(tree as ReactNode, ProfileListingsPager);
    expect(pager?.props.kind).toBe('agencies');
    expect((pager?.props.view as { total: number }).total).toBe(130);
  });
});
