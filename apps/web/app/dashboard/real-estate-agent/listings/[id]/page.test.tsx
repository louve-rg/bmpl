// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The real page, the real ListingManager and the real AgencyListingControl. Only the network
// wrappers and two heavy upload widgets are replaced. This is the link the control tests cannot
// see: the page must hand ListingManager the agent's agency, or the card silently never appears.
const getProfile = vi.fn();
const listing = vi.fn();
const assignListingToAgency = vi.fn();
const unassignListingFromAgency = vi.fn();
vi.mock('next/navigation', () => ({ useParams: () => ({ id: 'L1' }) }));
vi.mock('../../../../../lib/realestate', async () => {
  const actual = await vi.importActual<typeof import('../../../../../lib/realestate')>('../../../../../lib/realestate');
  const none = vi.fn();
  return {
    ...actual,
    realEstateApi: {
      agentDashboard: {
        getProfile: (...a: unknown[]) => getProfile(...a),
        listing: (...a: unknown[]) => listing(...a),
        assignListingToAgency: (...a: unknown[]) => assignListingToAgency(...a),
        unassignListingFromAgency: (...a: unknown[]) => unassignListingFromAgency(...a),
        updateListing: none, submitListing: none, setStatus: none, uploadImage: none, setPrimaryImage: none,
        reorderImages: none, deleteImage: none, uploadDocument: none, documentUrl: none,
      },
    },
  };
});
vi.mock('../../../../../components/realestate/ImageManager', () => ({ ImageManager: () => null }));
vi.mock('../../../../../components/realestate/DocumentManager', () => ({ DocumentManager: () => null }));

import AgentListingDetailPage from './page';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const LISTING = {
  id: 'L1', title: 'Seaside house', slug: 'seaside', reference: 'R-1', status: 'DRAFT', purpose: 'FOR_SALE',
  currency: 'BZD', priceMinor: 1000000, rentalPeriod: null, moderationReason: null,
  images: [], documents: [], statusHistory: [], priceHistory: [], assignments: [], agency: null,
};

let root: Root | null = null;
let host: HTMLDivElement | null = null;
beforeEach(() => {
  [getProfile, listing, assignListingToAgency, unassignListingFromAgency].forEach((m) => m.mockReset());
  listing.mockResolvedValue(LISTING);
});
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
});

async function mount() {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(<AgentListingDetailPage />);
  });
  await act(async () => {
    await new Promise((r) => setTimeout(r, 10));
  });
  return host;
}

describe('agent listing detail page wiring', () => {
  it('an agent WITH an agency and a listing sees the Agency card, and its button hits the assign wrapper', async () => {
    getProfile.mockResolvedValue({ agencyId: 'A', agency: { name: 'Acme Realty', slug: 'acme' } });
    assignListingToAgency.mockResolvedValue({});
    const h = await mount();
    expect(h.textContent).toContain('Seaside house'); // the listing itself rendered
    const btn = Array.from(h.querySelectorAll('button')).find((b) => b.textContent === 'Assign to Acme Realty');
    expect(btn).toBeTruthy();
    await act(async () => { btn!.click(); });
    expect(assignListingToAgency).toHaveBeenCalledWith('L1');
    expect(unassignListingFromAgency).not.toHaveBeenCalled();
  });

  it('a listing already under the agent\'s agency offers Remove, through the same wiring', async () => {
    getProfile.mockResolvedValue({ agencyId: 'A', agency: { name: 'Acme Realty', slug: 'acme' } });
    listing.mockResolvedValue({ ...LISTING, agency: { id: 'A', name: 'Acme Realty', slug: 'acme' } });
    const h = await mount();
    expect(Array.from(h.querySelectorAll('button')).some((b) => b.textContent === 'Remove from agency')).toBe(true);
  });

  it('an agent with NO agency sees the listing but no Agency card and no route is requested', async () => {
    getProfile.mockResolvedValue({ agencyId: null, agency: null });
    const h = await mount();
    expect(h.textContent).toContain('Seaside house');
    expect(h.textContent).not.toContain('Assign to');
    expect(h.textContent).not.toContain('Remove from agency');
    expect(assignListingToAgency).not.toHaveBeenCalled();
    expect(unassignListingFromAgency).not.toHaveBeenCalled();
  });

  it('a failed profile read leaves the listing usable and shows no card', async () => {
    getProfile.mockRejectedValue({ status: 500 });
    const h = await mount();
    expect(h.textContent).toContain('Seaside house');
    expect(h.textContent).not.toContain('Assign to');
  });
});
