// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import DispatchPage from './page';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/**
 * Characterization ("oracle") test: pins the EXACT text the dispatch list prints
 * in its Fee column today (a bare "$" amount via moneyOrDash, no currency label).
 * Call site: page.tsx:238 `{money(r.feeMinor)}`.
 */

const base = {
  status: 'PENDING_ASSIGNMENT',
  statusLabel: 'Pending',
  vendorOrderNumber: null,
  vendor: 'V',
  district: 'BELIZE',
  city: null,
  driver: null,
  createdAt: '2026-01-01T00:00:00.000Z',
};
const ROWS = [
  { ...base, id: 'd1', orderNumber: 'ORD-1', feeMinor: 123456 },
  { ...base, id: 'd2', orderNumber: 'ORD-2', feeMinor: 5 },
  { ...base, id: 'd3', orderNumber: 'ORD-3', feeMinor: 0 },
  { ...base, id: 'd4', orderNumber: 'ORD-4', feeMinor: null },
];

let root: Root | null = null;

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

async function settle() {
  for (let i = 0; i < 3; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
}

afterEach(() => {
  act(() => root?.unmount());
  document.body.innerHTML = '';
  root = null;
  vi.unstubAllGlobals();
});

describe('dispatch list: Fee column money output (characterization)', () => {
  it('prints bare-$ fee per row; null prints an em dash', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/api/admin/ops/settings')) return jsonResponse(200, { dispatchAutomatic: true });
        if (url.includes('/api/admin/deliveries')) return jsonResponse(200, ROWS);
        return jsonResponse(404, { message: 'not mocked: ' + url });
      }),
    );
    document.body.innerHTML = '<div id="root"></div>';
    root = createRoot(document.getElementById('root')!);
    await act(async () => {
      root!.render(<DispatchPage />);
    });
    await settle();

    const feeByOrder: Record<string, string> = {};
    document.body.querySelectorAll('tbody tr').forEach((tr) => {
      const cells = tr.querySelectorAll('td');
      const order = cells[0]!.querySelector('p')!.textContent!;
      feeByOrder[order] = cells[5]!.textContent!;
    });
    expect(feeByOrder).toEqual({
      'ORD-1': 'BZ$1234.56',
      'ORD-2': 'BZ$0.05',
      'ORD-3': 'BZ$0.00',
      'ORD-4': '—',
    });
  });
});
