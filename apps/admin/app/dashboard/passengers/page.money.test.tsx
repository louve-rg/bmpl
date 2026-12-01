// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import PassengersPage from './page';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/**
 * CHARACTERIZATION ("oracle") test: pins the Routes-tab fare line TODAY.
 * RouteRow.baseFareMinor carries NO currency; page.tsx:661 prints "Fare BZ$" + two decimals, and
 * only when baseFareMinor > 0 (null / 0 print the "No fare configured" warning instead).
 */

const route = (id: string, baseFareMinor: number | null) => ({
  id,
  name: `Route ${id}`,
  description: null,
  originDistrict: 'CAYO',
  originCity: 'San Ignacio',
  destinationDistrict: 'BELIZE',
  destinationCity: 'Belize City',
  scheduleNote: null,
  durationMinutes: null,
  baseFareMinor,
  isActive: true,
  isTest: false,
});
const ROUTES = [route('r1', 123456), route('r2', 5), route('r3', 0), route('r4', null), route('r5', 250000)];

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

describe('passengers routes tab fare (characterization)', () => {
  it('prints "Fare BZ$x.xx" for positive fares; 0/null print the unconfigured warning', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/api/me')) return jsonResponse(200, { adminPermissions: ['passengers.read'] });
        if (url.includes('/api/admin/passengers/routes')) return jsonResponse(200, ROUTES);
        return jsonResponse(200, []);
      }),
    );
    document.body.innerHTML = '<div id="root"></div>';
    root = createRoot(document.getElementById('root')!);
    await act(async () => {
      root!.render(<PassengersPage />);
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    const tab = Array.from(document.body.querySelectorAll('button')).find((b) => b.textContent?.trim() === 'Routes')!;
    await act(async () => {
      tab.click();
    });
    for (let i = 0; i < 3; i++) {
      await act(async () => {
        await new Promise((r) => setTimeout(r, 0));
      });
    }

    const lines = Array.from(document.body.querySelectorAll('p'))
      .map((p) => p.textContent!)
      .filter((t) => t.startsWith('Fare ') || t.startsWith('No fare configured'));
    const unconfigured = 'No fare configured — departures on this route cannot be booked until one is set.';
    expect(lines).toEqual(['Fare BZ$1234.56', 'Fare BZ$0.05', unconfigured, unconfigured, 'Fare BZ$2500.00']);
  });
});
