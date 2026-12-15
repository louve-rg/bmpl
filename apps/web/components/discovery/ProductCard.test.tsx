import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../saved/SaveButton', () => ({ SaveButton: () => null }));
const { ProductCard } = await import('./ProductCard');

const base = {
  id: 'p1',
  title: 'Mug',
  slug: 'mug',
  priceMinor: 2500,
  salePriceMinor: null,
  vendor: { businessName: 'Shop', slug: 'shop' },
  primaryImageUrl: null,
  inStock: true,
};
const text = (p: Parameters<typeof ProductCard>[0]['product']) =>
  renderToStaticMarkup(<ProductCard product={p} />).replace(/<[^>]+>/g, '|');

describe('product card prices carry the product own currency (MDF-1747)', () => {
  it('BZD reads BZ$', () => {
    expect(text({ ...base, currency: 'BZD' })).toContain('BZ$25.00');
  });
  it('USD reads US$, on both the sale and the struck-through price', () => {
    const t = text({ ...base, currency: 'USD', salePriceMinor: 2000 });
    expect(t).toContain('US$20.00');
    expect(t).toContain('US$25.00');
    expect(t).not.toContain('BZ$');
  });
});
