// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import AdminProductsPage from './page';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/**
 * CHARACTERIZATION ("oracle") test (CARD 2, ADMIN-PRODUCTS-LIST-CURRENCY-OMITTED):
 * the admin product list payload now selects `currency`, same as the detail
 * payload already did — pins the price column's exact money string for a BZD
 * row (unchanged from before this fix) and proves a USD row prints with its
 * own prefix rather than being silently mislabelled BZ$.
 */

const ROW = (over: Partial<Record<string, unknown>> = {}) => ({
  id: 'p1',
  title: 'Conch Fritters',
  sku: 'SKU-1',
  status: 'PUBLISHED',
  priceMinor: 123456, // -> BZ$1234.56 (BZD) / US$1234.56 (USD)
  currency: 'BZD',
  featured: false,
  category: 'Food',
  vendor: 'Ambergris Grill',
  ...over,
});

let root: Root | null = null;
let container: HTMLDivElement | null = null;

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function stubFetch(rows: unknown) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/api/admin/products')) return jsonResponse(200, rows);
      return jsonResponse(404, { message: 'not mocked: ' + url });
    }),
  );
}

async function settle() {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
}

async function mount() {
  document.body.innerHTML = '<div id="root"></div>';
  container = document.getElementById('root') as HTMLDivElement;
  root = createRoot(container);
  await act(async () => {
    root!.render(<AdminProductsPage />);
  });
  await settle();
}

function priceCells(): string[] {
  return Array.from(document.body.querySelectorAll('tbody tr')).map((tr) => tr.querySelectorAll('td')[2]?.textContent ?? '');
}

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  document.body.innerHTML = '';
  root = null;
  container = null;
  vi.unstubAllGlobals();
});

describe('admin products list price column', () => {
  it('a BZD row prints BZ$ (unchanged by the currency fix)', async () => {
    stubFetch([ROW()]);
    await mount();
    expect(priceCells()).toEqual(['BZ$1234.56']);
  });

  it('a USD row prints US$, never silently mislabelled BZ$', async () => {
    stubFetch([ROW({ id: 'p2', title: 'Lobster Plate', currency: 'USD' })]);
    await mount();
    expect(priceCells()).toEqual(['US$1234.56']);
  });
});
