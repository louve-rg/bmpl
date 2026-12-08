// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it, vi } from 'vitest';
import { ListingManager, type ManagerApi } from './ListingManager';
import type { ManagedProperty } from '../../lib/realestate';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const withdrawn = {
  id: 'p1', title: 'Fixture home', slug: 'fixture-home', reference: 'RE-1', status: 'WITHDRAWN',
  purpose: 'FOR_SALE', propertyType: 'HOUSE', description: 'A synthetic fixture description.',
  priceMinor: 100000, currency: 'BZD', locationVisibility: 'DISTRICT_ONLY',
  amenities: [], utilities: [], images: [], documents: [], statusHistory: [], assignments: [],
} as unknown as ManagedProperty;

describe('a withdrawn listing', () => {
  it('can be edited and resubmitted from the same screen', async () => {
    const api = {
      listing: vi.fn(async () => withdrawn),
      submitListing: vi.fn(async () => ({ ...withdrawn, status: 'SUBMITTED' })),
    } as unknown as ManagerApi;
    const el = document.createElement('div');
    document.body.appendChild(el);
    const root = createRoot(el);
    await act(async () =>
      root.render(<ListingManager api={api} listingId="p1" listPath="/x" eyebrow="Owner" onForbidden={() => {}} />),
    );
    expect(el.querySelector('form input[required]')).toBeTruthy();
    const resubmit = [...el.querySelectorAll('button')].find((b) => b.textContent === 'Resubmit for review')!;
    await act(async () => resubmit.click());
    expect(api.submitListing).toHaveBeenCalledWith('p1');
    expect(el.textContent).not.toContain('Resubmit for review');
    act(() => root.unmount());
    el.remove();
  });
});
