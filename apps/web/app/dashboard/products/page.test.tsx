// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));
const apiGet = vi.fn();
vi.mock('../../../lib/api', () => ({ api: { get: (...a: unknown[]) => apiGet(...a), post: vi.fn(), del: vi.fn() } }));
const { default: ProductsPage } = await import('./page');

let root: Root | null = null;
let container: HTMLDivElement | null = null;
afterEach(() => {
  if (root) act(() => root!.unmount());
  container?.remove();
  root = null;
  container = null;
  apiGet.mockReset();
});

const row = (id: string, currency: string, priceMinor: number) => ({
  id,
  title: `Product ${id}`,
  sku: `SKU-${id}`,
  status: 'PUBLISHED',
  priceMinor,
  currency,
  category: { name: 'Home' },
  stock: { available: 3, unlimited: false, status: 'IN_STOCK' },
});

describe('vendor product list prices name each product\'s own currency (MDF-1750)', () => {
  it('shows BZ$ and US$ rows side by side, never a bare $', async () => {
    apiGet.mockResolvedValue([row('a', 'BZD', 2500), row('b', 'USD', 1999)]);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(<ProductsPage />);
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    const text = container.textContent ?? '';
    expect(text).toContain('BZ$25.00');
    expect(text).toContain('US$19.99');
    expect(text).not.toMatch(/(^|[^A-Z])\$\d/);
  });
});
