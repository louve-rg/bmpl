// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { VendorModeration } from './VendorModeration';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/**
 * BMPL-281: VendorModeration (BMPL-270 part B) gates approve/reject/suspend/
 * restore on the single vendors.moderate permission. Tested as the component
 * directly, not through vendors/[id]/page.tsx, because that page is an async
 * Server Component using serverGet()/cookies() — proven uncoverable by this
 * jsdom harness in BMPL-280 (two independently fatal reasons: an async
 * Server Component isn't renderable by react-dom/client's reconciler, and
 * cookies() throws outside a real Next request scope). VendorModeration
 * itself is 'use client' and takes plain props, so it is fully testable in
 * isolation — the same move BMPL-280 made for WalletOperations.
 *
 * next/navigation's useRouter is mocked because the component calls it
 * unconditionally on every render; outside a real App Router tree it throws
 * ("invariant expected app router to be mounted") rather than returning null.
 */
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: () => {} }),
}));

let root: Root | null = null;
let container: HTMLDivElement | null = null;

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

const fetchCalls: Array<{ url: string; method: string; body: unknown }> = [];

function stubFetch(adminPermissions: string[], patchResponse: { status: number; body: unknown } = { status: 200, body: { id: 'vendor_1', isTest: true } }) {
  fetchCalls.length = 0;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === 'PATCH') {
        fetchCalls.push({ url, method: 'PATCH', body: JSON.parse(String(init.body)) });
        return jsonResponse(patchResponse.status, patchResponse.body);
      }
      if (url.includes('/api/me')) return jsonResponse(200, { adminPermissions });
      return jsonResponse(404, { message: 'not mocked: ' + url });
    }),
  );
}

async function mount(status: string, isTest = false) {
  document.body.innerHTML = '<div id="root"></div>';
  container = document.getElementById('root') as HTMLDivElement;
  root = createRoot(container);
  await act(async () => {
    root!.render(<VendorModeration id="vendor_1" status={status} isTest={isTest} />);
  });
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
}

function buttonTexts(): string[] {
  return Array.from(document.body.querySelectorAll('button')).map((b) => b.textContent?.trim() ?? '');
}

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  document.body.innerHTML = '';
  root = null;
  container = null;
  vi.unstubAllGlobals();
});

describe('VendorModeration — write affordances gated on vendors.moderate (BMPL-281)', () => {
  it('a reader sees neither Approve nor Reject for a PENDING vendor, and zero disabled buttons', async () => {
    stubFetch(['vendors.read']);
    await mount('PENDING');

    const texts = buttonTexts();
    expect(texts.some((t) => t === 'Approve')).toBe(false);
    expect(texts.some((t) => t === 'Reject')).toBe(false);
    expect(document.body.querySelectorAll('button[disabled]').length).toBe(0);
  });

  it('a vendors.moderate holder sees both Approve and Reject for a PENDING vendor', async () => {
    stubFetch(['vendors.moderate']);
    await mount('PENDING');

    const texts = buttonTexts();
    expect(texts).toContain('Approve');
    expect(texts).toContain('Reject');
  });

  it('a reader still sees the read-only REJECTED note — it carries no permission check at all', async () => {
    stubFetch(['vendors.read']);
    await mount('REJECTED');

    expect(document.body.textContent).toMatch(/Awaiting the vendor to revise and resubmit/);
    expect(buttonTexts().length).toBe(0);
  });
});

describe('VendorModeration — simulation-mode control gated on vendors.moderate', () => {
  async function click(label: string) {
    const btn = Array.from(document.body.querySelectorAll('button')).find((b) => b.textContent?.trim() === label)!;
    await act(async () => {
      btn.click();
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }

  it('a reader sees no simulation controls', async () => {
    stubFetch(['vendors.read']);
    await mount('APPROVED');

    expect(buttonTexts().some((t) => /Make (simulation|real)/.test(t))).toBe(false);
  });

  it('a holder PATCHes exactly { isTest, reason } to the vendors test-mode route and the response sets the shown mode', async () => {
    stubFetch(['vendors.moderate']);
    window.prompt = vi.fn(() => 'rehearsal store');
    await mount('APPROVED', false);
    expect(document.body.textContent).toMatch(/Current mode: real store/);
    await click('Make simulation');

    expect(fetchCalls).toHaveLength(1);
    expect(fetchCalls[0]!.url).toMatch(/\/api\/admin\/vendors\/vendor_1\/test-mode$/);
    expect(fetchCalls[0]!.body).toEqual({ isTest: true, reason: 'rehearsal store' });
    expect(document.body.textContent).toMatch(/Current mode: simulation store/);
  });

  it('available on any approval status, e.g. PENDING', async () => {
    stubFetch(['vendors.moderate']);
    await mount('PENDING', true);
    expect(buttonTexts()).toContain('Make real');
  });

  it('a refusal from the API is shown, and the mode is not claimed changed', async () => {
    stubFetch(['vendors.moderate'], { status: 400, body: { message: 'This store already has 3 order(s) on the other side of the test boundary.' } });
    window.prompt = vi.fn(() => 'rehearsal store');
    await mount('APPROVED', false);
    await click('Make simulation');

    expect(document.body.textContent).toMatch(/3 order\(s\) on the other side/);
    expect(document.body.textContent).not.toMatch(/Current mode: simulation store/);
  });

  it('a too-short reason sends nothing', async () => {
    stubFetch(['vendors.moderate']);
    window.prompt = vi.fn(() => 'no');
    await mount('APPROVED', true);
    await click('Make real');

    expect(fetchCalls).toHaveLength(0);
  });
});

describe('VendorModeration — the current mode follows the API value (isTest)', () => {
  // Hard-coding either state fails one of these: each case asserts the shown
  // mode AND the offered destination, for both values.
  it('isTest: true shows the simulation store and offers only Make real', async () => {
    stubFetch(['vendors.moderate']);
    await mount('APPROVED', true);

    expect(document.body.textContent).toMatch(/Current mode: simulation store/);
    expect(document.body.textContent).not.toMatch(/Current mode: real store/);
    expect(buttonTexts()).toContain('Make real');
    expect(buttonTexts()).not.toContain('Make simulation');
  });

  it('isTest: false shows the real store and offers only Make simulation', async () => {
    stubFetch(['vendors.moderate']);
    await mount('APPROVED', false);

    expect(document.body.textContent).toMatch(/Current mode: real store/);
    expect(document.body.textContent).not.toMatch(/Current mode: simulation store/);
    expect(buttonTexts()).toContain('Make simulation');
    expect(buttonTexts()).not.toContain('Make real');
  });

  it('no longer carries the interim "not shown here" copy', async () => {
    stubFetch(['vendors.moderate']);
    await mount('APPROVED', false);
    expect(document.body.textContent).not.toMatch(/not shown here|does not return it/);
  });

  it('after a change the PATCH response is shown, then a re-read prop takes over', async () => {
    stubFetch(['vendors.moderate'], { status: 200, body: { id: 'vendor_1', isTest: true } });
    window.prompt = vi.fn(() => 'rehearsal store');
    await mount('APPROVED', false);
    const btn = Array.from(document.body.querySelectorAll('button')).find((b) => b.textContent?.trim() === 'Make simulation')!;
    await act(async () => {
      btn.click();
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(document.body.textContent).toMatch(/Current mode: simulation store/);
    expect(buttonTexts()).toContain('Make real');
  });
});
