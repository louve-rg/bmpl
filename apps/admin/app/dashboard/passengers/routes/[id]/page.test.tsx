// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/**
 * The route authoring screen. The load-bearing claim is PUT-replaces: the
 * stops editor must start from the STORED stops and send the whole list back,
 * or a one-field edit silently deletes the rest. Fixtures are structural
 * placeholders, not Belize geography.
 */

vi.mock('next/navigation', () => ({
  useParams: () => ({ id: 'route_1' }),
  useRouter: () => ({ push: vi.fn() }),
}));

const { default: RouteDetailPage } = await import('./page');

const STOP_A = { id: 's1', sequence: 1, district: 'CAYO', city: 'Stop One', name: 'First', latitude: null, longitude: null };
const STOP_B = { id: 's2', sequence: 2, district: 'BELIZE', city: 'Stop Two', name: null, latitude: null, longitude: null };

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
  baseFareMinor: null,
  isActive: true,
  isTest: false,
  stops: [STOP_A, STOP_B],
  provider: { id: 'prov_1', businessName: 'Fixture Operator' },
};

const trip = (over: Record<string, unknown> = {}) => ({
  id: 'trip_1',
  reference: 'TRP-1',
  status: 'SCHEDULED',
  isTest: false,
  scheduledDepartureAt: new Date(Date.now() + 86_400_000).toISOString(),
  scheduledArrivalAt: null,
  cancelledAt: null,
  cancellationReason: null,
  driverName: null,
  seatCapacity: null,
  ...over,
});

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

interface Calls {
  method: string;
  url: string;
  body: unknown;
}

function stub(opts: { perms: string[]; trips?: unknown[] | 'error'; routeStatus?: number; writes?: Record<string, Response> }) {
  const calls: Calls[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      calls.push({ method, url, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      if (url.includes('/api/me')) return json(200, { adminPermissions: opts.perms });
      if (method === 'GET' && url.includes('/admin/passengers/routes/route_1')) {
        return opts.routeStatus && opts.routeStatus !== 200 ? json(opts.routeStatus, { message: 'Route not found.' }) : json(200, ROUTE);
      }
      if (method === 'GET' && url.includes('/admin/passengers/trips')) {
        return opts.trips === 'error' ? json(500, { message: 'Trips are down.' }) : json(200, opts.trips ?? []);
      }
      const key = `${method} ${url.replace(/^.*\/api/, '')}`;
      if (opts.writes?.[key]) return opts.writes[key]!;
      if (method !== 'GET') return json(200, {});
      return json(404, { message: 'not mocked: ' + url });
    }),
  );
  return calls;
}

let root: Root | null = null;
let container: HTMLDivElement | null = null;

async function mount() {
  document.body.innerHTML = '<div id="root"></div>';
  container = document.getElementById('root') as HTMLDivElement;
  root = createRoot(container);
  await act(async () => {
    root!.render(<RouteDetailPage />);
  });
  await act(async () => {
    await new Promise((r) => setTimeout(r, 10));
  });
}

const buttons = () => Array.from(document.body.querySelectorAll('button'));
const byText = (t: string) => buttons().find((b) => b.textContent?.trim() === t);
const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 10)); });

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  document.body.innerHTML = '';
  root = null;
  container = null;
  vi.unstubAllGlobals();
});

describe('route authoring screen', () => {
  it('shows a loading state, then the route', async () => {
    // Hold the route request open to observe the loading state, then release it.
    let release!: (r: Response) => void;
    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/api/me')) return Promise.resolve(json(200, { adminPermissions: [] }));
        if (url.includes('/admin/passengers/trips')) return Promise.resolve(json(200, []));
        return new Promise<Response>((res) => {
          release = res;
        });
      }),
    );
    document.body.innerHTML = '<div id="root"></div>';
    root = createRoot(document.getElementById('root')!);
    await act(async () => {
      root!.render(<RouteDetailPage />);
    });
    expect(document.body.textContent).toMatch(/Loading route/);
    await act(async () => {
      release(json(200, ROUTE));
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(document.body.textContent).toMatch(/Fixture service/);
  });

  it('shows an error state with a retry when the route cannot be loaded', async () => {
    stub({ perms: ['passengers.read'], routeStatus: 404 });
    await mount();
    expect(document.body.textContent).toMatch(/Route not found\./);
    expect(byText('Try again')).toBeTruthy();
  });

  it('PUT stops sends the WHOLE stored list, in order, after a single edit', async () => {
    const calls = stub({ perms: ['passengers.moderate'] });
    await mount();

    // The editor opened on the two stored stops (not empty).
    const cities = Array.from(document.querySelectorAll<HTMLInputElement>('input[id^="stop-"][id$="-city"]')).map((i) => i.value);
    expect(cities).toEqual(['Stop One', 'Stop Two']);

    // Move stop 2 up, then save: the full list goes out, reordered.
    await act(async () => {
      document.querySelector<HTMLButtonElement>('button[aria-label="Move stop 2 up"]')!.click();
    });
    await act(async () => {
      byText('Save stops')!.click();
    });
    await flush();

    const put = calls.find((c) => c.method === 'PUT');
    expect(put?.url).toMatch(/\/admin\/passengers\/routes\/route_1\/stops$/);
    expect(put?.body).toEqual([
      { district: 'BELIZE', city: 'Stop Two' },
      { district: 'CAYO', city: 'Stop One', name: 'First' },
    ]);
  });

  it('removing the last stop sends an empty list (a deliberate replace)', async () => {
    const calls = stub({ perms: ['passengers.moderate'] });
    await mount();
    await act(async () => {
      document.querySelector<HTMLButtonElement>('button[aria-label="Remove stop 2"]')!.click();
    });
    await act(async () => {
      document.querySelector<HTMLButtonElement>('button[aria-label="Remove stop 1"]')!.click();
    });
    expect(document.body.textContent).toMatch(/No intermediate stops/);
    await act(async () => {
      byText('Save stops')!.click();
    });
    await flush();
    expect(calls.find((c) => c.method === 'PUT')?.body).toEqual([]);
  });

  it('a stop with no town is refused client-side and nothing is sent', async () => {
    const calls = stub({ perms: ['passengers.moderate'] });
    await mount();
    const city = document.querySelector<HTMLInputElement>('#stop-0-city')!;
    await act(async () => {
      const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      set.call(city, '');
      city.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      byText('Save stops')!.click();
    });
    expect(document.body.textContent).toMatch(/Every stop names its town/);
    expect(calls.some((c) => c.method === 'PUT')).toBe(false);
  });

  it('a server refusal is shown verbatim', async () => {
    stub({
      perms: ['passengers.moderate'],
      writes: { 'PUT /admin/passengers/routes/route_1/stops': json(400, { message: 'Departures have been published on this route.' }) },
    });
    await mount();
    await act(async () => {
      byText('Save stops')!.click();
    });
    await flush();
    expect(document.body.textContent).toMatch(/Departures have been published on this route\./);
  });

  it('a route with departures says it is frozen and locks endpoints and stops', async () => {
    stub({ perms: ['passengers.moderate'], trips: [trip()] });
    await mount();
    expect(document.body.textContent).toMatch(/can\s*no longer change/);
    expect(document.querySelector<HTMLSelectElement>('#route-origin-district')!.disabled).toBe(true);
    expect(document.querySelector<HTMLInputElement>('#route-origin-city')!.disabled).toBe(true);
    expect(byText('Save stops')).toBeUndefined();
    // Fare stays editable after departures exist (server rule).
    expect(document.querySelector<HTMLInputElement>('#route-fare')!.disabled).toBe(false);
  });

  it('a passengers.read-only viewer sees no write control at all', async () => {
    stub({ perms: ['passengers.read'], trips: [trip()] });
    await mount();
    const texts = buttons().map((b) => b.textContent?.trim());
    for (const t of ['Save changes', 'Save stops', 'Publish departure', 'Cancel departure', 'Deactivate route']) {
      expect(texts).not.toContain(t);
    }
    expect(document.body.textContent).toMatch(/Stop One/);
    expect(document.body.textContent).toMatch(/TRP-1/);
  });

  it('empty departures state says what to do next', async () => {
    stub({ perms: ['passengers.moderate'], trips: [] });
    await mount();
    expect(document.body.textContent).toMatch(/No departures yet/);
    expect(document.body.textContent).toMatch(/Publish a departure/);
  });

  it('a failed departures load is its own error with a retry, and does not hide the route', async () => {
    stub({ perms: ['passengers.moderate'], trips: 'error' });
    await mount();
    expect(document.body.textContent).toMatch(/Trips are down\./);
    expect(document.body.textContent).toMatch(/Fixture service/);
  });

  it('publish departure refuses a missing time client-side, then posts routeId + instants', async () => {
    const calls = stub({ perms: ['passengers.moderate'], trips: [] });
    await mount();
    await act(async () => {
      byText('Publish departure')!.click();
    });
    expect(document.body.textContent).toMatch(/Choose a departure date and time/);
    expect(calls.some((c) => c.method === 'POST')).toBe(false);

    const d = new Date(Date.now() + 2 * 86_400_000);
    const p = (n: number) => String(n).padStart(2, '0');
    const local = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
    const input = document.querySelector<HTMLInputElement>('#trip-departure')!;
    await act(async () => {
      const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      set.call(input, local);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      byText('Publish departure')!.click();
    });
    await flush();
    const post = calls.find((c) => c.method === 'POST');
    expect(post?.url).toMatch(/\/admin\/passengers\/trips$/);
    expect((post?.body as { routeId: string }).routeId).toBe('route_1');
    expect(String((post?.body as { scheduledDepartureAt: string }).scheduledDepartureAt)).toMatch(/Z$/);
  });

  it('cancel departure: only a not-begun departure offers it; confirming posts the reason', async () => {
    const calls = stub({
      perms: ['passengers.moderate'],
      trips: [trip(), trip({ id: 'trip_2', reference: 'TRP-2', status: 'IN_PROGRESS' }), trip({ id: 'trip_3', reference: 'TRP-3', status: 'CANCELLED' })],
    });
    await mount();
    const cancelButtons = buttons().filter((b) => b.textContent?.trim() === 'Cancel departure');
    expect(cancelButtons).toHaveLength(1);

    await act(async () => {
      cancelButtons[0]!.click();
    });
    const dialog = document.querySelector('[role="alertdialog"]')!;
    expect(dialog.textContent).toMatch(/cancelled with it/);
    const reason = dialog.querySelector<HTMLTextAreaElement>('textarea')!;
    await act(async () => {
      const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
      set.call(reason, 'Vehicle unavailable');
      reason.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      Array.from(dialog.querySelectorAll('button')).find((b) => b.textContent?.trim() === 'Cancel departure')!.click();
    });
    await flush();
    const post = calls.find((c) => c.method === 'POST');
    expect(post?.url).toMatch(/\/admin\/passengers\/trips\/trip_1\/cancel$/);
    expect(post?.body).toEqual({ reason: 'Vehicle unavailable' });
  });

  it('cancel departure: dismissing with "Keep departure" never posts', async () => {
    const calls = stub({ perms: ['passengers.moderate'], trips: [trip()] });
    await mount();
    const cancelButtons = buttons().filter((b) => b.textContent?.trim() === 'Cancel departure');
    await act(async () => {
      cancelButtons[0]!.click();
    });
    const dialog = document.querySelector('[role="alertdialog"]')!;
    await act(async () => {
      Array.from(dialog.querySelectorAll('button')).find((b) => b.textContent?.trim() === 'Keep departure')!.click();
    });
    await flush();

    expect(calls.find((c) => c.method === 'POST')).toBeUndefined();
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
  });
});
