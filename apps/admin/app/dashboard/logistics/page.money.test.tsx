// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import LogisticsOpsPage from './page';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/**
 * Characterization ("oracle") test: pins the EXACT text of the shipment total on
 * the logistics board today (a bare "$" amount via lib/money `money`).
 * Call site: page.tsx:315 `{money(s.totalMinor)}`.
 */

const base = {
  serviceLabel: 'Courier',
  status: 'IN_TRANSIT',
  statusLabel: 'In transit',
  isTest: false,
  customer: null,
  origin: 'A',
  destination: 'B',
  exceptionReason: null,
  needsAttention: false,
  needsDriver: false,
  createdAt: '2026-01-01T00:00:00.000Z',
  legs: [],
};
const ROWS = [
  { ...base, id: 's1', reference: 'REF-1', totalMinor: 123456 },
  { ...base, id: 's2', reference: 'REF-2', totalMinor: 5 },
  { ...base, id: 's3', reference: 'REF-3', totalMinor: 250000 },
  { ...base, id: 's4', reference: 'REF-4', totalMinor: 0 },
];

let root: Root | null = null;

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

afterEach(() => {
  act(() => root?.unmount());
  document.body.innerHTML = '';
  root = null;
  vi.unstubAllGlobals();
});

describe('logistics board: shipment total money output (characterization)', () => {
  it('prints bare-$ total per shipment', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/api/me')) return jsonResponse(200, { adminPermissions: [] });
        if (url.includes('/api/admin/logistics/shipments')) return jsonResponse(200, { rows: ROWS, total: ROWS.length });
        return jsonResponse(404, { message: 'not mocked: ' + url });
      }),
    );
    document.body.innerHTML = '<div id="root"></div>';
    root = createRoot(document.getElementById('root')!);
    await act(async () => {
      root!.render(<LogisticsOpsPage />);
    });
    for (let i = 0; i < 3; i++) {
      await act(async () => {
        await new Promise((r) => setTimeout(r, 0));
      });
    }

    const totals: Record<string, string> = {};
    document.body.querySelectorAll('a[href^="/dashboard/logistics/REF-"]').forEach((a) => {
      const card = a.closest('div.flex.flex-wrap.items-start.justify-between')!;
      totals[a.textContent!] = card.querySelector('p.tabular-nums')!.textContent!;
    });
    expect(totals).toEqual({
      'REF-1': 'BZ$1234.56',
      'REF-2': 'BZ$0.05',
      'REF-3': 'BZ$2500.00',
      'REF-4': 'BZ$0.00',
    });
  });
});
