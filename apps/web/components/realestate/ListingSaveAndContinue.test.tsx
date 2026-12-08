// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

const push = vi.fn();
const createListing = vi.fn();
const getProfile = vi.fn(async (): Promise<unknown> => ({ id: 'o1' }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push }) }));
vi.mock('../../lib/realestate', async (orig) => ({
  ...(await orig<typeof import('../../lib/realestate')>()),
  realEstateApi: { owner: { createListing: (b: unknown) => createListing(b), getProfile: () => getProfile() } },
}));

import NewListingPage from '../../app/dashboard/property-owner/listings/new/page';
import { ListingManager, type ManagerApi } from './ListingManager';
import type { ManagedProperty } from '../../lib/realestate';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let el: HTMLDivElement;

afterEach(() => {
  act(() => root?.unmount());
  el.remove();
  root = null;
  push.mockReset();
  createListing.mockReset();
  window.history.replaceState({}, '', '/');
});

async function mount(node: React.ReactElement) {
  el = document.createElement('div');
  document.body.appendChild(el);
  root = createRoot(el);
  await act(async () => root!.render(node));
}

const button = (label: string) =>
  [...el.querySelectorAll('button')].find((b) => b.textContent === label) as HTMLButtonElement;

function type(field: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto = field instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  act(() => {
    Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(field, value);
    field.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

async function submitForm() {
  await act(async () => {
    el.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  });
}

const listing = (over: Partial<ManagedProperty> = {}) =>
  ({
    id: 'p1',
    title: 'Seaside house',
    slug: 'seaside-house',
    reference: 'RE-1',
    status: 'DRAFT',
    purpose: 'FOR_SALE',
    propertyType: 'HOUSE',
    description: 'A synthetic fixture description.',
    priceMinor: 12500000,
    currency: 'USD',
    rentalPeriod: null,
    negotiable: false,
    district: 'BELIZE',
    locality: 'Testville',
    generalAddress: '12 Fixture Lane',
    latitude: null,
    longitude: null,
    locationVisibility: 'LOCALITY_ONLY',
    amenities: ['Pool'],
    utilities: [],
    images: [],
    documents: [],
    statusHistory: [],
    assignments: [],
    moderationReason: null,
    ...over,
  }) as unknown as ManagedProperty;

const managerApi = (l: ManagedProperty) =>
  ({
    listing: vi.fn(async () => l),
    updateListing: vi.fn(async () => l),
  }) as unknown as ManagerApi;

const manager = (api: ManagerApi) => (
  <ListingManager api={api} listingId="p1" listPath="/x" eyebrow="Owner" onForbidden={() => {}} />
);

describe('Save and Continue', () => {
  it('saves the listing and then goes to the photo step', async () => {
    createListing.mockResolvedValue({ id: 'p1' });
    await mount(<NewListingPage />);
    expect(button('Save and Continue')).toBeTruthy();
    expect(el.textContent).not.toMatch(/create draft/i);

    type(el.querySelector('input[required]') as HTMLInputElement, 'Seaside house');
    type(el.querySelector('textarea')!, 'A synthetic fixture description.');
    await submitForm();

    expect(createListing).toHaveBeenCalledWith(expect.objectContaining({ title: 'Seaside house' }));
    expect(push).toHaveBeenCalledWith('/dashboard/property-owner/listings/p1?saved=1');
    // Still pending while the next page loads, so it cannot be saved twice.
    expect(button('Saved. Opening photos…').disabled).toBe(true);
    expect(el.textContent).not.toContain('Create your owner profile first');
  });

  it('shows Saving… while the request is in flight', async () => {
    createListing.mockReturnValue(new Promise(() => {}));
    await mount(<NewListingPage />);
    type(el.querySelector('input[required]') as HTMLInputElement, 'Seaside house');
    type(el.querySelector('textarea')!, 'A synthetic fixture description.');
    await submitForm();
    expect(button('Saving…').disabled).toBe(true);
  });

  it('says up front that an owner profile is needed', async () => {
    getProfile.mockResolvedValueOnce(null);
    await mount(<NewListingPage />);
    expect(el.textContent).toContain('Create your owner profile first');
    expect(el.querySelector('a[href="/dashboard/property-owner/profile"]')).toBeTruthy();
  });

  it('stays put when the save fails', async () => {
    createListing.mockRejectedValue({ status: 400, message: 'Nope.' });
    await mount(<NewListingPage />);
    type(el.querySelector('input[required]') as HTMLInputElement, 'Seaside house');
    type(el.querySelector('textarea')!, 'A synthetic fixture description.');
    await submitForm();
    expect(push).not.toHaveBeenCalled();
    expect(el.textContent).toContain('Nope.');
    expect(button('Save and Continue').disabled).toBe(false);
  });
});

describe('after saving', () => {
  it('says the draft saved and points at the photo uploader', async () => {
    window.history.replaceState({}, '', '/?saved=1');
    await mount(manager(managerApi(listing())));
    expect(el.querySelector('#photos')!.textContent).toContain('Draft saved');
    expect(el.querySelector('a[href="#photos"]')).toBeTruthy();
    expect(el.querySelector('#photos input[type="file"]')).toBeTruthy();
    expect(el.textContent).toContain('cover shown in search results');
  });

  it('does not claim a draft was just saved on an ordinary visit, or give draft steps to a live listing', async () => {
    await mount(manager(managerApi(listing({ status: 'PUBLISHED' }))));
    expect(el.textContent).not.toContain('Draft saved');
    expect(el.textContent).not.toContain('Next steps');
  });

  it('previews the saved listing in its own currency, without the street address it hides', async () => {
    await mount(manager(managerApi(listing({ status: 'WITHDRAWN' }))));
    expect(el.querySelector('[data-testid="listing-preview"]')).toBeNull();
    act(() => button('Preview listing').click());
    const preview = el.querySelector('[data-testid="listing-preview"]')!;
    expect(preview.textContent).toContain('US$');
    expect(preview.textContent).toContain('Testville');
    expect(preview.textContent).toContain('Pool');
    expect(preview.textContent).not.toContain('Fixture Lane');
  });

  it('confirms a later edit saved', async () => {
    const api = managerApi(listing());
    await mount(manager(api));
    await submitForm();
    expect(api.updateListing).toHaveBeenCalled();
    expect(el.querySelector('[role="status"]')?.textContent).toBe('Saved.');
  });
});
