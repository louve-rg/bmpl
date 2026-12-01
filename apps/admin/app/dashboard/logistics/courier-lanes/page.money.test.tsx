// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import CourierLanesPage from './page';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/**
 * Characterization ("oracle") test. This page does NOT use lib/money: it carries
 * its OWN local `money` (page.tsx:52) that already prints "BZ$" + two decimals.
 * Call site page.tsx:290 `{money(l.priceMinor)}` (+ duration / "both directions").
 * Also pinned (not a money() call, but a hard-coded currency near money): the
 * editable rate input default `(priceMinor/100).toFixed(2)` at page.tsx:~308.
 */

const base = {
  originDistrict: 'BELIZE',
  originCity: 'Belize City',
  destinationDistrict: 'CAYO',
  isActive: true,
  isTest: false,
  note: null,
};
const LANES = [
  { ...base, id: 'l1', destinationCity: 'San Ignacio', priceMinor: 123456, durationMinutes: 90 },
  { ...base, id: 'l2', destinationCity: 'Belmopan', priceMinor: 5, durationMinutes: 0 },
  { ...base, id: 'l3', destinationCity: 'Benque', priceMinor: 0, durationMinutes: 30 },
  { ...base, id: 'l4', destinationCity: 'Spanish Lookout', priceMinor: 250000, durationMinutes: 45 },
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

describe('courier lanes: price output (characterization)', () => {
  it('prints BZ$ price line per lane and the rate input default', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/api/me')) return jsonResponse(200, { adminPermissions: ['logistics.manage'] });
        if (url.includes('/api/admin/logistics/courier-lanes')) return jsonResponse(200, LANES);
        return jsonResponse(404, { message: 'not mocked: ' + url });
      }),
    );
    document.body.innerHTML = '<div id="root"></div>';
    root = createRoot(document.getElementById('root')!);
    await act(async () => {
      root!.render(<CourierLanesPage />);
    });
    for (let i = 0; i < 3; i++) {
      await act(async () => {
        await new Promise((r) => setTimeout(r, 0));
      });
    }

    const priceLines = Array.from(document.body.querySelectorAll('p'))
      .map((p) => p.textContent!)
      .filter((t) => t.includes('both directions'));
    expect(priceLines).toEqual([
      'BZ$1234.56 · about 90 min · both directions',
      'BZ$0.05 · both directions',
      'BZ$0.00 · about 30 min · both directions',
      'BZ$2500.00 · about 45 min · both directions',
    ]);

    const rates = Array.from(document.body.querySelectorAll<HTMLInputElement>('input[aria-label^="Rate for"]')).map(
      (i) => i.value,
    );
    expect(rates).toEqual(['1234.56', '0.05', '0.00', '2500.00']);
  });
});
