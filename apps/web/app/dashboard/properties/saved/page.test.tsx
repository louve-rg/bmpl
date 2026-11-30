// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../../lib/realestate', async () => {
  const actual = await vi.importActual<typeof import('../../../../lib/realestate')>('../../../../lib/realestate');
  return {
    ...actual,
    realEstateApi: {
      seeker: {
        saved: () => Promise.resolve({ items: [] }),
        recentlyViewed: () => Promise.resolve({ items: [{ id: 'v1', title: 'Viewed house', viewedAt: '2026-11-29T10:00:00Z' }] }),
      },
      savedSearches: { list: () => Promise.resolve([]) },
    },
  };
});
vi.mock('../../../../components/realestate/PropertyCard', () => ({
  PropertyCard: ({ property }: { property: { title: string } }) => <div data-testid="card">{property.title}</div>,
}));
vi.mock('../../../../components/realestate/SavedSearches', () => ({ SavedSearches: () => null }));

import SavedPropertiesPage from './page';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLDivElement | null = null;
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
});

describe('Saved Properties page', () => {
  it('shows the recently viewed list as its own section, even with nothing saved', async () => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    await act(async () => {
      root!.render(<SavedPropertiesPage />);
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(host.textContent).toContain('No saved properties yet');
    const section = host.querySelector('section[aria-labelledby="recently-viewed-heading"]');
    expect(section?.textContent).toContain('Viewed house');
  });
});
