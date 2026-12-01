// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import AdminOrdersPage from './page';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/**
 * Characterization ("oracle") test: pins what the orders list prints for the
 * Total column today. The row carries `currency`, but the page ignores it and
 * prints money(totalMinor) alone -- so a USD order prints a bare "$".
 */

const row = (n: number, totalMinor: number, currency: string) => ({
  id: `o${n}`,
  orderNumber: `ORD-00${n}`,
  status: 'PENDING',
  itemCount: 1,
  totalMinor,
  currency,
  placedAt: '2026-11-01T12:00:00.000Z',
  customer: 'Jane Customer',
  customerEmail: 'jane@example.bz',
  vendors: ['Ambergris Grill'],
});

const ROWS = [
  row(1, 123456, 'BZD'), // $1234.56
  row(2, 5, 'BZD'), // $0.05
  row(3, 0, 'BZD'), // $0.00
  row(4, 250000, 'USD'), // $2500.00  (USD, no label today)
];

let root: Root | null = null;
let container: HTMLDivElement | null = null;

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function stubFetch() {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/api/admin/orders')) return jsonResponse(200, ROWS);
      return jsonResponse(404, { message: 'not mocked: ' + url });
    }),
  );
}

async function settle() {
  for (let i = 0; i < 3; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
}

async function mount() {
  document.body.innerHTML = '<div id="root"></div>';
  container = document.getElementById('root') as HTMLDivElement;
  root = createRoot(container);
  await act(async () => {
    root!.render(<AdminOrdersPage />);
  });
  await settle();
}

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  document.body.innerHTML = '';
  root = null;
  container = null;
  vi.unstubAllGlobals();
});

describe('orders list money output today (bare "$")', () => {
  it('Total column (page.tsx:84) prints money(totalMinor) per row, ignoring currency', async () => {
    stubFetch();
    await mount();
    const trs = Array.from(document.body.querySelectorAll('tbody tr'));
    // columns: Order, Customer, Stores, Items, Total, Status, link
    const totals = trs.map((tr) => ({
      order: tr.querySelectorAll('td')[0]!.querySelector('p')!.textContent,
      total: tr.querySelectorAll('td')[4]!.textContent,
    }));
    expect(totals).toEqual([
      { order: 'ORD-001', total: 'BZ$1234.56' },
      { order: 'ORD-002', total: 'BZ$0.05' },
      { order: 'ORD-003', total: 'BZ$0.00' },
      { order: 'ORD-004', total: 'US$2500.00' }, // currency 'USD' -> still bare "$", no US$
    ]);
  });
});
