// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/**
 * CHARACTERIZATION ("oracle") test: pins the shipment header total TODAY.
 * Shipment.quotedTotalMinor carries NO currency; page.tsx:466 prints a BARE "$" + two decimals.
 */

vi.mock('next/navigation', () => ({
  useParams: () => ({ reference: 'SHP-1001' }),
}));
vi.mock('leaflet', () => ({ default: {} }));
vi.mock('leaflet/dist/leaflet.css', () => ({}));

const { default: ShipmentOpsPage } = await import('./page');

const shipment = (quotedTotalMinor: number) => ({
  id: 'ship_1',
  reference: 'SHP-1001',
  serviceLabel: 'Door to door',
  status: 'AWAITING_COLLECTION',
  statusLabel: 'Awaiting collection',
  isTest: false,
  endsAtHub: true,
  quotedTotalMinor,
  explanation: null,
  exceptionReason: null,
  cancelledAt: null,
  origin: { name: 'Belize City', address: null, city: 'Belize City', district: 'BELIZE' },
  destination: { name: 'San Pedro Airstrip', address: null, city: 'San Pedro', district: 'BELIZE' },
  legs: [],
  custody: [],
});

let root: Root | null = null;

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

async function mountWith(quotedTotalMinor: number) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/api/me')) return jsonResponse(200, { adminPermissions: ['logistics.read'] });
      if (url.includes('/api/admin/logistics/shipments/SHP-1001')) return jsonResponse(200, shipment(quotedTotalMinor));
      if (url.includes('/api/admin/logistics/providers')) return jsonResponse(200, []);
      return jsonResponse(404, { message: 'not mocked: ' + url });
    }),
  );
  document.body.innerHTML = '<div id="root"></div>';
  root = createRoot(document.getElementById('root')!);
  await act(async () => {
    root!.render(<ShipmentOpsPage />);
  });
  for (let i = 0; i < 3; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
}

function totalText(): string | undefined {
  return document.body.querySelector('p.text-lg.font-bold.tabular-nums')?.textContent?.trim();
}

afterEach(() => {
  act(() => root?.unmount());
  document.body.innerHTML = '';
  root = null;
  vi.unstubAllGlobals();
});

describe('shipment ops quotedTotalMinor (characterization)', () => {
  it.each([
    [123456, 'BZ$1234.56'],
    [5, 'BZ$0.05'],
    [0, 'BZ$0.00'],
    [250000, 'BZ$2500.00'],
  ])('quotedTotalMinor %i prints %s (bare $)', async (minor, expected) => {
    await mountWith(minor);
    expect(totalText()).toBe(expected);
  });
});
