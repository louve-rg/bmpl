// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DocumentLink } from './DocumentLink';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/**
 * ADMIN-UNGATED-UI-FIX: this link previously rendered unconditionally with
 * no permission check AND no error handling at all — a reader lacking
 * documents.read got a silent failed click, indistinguishable from a broken
 * link. `canRead` is now a required prop (the caller derives it from /me),
 * and a refusal that happens anyway is shown as a message, not swallowed.
 */

let root: Root | null = null;
let container: HTMLDivElement | null = null;

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

const requested: string[] = [];

function stubFetch(result: 'ok' | 'forbidden') {
  requested.length = 0;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      requested.push(url);
      if (url.includes('/api/admin/documents/')) {
        return result === 'ok'
          ? jsonResponse(200, { url: 'https://signed.example/doc.pdf' })
          : jsonResponse(403, { message: 'You do not have the documents.read permission.' });
      }
      return jsonResponse(404, { message: 'not mocked: ' + url });
    }),
  );
}

async function mount(canRead: boolean) {
  document.body.innerHTML = '<div id="root"></div>';
  container = document.getElementById('root') as HTMLDivElement;
  root = createRoot(container);
  await act(async () => {
    root!.render(<DocumentLink documentId="doc_1" label="ID photo" canRead={canRead} />);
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

describe('DocumentLink — documents.read gate', () => {
  it('without documents.read the link is absent and the route is never requested', async () => {
    stubFetch('ok');
    await mount(false);

    expect(document.body.querySelector('button')).toBeNull();
    expect(requested.length).toBe(0);
  });

  it('with documents.read the link renders and opens the signed URL on click', async () => {
    stubFetch('ok');
    const openSpy = vi.spyOn(window, 'open').mockImplementation(() => null);
    await mount(true);

    const btn = document.body.querySelector('button');
    expect(btn).not.toBeNull();
    expect(btn!.textContent).toContain('ID photo');

    await act(async () => {
      btn!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 0));
    });

    expect(requested.some((u) => u.includes('/api/admin/documents/doc_1/url'))).toBe(true);
    expect(openSpy).toHaveBeenCalledWith('https://signed.example/doc.pdf', '_blank', 'noopener,noreferrer');
    openSpy.mockRestore();
  });

  it('a 403 that happens anyway renders an error message instead of failing silently', async () => {
    stubFetch('forbidden');
    const openSpy = vi.spyOn(window, 'open').mockImplementation(() => null);
    await mount(true);

    const btn = document.body.querySelector('button');
    await act(async () => {
      btn!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 0));
    });

    expect(openSpy).not.toHaveBeenCalled();
    expect(document.body.textContent).toMatch(/documents\.read/);
    openSpy.mockRestore();
  });
});
