// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FinancialActivationStatus } from './FinancialActivationStatus';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/**
 * WS2-WALLET-ACTIVATION: this is the only screen that lets an administrator
 * see whether real money can move. The normal state (realMoneyEnabled false,
 * nothing in the current backend can ever set it true) must read as "real
 * money is off and here is the proof", never as a blank panel -- so the
 * first test here is exactly that empty/normal state, not an edge case.
 */

let root: Root | null = null;
let container: HTMLDivElement | null = null;

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

const OFF_STATE = {
  realMoneyEnabled: false,
  envKeyEnabled: false,
  effective: false,
  reason: null,
  updatedById: null,
  updatedAt: null,
  refusals24h: 0,
  lastRefusalAt: null,
};

function stubFetch(opts: {
  state?: Record<string, unknown>;
  adminPermissions?: string[];
  putImpl?: (body: unknown) => { status: number; body: unknown };
}) {
  const state = opts.state ?? OFF_STATE;
  const adminPermissions = opts.adminPermissions ?? [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/api/me')) return jsonResponse(200, { adminPermissions });
      if (url.includes('/api/admin/wallet/financial-activation')) {
        if (init?.method === 'PUT') {
          const body = init.body ? JSON.parse(String(init.body)) : {};
          const result = opts.putImpl ? opts.putImpl(body) : { status: 200, body: { ...state, realMoneyEnabled: false, reason: body.reason } };
          return jsonResponse(result.status, result.body);
        }
        return jsonResponse(200, state);
      }
      return jsonResponse(404, { message: 'not mocked: ' + url });
    }),
  );
}

async function mount() {
  document.body.innerHTML = '<div id="root"></div>';
  container = document.getElementById('root') as HTMLDivElement;
  root = createRoot(container);
  await act(async () => {
    root!.render(<FinancialActivationStatus />);
  });
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
}

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

function clickButton(text: string) {
  const btn = Array.from(document.body.querySelectorAll('button')).find((b) => b.textContent?.trim() === text);
  if (!btn) throw new Error(`no button with text "${text}"`);
  act(() => {
    btn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
}

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  document.body.innerHTML = '';
  root = null;
  container = null;
  vi.unstubAllGlobals();
});

describe('FinancialActivationStatus — the normal/empty state must read as proof, not a blank panel', () => {
  it('shows an unmistakable OFF badge and both keys, with no turn-off control and no turn-on control anywhere', async () => {
    stubFetch({ adminPermissions: ['wallet.lock'] });
    await mount();

    expect(document.body.textContent).toMatch(/REAL MONEY: OFF/);
    expect(document.body.textContent).not.toMatch(/REAL MONEY: ON/);
    expect(document.body.textContent).toMatch(/Database flag/);
    expect(document.body.textContent).toMatch(/Environment flag/);
    // Nothing to turn off -- realMoneyEnabled is false, so even a wallet.lock holder sees no control.
    expect(document.body.textContent).not.toMatch(/turn off real-money activation/i);
    // No "turn on" anything, ever, regardless of permission.
    expect(document.body.textContent).not.toMatch(/turn on/i);
  });

  it('shows a plain, honest link to the Audit Log that does not claim to be pre-filtered', async () => {
    stubFetch({ state: { ...OFF_STATE, refusals24h: 3, lastRefusalAt: '2026-11-28T12:00:00.000Z' } });
    await mount();

    expect(document.body.textContent).toContain('3');
    const link = Array.from(document.body.querySelectorAll('a')).find((a) => a.textContent?.includes('Audit Log'));
    expect(link?.getAttribute('href')).toBe('/dashboard/audit');
  });

  it('a read failure renders the server message, not a blank card', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/api/me')) return jsonResponse(200, { adminPermissions: [] });
        if (url.includes('/api/admin/wallet/financial-activation')) return jsonResponse(403, { message: 'You do not have permission to view this.' });
        return jsonResponse(404, {});
      }),
    );
    await mount();

    expect(document.body.textContent).toContain('You do not have permission to view this.');
  });
});

describe('FinancialActivationStatus — the turn-off control (wallet.lock only, reason required)', () => {
  it('shows the turn-off control only when realMoneyEnabled is true AND the reader holds wallet.lock', async () => {
    stubFetch({ state: { ...OFF_STATE, realMoneyEnabled: true, envKeyEnabled: true, effective: true }, adminPermissions: ['wallet.lock'] });
    await mount();

    expect(document.body.textContent).toMatch(/REAL MONEY: ON/);
    expect(document.body.textContent).toMatch(/turn off real-money activation/i);
  });

  it('hides the turn-off control from a reader without wallet.lock, even when real money is on', async () => {
    stubFetch({ state: { ...OFF_STATE, realMoneyEnabled: true, envKeyEnabled: true, effective: true }, adminPermissions: [] });
    await mount();

    expect(document.body.textContent).toMatch(/REAL MONEY: ON/);
    expect(document.body.textContent).not.toMatch(/turn off real-money activation/i);
  });

  it('disables the confirm button until a reason of at least 3 characters is entered', async () => {
    stubFetch({ state: { ...OFF_STATE, realMoneyEnabled: true, envKeyEnabled: true, effective: true }, adminPermissions: ['wallet.lock'] });
    await mount();

    const button = Array.from(document.body.querySelectorAll('button')).find((b) => /turn off real-money activation/i.test(b.textContent ?? '')) as HTMLButtonElement;
    expect(button.disabled).toBe(true);

    const input = document.getElementById('fa-reason') as HTMLInputElement;
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!;
    act(() => {
      setter.call(input, 'ab');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(button.disabled).toBe(true);

    act(() => {
      setter.call(input, 'abc');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(button.disabled).toBe(false);
  });

  it('turning it off posts { enabled: false, reason } and refreshes to the new OFF state', async () => {
    stubFetch({
      state: { ...OFF_STATE, realMoneyEnabled: true, envKeyEnabled: true, effective: true },
      adminPermissions: ['wallet.lock'],
      putImpl: (body) => {
        expect(body).toEqual({ enabled: false, reason: 'incident review' });
        return { status: 200, body: { ...OFF_STATE, reason: 'incident review', updatedById: 'user_1', updatedAt: '2026-11-28T13:00:00.000Z' } };
      },
    });
    await mount();

    const input = document.getElementById('fa-reason') as HTMLInputElement;
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!;
    act(() => {
      setter.call(input, 'incident review');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });

    clickButton('Confirm: turn off real-money activation');
    await flush();

    expect(document.body.textContent).toMatch(/REAL MONEY: OFF/);
    expect(document.body.textContent).toContain('incident review');
    // The turn-off control itself must disappear once realMoneyEnabled is false again.
    expect(document.body.textContent).not.toMatch(/turn off real-money activation/i);
  });

  it('a refused turn-off (400) renders the server message and leaves the state as it was', async () => {
    stubFetch({
      state: { ...OFF_STATE, realMoneyEnabled: true, envKeyEnabled: true, effective: true },
      adminPermissions: ['wallet.lock'],
      putImpl: () => ({ status: 400, body: { message: 'Reason must be between 3 and 500 characters.' } }),
    });
    await mount();

    const input = document.getElementById('fa-reason') as HTMLInputElement;
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!;
    act(() => {
      setter.call(input, 'incident review');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });

    clickButton('Confirm: turn off real-money activation');
    await flush();

    expect(document.body.textContent).toContain('Reason must be between 3 and 500 characters.');
    expect(document.body.textContent).toMatch(/REAL MONEY: ON/);
  });
});
