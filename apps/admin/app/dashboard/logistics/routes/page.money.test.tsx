// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import RoutesPage from './page';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/**
 * CHARACTERIZATION ("oracle") test: pins the logistics routes list price TODAY.
 * Route.priceMinor carries NO currency; page.tsx:283 prints a BARE "$" (no "BZ"), while the same
 * page's own form field is labelled "Price (BZ$) *" (page.tsx:242) - an in-page label mismatch.
 */

const hubRef = (id: string, name: string) => ({ id, code: id.toUpperCase(), name, modes: ['AIR'] });
const route = (id: string, priceMinor: number, carrierName: string | null, durationMinutes: number) => ({
  id,
  originHub: hubRef(`o${id}`, `Origin ${id}`),
  destinationHub: hubRef(`d${id}`, `Dest ${id}`),
  mode: 'AIR',
  carrierName,
  carrierPhone: null,
  scheduleNote: null,
  durationMinutes,
  priceMinor,
  isActive: true,
});
const ROUTES = [
  route('r1', 123456, 'Tropic Air', 25),
  route('r2', 5, 'Maya Air', 90),
  route('r3', 0, null, 60),
  route('r4', 250000, 'Sea Co', 105),
];

let root: Root | null = null;

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

async function mount(adminPermissions: string[]) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/api/me')) return jsonResponse(200, { adminPermissions });
      if (url.includes('/api/admin/logistics/routes')) return jsonResponse(200, ROUTES);
      if (url.includes('/api/admin/logistics/hubs')) return jsonResponse(200, []);
      return jsonResponse(404, { message: 'not mocked: ' + url });
    }),
  );
  document.body.innerHTML = '<div id="root"></div>';
  root = createRoot(document.getElementById('root')!);
  await act(async () => {
    root!.render(<RoutesPage />);
  });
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

describe('logistics routes price (characterization)', () => {
  it('prints "carrier · duration · $price" with a bare $ for every route', async () => {
    await mount(['logistics.read']);
    const lines = Array.from(document.body.querySelectorAll('p'))
      .map((p) => p.textContent!)
      .filter((t) => t.includes(' · '));
    expect(lines).toEqual([
      'Tropic Air · 25m · BZ$1234.56',
      'Maya Air · 1h 30m · BZ$0.05',
      'Carrier not named · 1h · BZ$0.00',
      'Sea Co · 1h 45m · BZ$2500.00',
    ]);
  });

  it('manager add-form labels the price field BZ$ (while the list above prints bare $)', async () => {
    await mount(['logistics.manage']);
    const text = document.body.textContent ?? '';
    const lines = Array.from(document.body.querySelectorAll('p'))
      .map((p) => p.textContent!)
      .filter((t) => t.includes(' · '));
    expect(lines[0]).toBe('Tropic Air · 25m · BZ$1234.56');
    expect(text).toContain('Price (BZ$) *');
  });
});
