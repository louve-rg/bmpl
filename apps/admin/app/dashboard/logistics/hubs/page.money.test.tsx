// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import HubsPage from './page';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/**
 * CHARACTERIZATION ("oracle") test: pins what the hubs console prints for the courier rate TODAY.
 * Hub.courierFeeMinor carries NO currency; the page hard-codes "BZ$":
 *   page.tsx:295 input defaultValue (courierFeeMinor/100).toFixed(2)   (manager; label "Courier rate (BZ$)")
 *   page.tsx:311 read-only text `BZ${(courierFeeMinor/100).toFixed(2)}` (reader)
 */

const hub = (id: string, code: string, courierFeeMinor: number) => ({
  id,
  code,
  name: `Hub ${code}`,
  type: 'AIRSTRIP',
  district: 'BELIZE',
  city: 'San Pedro',
  addressLine1: null,
  addressLine2: null,
  latitude: null,
  longitude: null,
  modes: ['AIR'],
  instructions: null,
  contactName: null,
  contactPhone: null,
  courierFeeMinor,
  isActive: true,
  isTest: false,
});
const HUBS = [hub('h1', 'AAA', 123456), hub('h2', 'BBB', 5), hub('h3', 'CCC', 0), hub('h4', 'DDD', 250000)];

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
      if (url.includes('/api/admin/logistics/hubs')) return jsonResponse(200, HUBS);
      return jsonResponse(404, { message: 'not mocked: ' + url });
    }),
  );
  document.body.innerHTML = '<div id="root"></div>';
  root = createRoot(document.getElementById('root')!);
  await act(async () => {
    root!.render(<HubsPage />);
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

describe('hubs courier rate (characterization)', () => {
  it('reader (logistics.read): "Courier rate BZ$x.xx" read-only text', async () => {
    await mount(['logistics.read']);
    const lines = Array.from(document.body.querySelectorAll('p'))
      .map((p) => p.textContent!)
      .filter((t) => t.startsWith('Courier rate'));
    expect(lines).toEqual(['Courier rate BZ$1234.56', 'Courier rate BZ$0.05', 'Courier rate BZ$0.00', 'Courier rate BZ$2500.00']);
  });

  it('manager (logistics.manage): input default is the bare number, label says BZ$', async () => {
    await mount(['logistics.manage']);
    const rates = Array.from(document.body.querySelectorAll<HTMLInputElement>('input[inputmode="decimal"]')).map((i) => i.value);
    expect(rates).toEqual(['1234.56', '0.05', '0.00', '2500.00']);
    expect(document.body.textContent).toContain('Courier rate (BZ$)');
    expect(document.body.textContent).not.toContain('Courier rate BZ$');
  });
});
