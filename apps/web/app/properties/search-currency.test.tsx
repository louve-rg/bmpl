import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';

const serverGetSafe = vi.fn();
vi.mock('../../lib/server-api', () => ({ serverGetSafe: (...a: unknown[]) => serverGetSafe(...a) }));

import PropertiesPage from './page';
import { describeSavedFilters, savedFilters } from '../../lib/property-search';

type El = { props?: { children?: ReactNode; href?: string } };
function walk(node: ReactNode, out = { text: '', hrefs: [] as string[] }) {
  if (typeof node === 'string' || typeof node === 'number') out.text += String(node);
  else if (Array.isArray(node)) node.forEach((n) => walk(n, out));
  else if (node && typeof node === 'object') {
    const p = (node as El).props;
    if (p?.href) out.hrefs.push(p.href);
    walk(p?.children, out);
  }
  return out;
}
const asked = () => new URLSearchParams(String(serverGetSafe.mock.calls[0]![0]).split('?')[1]);
const render = async (searchParams: Record<string, string>) => walk(await PropertiesPage({ searchParams }));

beforeEach(() => {
  serverGetSafe.mockReset();
  serverGetSafe.mockResolvedValue({ ok: true, data: { total: 0, page: 1, pageSize: 20, items: [] } });
});

describe('property search never ranks BZ$ against US$', () => {
  it('answers a price sort in one currency, says so, and offers the other', async () => {
    const page = await render({ sort: 'price_asc', district: 'CAYO' });
    expect(asked().get('currency')).toBe('BZD');
    expect(page.text).toContain('Showing BZ$ listings only, lowest price first');
    expect(page.text).toContain('not converted');
    expect(page.hrefs).toContain('/properties?district=CAYO&sort=price_asc&page=1&currency=USD');
  });

  it('keeps a chosen US$ for a price sort, and offers BZ$', async () => {
    const page = await render({ sort: 'price_desc', currency: 'USD' });
    expect(asked().get('currency')).toBe('USD');
    expect(page.text).toContain('Showing US$ listings only, highest price first');
    expect(page.text).toContain('Show BZ$ listings');
  });

  it('filters by a chosen currency with no price range at all', async () => {
    await render({ currency: 'USD' });
    expect(asked().get('currency')).toBe('USD');
  });

  it('shows every currency, with no notice, when prices are not being compared', async () => {
    const page = await render({ district: 'CAYO' });
    expect(asked().has('currency')).toBe(false);
    expect(page.text).not.toContain('listings only');
  });

  it('a saved search keeps a chosen currency and names it, but not the one the page assumed', () => {
    expect(savedFilters({ currency: 'USD' })).toEqual({ currency: 'USD' });
    expect(describeSavedFilters({ currency: 'USD' })).toContain('US$ listings');
    expect(savedFilters({ sort: 'price_asc' })).toEqual({ sort: 'price_asc' });
  });
});
