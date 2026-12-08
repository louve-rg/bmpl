// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ListingManager, type ManagerApi } from './ListingManager';
import type { ManagedProperty } from '../../lib/realestate';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let el: HTMLDivElement;
afterEach(() => {
  act(() => root.unmount());
  el.remove();
});

const listing = (status: string, over: object = {}) =>
  ({
    id: 'p1', title: 'Fixture home', slug: 'fixture-home', reference: 'RE-1', status,
    purpose: 'FOR_SALE', propertyType: 'HOUSE', description: 'A synthetic fixture description.',
    priceMinor: 100000, currency: 'BZD', locationVisibility: 'DISTRICT_ONLY', moderationReason: null,
    amenities: [], utilities: [], images: [], documents: [], statusHistory: [], assignments: [], ...over,
  }) as unknown as ManagedProperty;

async function mount(l: ManagedProperty, deleteListing?: (id: string) => Promise<unknown>) {
  const api = {
    listing: vi.fn(async () => l),
    updateListing: vi.fn(async () => ({ ...l, status: 'SUBMITTED' })),
    setStatus: vi.fn(async (_id: string, action: string) => (action === 'RESTORE_TO_DRAFT' ? { ...l, status: 'DRAFT' } : l)),
  } as unknown as ManagerApi;
  el = document.createElement('div');
  document.body.appendChild(el);
  root = createRoot(el);
  await act(async () =>
    root.render(<ListingManager api={api} listingId="p1" listPath="/x" eyebrow="Owner" onForbidden={() => {}} deleteListing={deleteListing} />),
  );
  return api;
}

const button = (label: string) =>
  [...document.querySelectorAll('button')].find((b) => b.textContent === label) as HTMLButtonElement | undefined;
const click = (label: string) => act(async () => button(label)!.click());
const save = () =>
  act(async () => {
    el.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  });
const dialog = () => document.querySelector('[role="alertdialog"]');

describe('editing a live listing', () => {
  it('warns that it leaves the public site, and saves nothing if the user backs out', async () => {
    const api = await mount(listing('PUBLISHED'));
    await save();
    expect(dialog()!.textContent).toContain('removes the listing from the public site until an administrator approves it again');
    expect(api.updateListing).not.toHaveBeenCalled();
    await click('Keep it public');
    expect(dialog()).toBeNull();
    expect(api.updateListing).not.toHaveBeenCalled();
    expect(el.textContent).not.toContain('Saved.');
    expect(button('Save changes')!.disabled).toBe(false);
  });

  it('saves once confirmed', async () => {
    const api = await mount(listing('UNDER_OFFER'));
    await save();
    await click('Save and send for review');
    expect(api.updateListing).toHaveBeenCalledTimes(1);
    expect(dialog()).toBeNull();
  });
});

describe('archived and suspended listings', () => {
  it('restores an archived listing to draft', async () => {
    const api = await mount(listing('ARCHIVED'));
    expect(button('Archive')).toBeUndefined();
    await click('Restore to draft');
    expect(api.setStatus).toHaveBeenCalledWith('p1', 'RESTORE_TO_DRAFT');
    expect(button('Submit for review')).toBeTruthy();
  });

  it('shows why a listing is suspended and sends a review request, with no archive or submit', async () => {
    const api = await mount(listing('SUSPENDED', { moderationReason: 'Misleading price.' }));
    expect(el.textContent).toContain('Misleading price.');
    expect(button('Archive')).toBeUndefined();
    expect(button('Submit for review')).toBeUndefined();
    expect(button('Request review')!.disabled).toBe(true);
    const note = el.querySelector('textarea')!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(note, 'Price corrected.');
      note.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await click('Request review');
    expect(api.setStatus).toHaveBeenCalledWith('p1', 'REQUEST_REVIEW', 'Price corrected.');
    expect(el.textContent).toContain('still suspended');
  });
});

describe('deleting a listing', () => {
  it('asks first, and does nothing if the owner keeps it', async () => {
    const del = vi.fn(async () => ({}));
    await mount(listing('DRAFT'), del);
    await click('Delete listing');
    expect(dialog()!.textContent).toContain('You cannot restore it yourself');
    await click('Keep it');
    expect(dialog()).toBeNull();
    expect(del).not.toHaveBeenCalled();
  });

  it('keeps the dialog open with the reason when the server refuses', async () => {
    const del = vi.fn(async () => Promise.reject({ message: 'Refused.' }));
    await mount(listing('DRAFT'), del);
    await click('Delete listing');
    await act(async () => (dialog()!.querySelectorAll('button')[1] as HTMLButtonElement).click());
    expect(del).toHaveBeenCalledWith('p1');
    expect(dialog()!.textContent).toContain('Refused.');
  });

  it('is not offered without a delete handler (agents)', async () => {
    await mount(listing('DRAFT'));
    expect(button('Delete listing')).toBeUndefined();
  });

  it('is not offered on a suspended listing', async () => {
    await mount(listing('SUSPENDED'), vi.fn(async () => ({})));
    expect(button('Delete listing')).toBeUndefined();
  });
});
