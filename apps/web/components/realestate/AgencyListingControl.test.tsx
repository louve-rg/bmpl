// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const post = vi.fn();
const del = vi.fn();
vi.mock('../../lib/api', async () => {
  const actual = await vi.importActual<typeof import('../../lib/api')>('../../lib/api');
  return { ...actual, api: { ...actual.api, post: (...a: unknown[]) => post(...a), del: (...a: unknown[]) => del(...a), get: vi.fn() } };
});

import { AgencyListingControl, agencyListingAction, type AgentAgencyContext } from './AgencyListingControl';
import { realEstateApi } from '../../lib/realestate';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLDivElement | null = null;
beforeEach(() => {
  post.mockReset().mockResolvedValue({});
  del.mockReset().mockResolvedValue({});
});
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
});

// The real wrappers, so the test pins the method and path that actually go out.
const ctxFor = (agencyId: string | null): AgentAgencyContext => ({
  agencyId,
  agencyName: agencyId ? 'Acme Realty' : null,
  assign: (id) => realEstateApi.agentDashboard.assignListingToAgency(id),
  unassign: (id) => realEstateApi.agentDashboard.unassignListingFromAgency(id),
});
const under = (id: string | null) => ({ id: 'L1', agency: id ? { id, name: 'X', slug: 'x' } : null });

async function mount(listing: ReturnType<typeof under>, agencyId: string | null, reload = vi.fn()) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(<AgencyListingControl listing={listing} ctx={ctxFor(agencyId)} reload={reload} />);
  });
  return { h: host, reload };
}
const button = (h: HTMLElement) => h.querySelector('button');

describe('agencyListingAction (the read rule)', () => {
  it('same agency -> remove; other agency or none -> assign; agent without an agency -> nothing', () => {
    expect(agencyListingAction(under('A'), 'A')).toBe('remove');
    expect(agencyListingAction(under('B'), 'A')).toBe('assign');
    expect(agencyListingAction(under(null), 'A')).toBe('assign');
    expect(agencyListingAction(under('A'), null)).toBeNull();
    expect(agencyListingAction(under(null), null)).toBeNull();
  });
});

describe('AgencyListingControl', () => {
  it('listing already under my agency: "Remove from agency" sends DELETE to the exact path, no POST', async () => {
    const { h, reload } = await mount(under('A'), 'A');
    expect(button(h)?.textContent).toBe('Remove from agency');
    await act(async () => { button(h)!.click(); });
    expect(del).toHaveBeenCalledTimes(1);
    expect(del.mock.calls[0]?.[0]).toBe('/real-estate-agent/listings/L1/agency');
    expect(post).not.toHaveBeenCalled();
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('listing not under my agency: "Assign to Acme Realty" sends POST to the exact path, no DELETE', async () => {
    const { h, reload } = await mount(under(null), 'A');
    expect(button(h)?.textContent).toBe('Assign to Acme Realty');
    await act(async () => { button(h)!.click(); });
    expect(post).toHaveBeenCalledTimes(1);
    expect(post.mock.calls[0]?.[0]).toBe('/real-estate-agent/listings/L1/agency');
    expect(del).not.toHaveBeenCalled();
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('a stale or different agency on the listing still reads as assign (re-point to mine)', async () => {
    const { h } = await mount(under('OTHER'), 'A');
    expect(button(h)?.textContent).toBe('Assign to Acme Realty');
  });

  it('agent with NO agency: nothing renders and neither route is requested', async () => {
    const { h, reload } = await mount(under('A'), null);
    expect(h.innerHTML).toBe('');
    expect(button(h)).toBeNull();
    expect(post).not.toHaveBeenCalled();
    expect(del).not.toHaveBeenCalled();
    expect(reload).not.toHaveBeenCalled();
  });

  it('a server error is shown and the listing is not reloaded as if it worked', async () => {
    post.mockRejectedValue({ status: 409, message: 'Your agency is not currently approved.' });
    const { h, reload } = await mount(under(null), 'A');
    await act(async () => { button(h)!.click(); });
    expect(h.textContent).toContain('Your agency is not currently approved.');
    expect(reload).not.toHaveBeenCalled();
  });
});
