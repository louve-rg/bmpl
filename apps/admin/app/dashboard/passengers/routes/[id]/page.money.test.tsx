// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/**
 * Characterization ("oracle") test. Call site page.tsx:293 (read-only branch,
 * i.e. a viewer WITHOUT passengers.moderate):
 *   `BZ${moneyOrDash(route.baseFareMinor)}`
 * The leading "BZ" is hard-coded text concatenated in front of the formatter's
 * output, so it only reads "BZ$12.50" because money() currently emits a "$".
 * Any change of the shared formatter to emit its own currency prefix would turn
 * this into "BZBZ$..." or "BZUS$...". The editor branch (moderator) prints no
 * money() text: it shows minorToFareInput() in an input labelled "Fare, BZ$".
 */

vi.mock('next/navigation', () => ({
  useParams: () => ({ id: 'route_1' }),
  useRouter: () => ({ push: vi.fn() }),
}));

const { default: RouteDetailPage } = await import('./page');

const ROUTE = {
  id: 'route_1',
  name: 'Fixture service',
  description: null,
  originDistrict: 'CAYO',
  originCity: 'Origin Town',
  destinationDistrict: 'BELIZE',
  destinationCity: 'Destination Town',
  scheduleNote: null,
  durationMinutes: null,
  baseFareMinor: 123456,
  isActive: true,
  isTest: false,
  stops: [],
  provider: { id: 'prov_1', businessName: 'Fixture Operator' },
};

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

let root: Root | null = null;

async function mount(route: unknown, perms: string[]) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url.includes('/api/me')) return json(200, { adminPermissions: perms });
      if (method === 'GET' && url.includes('/admin/passengers/routes/route_1')) return json(200, route);
      if (method === 'GET' && url.includes('/admin/passengers/trips')) return json(200, []);
      return json(404, { message: 'not mocked: ' + url });
    }),
  );
  document.body.innerHTML = '<div id="root"></div>';
  root = createRoot(document.getElementById('root')!);
  await act(async () => {
    root!.render(<RouteDetailPage />);
  });
  await act(async () => {
    await new Promise((r) => setTimeout(r, 10));
  });
}

function fareCell(): string {
  const dt = Array.from(document.body.querySelectorAll('dt')).find((d) => d.textContent === 'Fare');
  expect(dt).toBeTruthy();
  return dt!.nextElementSibling!.textContent!;
}

afterEach(() => {
  act(() => root?.unmount());
  document.body.innerHTML = '';
  root = null;
  vi.unstubAllGlobals();
});

describe('passenger route detail: Fare output (characterization)', () => {
  it('read-only viewer: fare is "BZ" + formatter output', async () => {
    await mount(ROUTE, ['passengers.read']);
    expect(fareCell()).toBe('BZ$1234.56');
  });

  it('small fare', async () => {
    await mount({ ...ROUTE, baseFareMinor: 5 }, ['passengers.read']);
    expect(fareCell()).toBe('BZ$0.05');
  });

  it('250000 fare', async () => {
    await mount({ ...ROUTE, baseFareMinor: 250000 }, []);
    expect(fareCell()).toBe('BZ$2500.00');
  });

  it('zero and null fare never reach the formatter: "not configured" text', async () => {
    await mount({ ...ROUTE, baseFareMinor: 0 }, []);
    expect(fareCell()).toBe('Not configured — departures cannot be booked');
    act(() => root?.unmount());
    await mount({ ...ROUTE, baseFareMinor: null }, []);
    expect(fareCell()).toBe('Not configured — departures cannot be booked');
  });

  it('moderator sees the editor: fare input shows dollars with no money() text', async () => {
    await mount(ROUTE, ['passengers.moderate']);
    expect((document.getElementById('route-fare') as HTMLInputElement).value).toBe('1234.56');
    expect(document.body.textContent).toContain('Fare, BZ$ (optional)');
    expect(document.body.textContent).not.toContain('BZ$1234.56');
  });
});
