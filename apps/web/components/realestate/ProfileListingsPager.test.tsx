// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import { ProfileListingsPager } from './ProfileListingsPager';
import { listingsView, type ProfileKind } from '../../lib/profile-listings';
import type { PropertyCard } from '../../lib/realestate';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLDivElement | null = null;
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
});

const rows = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `p${i}` }) as unknown as PropertyCard);

function mount(kind: ProfileKind, slug: string, data: Parameters<typeof listingsView>[0]): HTMLDivElement {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root!.render(<ProfileListingsPager kind={kind} slug={slug} view={listingsView(data)} />));
  return host;
}
const link = (h: HTMLElement, text: string) =>
  Array.from(h.querySelectorAll('a')).find((a) => a.textContent === text) ?? null;

describe('ProfileListingsPager', () => {
  it('says how many of the total are shown and links to the next page', () => {
    const h = mount('agents', 'jo', { items: rows(50), listings: rows(50), total: 130, page: 1, pageSize: 50 });
    expect(h.textContent).toContain('Showing 1–50 of 130');
    expect(h.textContent).toContain('Page 1 of 3');
    expect(link(h, 'Next →')?.getAttribute('href')).toBe('/properties/agents/jo?page=2');
    expect(link(h, '← Prev')).toBeNull();
  });
  it('last page: partial range, Prev to the page before, no Next', () => {
    const h = mount('agencies', 'acme', { items: rows(30), listings: rows(30), total: 130, page: 3, pageSize: 50 });
    expect(h.textContent).toContain('Showing 101–130 of 130');
    expect(link(h, '← Prev')?.getAttribute('href')).toBe('/properties/agencies/acme?page=2');
    expect(link(h, 'Next →')).toBeNull();
  });
  it('one page of results: a count, no paging controls', () => {
    const h = mount('agents', 'jo', { items: rows(7), listings: rows(7), total: 7, page: 1, pageSize: 50 });
    expect(h.textContent).toContain('Showing 1–7 of 7');
    expect(h.querySelector('nav')).toBeNull();
  });
  it('a single-row last page reads "Showing 51 of 51", not "51–51"', () => {
    const h = mount('agents', 'jo', { items: rows(1), listings: rows(1), total: 51, page: 2, pageSize: 50 });
    const p = h.querySelector('p');
    expect(p?.textContent).toBe('Showing 51 of 51');
    expect(h.textContent).not.toContain('51–51');
  });
  it('renders nothing when the API sent no total', () => {
    const h = mount('agents', 'jo', { listings: rows(5) });
    expect(h.innerHTML).toBe('');
  });
});
