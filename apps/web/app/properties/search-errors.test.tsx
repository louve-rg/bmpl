import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';

const serverGetSafe = vi.fn();
vi.mock('../../lib/server-api', () => ({ serverGetSafe: (...a: unknown[]) => serverGetSafe(...a) }));

import PropertiesPage from './page';
import { PropertyGrid } from '../../components/realestate/PropertyCard';

/** Every string in the returned server tree, without rendering the client children. */
function text(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(text).join('');
  if (!node || typeof node !== 'object') return '';
  return text((node as { props?: { children?: ReactNode } }).props?.children);
}
function has(node: ReactNode, type: unknown): boolean {
  if (Array.isArray(node)) return node.some((n) => has(n, type));
  if (!node || typeof node !== 'object') return false;
  const el = node as { type?: unknown; props?: { children?: ReactNode } };
  return el.type === type || has(el.props?.children, type);
}
const ok = { ok: true, data: { total: 4, page: 1, pageSize: 20, items: [] } };

beforeEach(() => {
  serverGetSafe.mockReset();
  serverGetSafe.mockResolvedValue(ok);
});

describe('property search tells the user when it could not use what they asked for', () => {
  it('names a filter that was ignored because it is not a number', async () => {
    const tree = await PropertiesPage({ searchParams: { priceMax: '200k' } });
    expect(serverGetSafe).toHaveBeenCalledWith('/properties?page=1');
    expect(text(tree)).toContain('Max. price was ignored because it is not a number');
  });

  it('shows no such notice for a valid search', async () => {
    const tree = await PropertiesPage({ searchParams: { priceMax: '200,000' } });
    expect(text(tree)).not.toContain('ignored');
    expect(has(tree, PropertyGrid)).toBe(true);
  });

  it('shows why the API refused a search, instead of saying Real Estate is down', async () => {
    serverGetSafe.mockResolvedValue({ ok: false, notFound: false, rejected: 'minLandSize must be greater than zero.' });
    const tree = await PropertiesPage({ searchParams: { minLandSize: '0' } });
    expect(text(tree)).toContain('minLandSize must be greater than zero.');
    expect(text(tree)).not.toContain('temporarily unavailable');
    expect(has(tree, PropertyGrid)).toBe(false);
  });

  it('still says unavailable when the API is down', async () => {
    serverGetSafe.mockResolvedValue({ ok: false, notFound: false });
    expect(text(await PropertiesPage({ searchParams: {} }))).toContain('temporarily unavailable');
  });

  it('asks for page 1 when the page number in the URL is junk', async () => {
    await PropertiesPage({ searchParams: { page: 'abc' } });
    expect(serverGetSafe).toHaveBeenCalledWith('/properties?page=1');
  });
});
