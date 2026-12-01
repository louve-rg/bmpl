// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const push = vi.fn();
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push }),
}));

const { default: NewRoutePage } = await import('./page');

const PROVIDER = { id: 'prov_1', businessName: 'Fixture Operator', city: null, isActive: true, isTest: false };

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

interface Call {
  method: string;
  url: string;
  body: unknown;
}

function stub(opts: { perms?: string[]; providers?: unknown[] | 'error' }) {
  const calls: Call[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      calls.push({ method, url, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      if (url.includes('/api/me')) return json(200, { adminPermissions: opts.perms ?? ['passengers.moderate'] });
      if (url.includes('/admin/passengers/providers')) {
        return opts.providers === 'error' ? json(500, { message: 'Operators are down.' }) : json(200, opts.providers ?? [PROVIDER]);
      }
      if (method === 'POST' && url.includes('/admin/passengers/routes')) return json(201, { id: 'route_new' });
      return json(404, { message: 'not mocked: ' + url });
    }),
  );
  return calls;
}

let root: Root | null = null;

async function mount() {
  document.body.innerHTML = '<div id="root"></div>';
  root = createRoot(document.getElementById('root')!);
  await act(async () => {
    root!.render(<NewRoutePage />);
  });
  await act(async () => {
    await new Promise((r) => setTimeout(r, 10));
  });
}

async function type(el: HTMLInputElement | HTMLSelectElement, value: string) {
  await act(async () => {
    const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value);
    el.dispatchEvent(new Event(el instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }));
  });
}

const byText = (t: string) => Array.from(document.body.querySelectorAll('button')).find((b) => b.textContent?.trim() === t);
const $ = <T extends Element>(sel: string) => document.querySelector<T>(sel)!;

afterEach(() => {
  act(() => root?.unmount());
  document.body.innerHTML = '';
  root = null;
  push.mockReset();
  vi.unstubAllGlobals();
});

describe('new route screen', () => {
  it('empty state when no operator is active', async () => {
    stub({ providers: [{ ...PROVIDER, isActive: false }] });
    await mount();
    expect(document.body.textContent).toMatch(/No active transport operators/);
  });

  it('error state with retry when operators cannot load', async () => {
    stub({ providers: 'error' });
    await mount();
    expect(document.body.textContent).toMatch(/Operators are down\./);
    expect(byText('Try again')).toBeTruthy();
  });

  it('a viewer without passengers.moderate is told so and gets no form', async () => {
    stub({ perms: ['passengers.read'] });
    await mount();
    expect(document.body.textContent).toMatch(/passengers\.moderate/);
    expect(byText('Create route')).toBeUndefined();
  });

  it('refuses an incomplete form client-side; a complete one posts and opens the new route', async () => {
    const calls = stub({});
    await mount();

    await act(async () => {
      byText('Create route')!.click();
    });
    expect(document.body.textContent).toMatch(/Choose the operator/);
    expect(calls.some((c) => c.method === 'POST')).toBe(false);

    await type($('#route-provider'), 'prov_1');
    await act(async () => {
      byText('Create route')!.click();
    });
    expect(document.body.textContent).toMatch(/Name the service/);
    expect(calls.some((c) => c.method === 'POST')).toBe(false);

    await type($('#route-name'), 'Fixture service');
    await type($('#route-origin-district'), 'CAYO');
    await type($('#route-origin-city'), 'Origin Town');
    await type($('#route-dest-district'), 'BELIZE');
    await type($('#route-dest-city'), 'Destination Town');
    await act(async () => {
      byText('Add stop')!.click();
    });
    await type($('#stop-0-district'), 'TOLEDO');
    await type($('#stop-0-city'), 'Middle Town');
    await act(async () => {
      byText('Create route')!.click();
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10));
    });

    const post = calls.find((c) => c.method === 'POST');
    expect(post?.url).toMatch(/\/admin\/passengers\/routes$/);
    expect(post?.body).toEqual({
      providerProfileId: 'prov_1',
      name: 'Fixture service',
      originDistrict: 'CAYO',
      originCity: 'Origin Town',
      destinationDistrict: 'BELIZE',
      destinationCity: 'Destination Town',
      stops: [{ district: 'TOLEDO', city: 'Middle Town' }],
    });
    expect(push).toHaveBeenCalledWith('/dashboard/passengers/routes/route_new');
  });

  it('no field is pre-filled with a default', async () => {
    stub({});
    await mount();
    for (const sel of ['#route-name', '#route-origin-city', '#route-dest-city', '#route-fare', '#route-duration']) {
      expect($<HTMLInputElement>(sel).value).toBe('');
    }
    expect($<HTMLSelectElement>('#route-origin-district').value).toBe('');
  });
});
