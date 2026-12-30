// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock('next/navigation', () => ({ useParams: () => ({ id: 'hub_1' }) }));
const { default: HubCustodyPage } = await import('./page');

let root: Root | null = null;
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const at = '2026-12-01T12:00:00.000Z';

const held = (reference: string) => ({ shipmentId: reference, hubId: 'hub_1', reference, parcel: '1 parcel', heldSince: at, isTest: false });
const event = (id: string, over: Record<string, unknown> = {}) => ({
  id, shipmentId: id, reference: `BML-${id}`, parcel: '1 parcel', isTest: false, legId: null,
  fromHolder: 'DRIVER', toHolder: 'HUB', verification: 'VERIFIED', actorName: 'Ana Tut', note: null, occurredAt: at, ...over,
});

async function mount(answer: (url: URL) => Response) {
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => answer(new URL(String(input), 'http://x'))));
  document.body.innerHTML = '<div id="root"></div>';
  root = createRoot(document.getElementById('root')!);
  await act(async () => { root!.render(<HubCustodyPage />); });
  await settle();
}
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });
const text = () => document.body.textContent ?? '';
const button = (label: string) => Array.from(document.querySelectorAll('button')).find((b) => b.textContent?.trim() === label);

const api = (items: unknown[], history: (cursor: string | null) => unknown, hasMore = false) => (url: URL) => {
  if (url.pathname.endsWith('/custody/history')) return json(200, history(url.searchParams.get('cursor')));
  if (url.pathname.endsWith('/hubs/hub_1/custody')) return json(200, { items, hasMore });
  if (url.pathname.endsWith('/logistics/hubs')) return json(200, [{ id: 'hub_1', code: 'SPR', name: 'San Pedro Airstrip' }]);
  return json(404, { message: 'not mocked' });
};

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

describe('terminal custody', () => {
  it('lists what the terminal is holding, linked to each shipment', async () => {
    await mount(api([held('BML-AAA')], () => ({ items: [], nextCursor: null })));
    expect(text()).toContain('San Pedro Airstrip');
    expect(document.querySelector('a[href="/dashboard/logistics/BML-AAA"]')).not.toBeNull();
    expect(text()).not.toContain('Only the first');
  });

  it('says so when the held list is cut off', async () => {
    await mount(api([held('BML-AAA')], () => ({ items: [], nextCursor: null }), true));
    expect(text()).toContain('Only the first 200');
  });

  it('pages back through history with the cursor the API gave', async () => {
    await mount(api([], (cursor) => (cursor === 'c 1' ? { items: [event('OLD')], nextCursor: null } : { items: [event('NEW')], nextCursor: 'c 1' })));
    expect(text()).not.toContain('BML-OLD');
    await act(async () => { button('Load older')!.click(); });
    await settle();
    expect(text()).toContain('BML-NEW');
    expect(text()).toContain('BML-OLD');
    expect(button('Load older')).toBeUndefined();
  });

  it('marks a handover that was overridden rather than verified', async () => {
    await mount(api([], () => ({ items: [event('A', { verification: 'OVERRIDDEN', note: 'code locked' })], nextCursor: null })));
    expect(text()).toContain('Overridden');
    expect(text()).toContain('code locked');
  });

  it('does not report an empty terminal when the read is refused', async () => {
    await mount(() => json(403, { message: 'Missing permission logistics.read' }));
    expect(text()).toContain('Missing permission logistics.read');
    expect(text()).not.toContain('Nothing is being held');
    expect(text()).not.toContain('No handovers recorded');
  });
});
