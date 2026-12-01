// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import AdminPaymentsPage from './page';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/**
 * Characterization ("oracle") test: pins what the payments list prints for the
 * Amount column today. The row carries `currency`, but the page ignores it and
 * prints money(amountMinor) alone -- so a USD payment prints a bare "$".
 * The `holds[].amountMinor` values are in the row type but never rendered
 * (only holds[0].status is), so they are deliberately distinctive here to
 * prove they do not leak into the output.
 */

const row = (n: number, amountMinor: number, currency: string) => ({
  id: `p${n}`,
  paymentNumber: `PAY-00${n}`,
  resourceType: 'ORDER' as const,
  resourceRef: `ORD-00${n}`,
  orderNumber: `ORD-00${n}`,
  shipmentReference: null,
  status: 'CAPTURED',
  methodType: 'WALLET',
  amountMinor,
  currency,
  customer: 'Jane Customer',
  customerEmail: 'jane@example.bz',
  holds: [{ status: 'HELD', amountMinor: 987654 }],
  createdAt: '2026-11-01T12:00:00.000Z',
});

const ROWS = [
  row(1, 123456, 'BZD'), // $1234.56
  row(2, 5, 'BZD'), // $0.05
  row(3, 0, 'BZD'), // $0.00
  row(4, 250000, 'USD'), // $2500.00 (USD, no label today)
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
      if (url.includes('/api/admin/payments')) return jsonResponse(200, ROWS);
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
    root!.render(<AdminPaymentsPage />);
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

describe('payments list money output today (bare "$")', () => {
  it('Amount column (page.tsx:83) prints money(amountMinor) per row, ignoring currency', async () => {
    stubFetch();
    await mount();
    const trs = Array.from(document.body.querySelectorAll('tbody tr'));
    // columns: Payment, Customer, Method, Amount, Hold, Status, link
    const amounts = trs.map((tr) => ({
      payment: tr.querySelectorAll('td')[0]!.querySelector('p')!.textContent,
      amount: tr.querySelectorAll('td')[3]!.textContent,
    }));
    expect(amounts).toEqual([
      { payment: 'PAY-001', amount: 'BZ$1234.56' },
      { payment: 'PAY-002', amount: 'BZ$0.05' },
      { payment: 'PAY-003', amount: 'BZ$0.00' },
      { payment: 'PAY-004', amount: 'US$2500.00' }, // currency 'USD' -> still bare "$"
    ]);
    // hold amounts (987654 -> $9876.54) are never rendered on the list
    expect(document.body.textContent).not.toContain('9876.54');
  });
});
