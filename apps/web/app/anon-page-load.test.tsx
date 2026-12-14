// @vitest-environment jsdom
/**
 * MDF-1038 + MDF-1042 (root cause + the symptom that survives it): an
 * anonymous visitor to the live home page must see neither a false
 * "Your session expired" banner nor the ten guaranteed-401 requests that
 * used to cause it. This mounts the real Header (which renders the real
 * CartButton and SavedNavButton, unmocked), the real ForYou recommendations
 * island and the real SessionExpiredBanner together -- the actual
 * composition a visitor's browser runs on first paint -- against a fetch
 * mock standing in for the API, with no cookies at all (a genuinely cold,
 * anonymous visit).
 */
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  usePathname: () => '/',
}));

import { Header } from '../components/landing/Header';
import { SessionExpiredBanner } from '../components/SessionExpiredBanner';
import { ForYou } from '../components/discovery/ForYou';

function AnonHome() {
  return (
    <>
      <Header />
      <ForYou />
      <SessionExpiredBanner />
    </>
  );
}

// The exact four nav-level endpoints MDF-1042 found firing unconditionally
// on every anonymous page load (the fifth, /me, is a deliberate exception --
// see the assertion below for why).
const GATED = ['/api/cart', '/api/saved/count', '/api/saved/ids', '/api/recommendations/for-you'];

let root: Root | null = null;
let container: HTMLDivElement | null = null;

function clearCookies() {
  document.cookie.split('; ').forEach((entry) => {
    const name = entry.split('=')[0];
    if (name) document.cookie = `${name}=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/`;
  });
}

beforeEach(() => {
  clearCookies();
  window.matchMedia = vi.fn(() => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  })) as unknown as typeof window.matchMedia;
});

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  document.body.innerHTML = '';
  clearCookies();
  vi.unstubAllGlobals();
  root = null;
  container = null;
});

describe('anonymous page load', () => {
  it('makes no gated nav-level call, calls /me exactly once, and shows no session-expired banner', async () => {
    const calls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const path = String(input);
        calls.push(path);
        if (GATED.some((g) => path.startsWith(g))) {
          throw new Error(`gated endpoint ${path} was called by an anonymous visitor (MDF-1042 regression)`);
        }
        if (path === '/api/auth/refresh') {
          return new Response(JSON.stringify({ message: 'No refresh token provided.' }), {
            status: 401,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (path === '/api/me') {
          return new Response(JSON.stringify({ message: 'Unauthorized' }), {
            status: 401,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        throw new Error(`unexpected fetch to ${path}`);
      }),
    );

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(<AnonHome />);
    });
    // Flush the /me call, its one silent refresh retry, and the catch that
    // resolves the signed-out view -- all microtasks, no timers.
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    GATED.forEach((g) => {
      expect(calls.some((p) => p.startsWith(g))).toBe(false);
    });

    // /me is the one deliberate exception to the gate (god's ruling, board
    // card MDF-1042): a wrong guess there would wrongly sign out a real
    // logged-in user platform-wide on every page, via Header's account menu
    // -- a worse, cousin defect of the one this whole fix removes. It fires
    // once, and its own one silent refresh retry is the unavoidable cost of
    // that one call, not a regression.
    expect(calls.filter((p) => p === '/api/me')).toHaveLength(1);
    expect(calls.filter((p) => p === '/api/auth/refresh')).toHaveLength(1);
    expect(calls).toHaveLength(2);

    // MDF-1038: no false "session expired" banner for a visitor who never had one.
    expect(container!.querySelector('[role="alert"]')).toBeNull();
    expect(container!.textContent).not.toContain('Your session expired');
  });
});
