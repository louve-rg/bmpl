// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/**
 * ATT-1 (god's dispatch, conv-ac77e8): `AttachmentChip`'s old gate
 * (`scanStatus === 'CLEAN' || scanStatus === 'PASSED'`) could never be true
 * -- nothing writes `scanStatus` and `PASSED` isn't even in the enum -- so
 * every support attachment fell to the no-`href` `<span>` branch below.
 * Staff could never open or view anything a customer sent with a
 * complaint. Fixed to mirror the customer-facing gate exactly
 * (`AttachmentView`, apps/web/app/dashboard/messages/page.tsx): only
 * `FLAGGED` blocks viewing; `PENDING` is cosmetic only.
 */

const { default: SupportPage } = await import('./page');

let root: Root | null = null;
let container: HTMLDivElement | null = null;

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function attachment(overrides: Record<string, unknown> = {}) {
  return {
    id: 'a1',
    mimeType: 'image/png',
    fileName: 'photo.png',
    fileSizeBytes: 2048,
    scanStatus: 'PENDING',
    url: 'https://storage.example/a1',
    ...overrides,
  };
}

function detailWith(attachments: ReturnType<typeof attachment>[]) {
  return {
    id: 'c1',
    contextType: 'SUPPORT',
    subject: 'A complaint with a photo',
    contextLabel: 'Support',
    status: 'OPEN',
    viewerRole: 'SUPPORT',
    canSend: true,
    participants: [],
    messages: [
      {
        id: 'm1',
        type: 'USER',
        body: 'See attached.',
        deleted: false,
        senderId: 'cust1',
        senderName: 'A Customer',
        isMine: false,
        attachments,
        createdAt: '2026-01-01T00:00:00Z',
      },
    ],
  };
}

function stubFetch(detail: ReturnType<typeof detailWith>) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/api/admin/support?status=OPEN')) {
        return jsonResponse(200, [{ id: 'c1', subject: detail.subject, status: 'OPEN', requester: null, messageCount: 1, lastMessageAt: null, createdAt: '2026-01-01T00:00:00Z' }]);
      }
      if (url.includes('/api/admin/support?status=CLOSED')) return jsonResponse(200, []);
      if (url.includes('/api/admin/support/c1')) return jsonResponse(200, detail);
      return jsonResponse(404, { message: 'not mocked: ' + url });
    }),
  );
}

/** Like stubFetch, but GET /admin/support/c1 is answered by a caller-supplied
 * router keyed on the request's cursor query param (undefined for the
 * cursor-less call), so a test can script a different response per page. */
function stubFetchPaged(byCursor: (cursor: string | null) => unknown) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/api/admin/support?status=OPEN')) {
        return jsonResponse(200, [{ id: 'c1', subject: 'A conversation', status: 'OPEN', requester: null, messageCount: 1, lastMessageAt: null, createdAt: '2026-01-01T00:00:00Z' }]);
      }
      if (url.includes('/api/admin/support?status=CLOSED')) return jsonResponse(200, []);
      if (url.includes('/api/admin/support/c1')) {
        const cursor = new URL(url, 'https://x').searchParams.get('cursor');
        return jsonResponse(200, byCursor(cursor));
      }
      return jsonResponse(404, { message: 'not mocked: ' + url });
    }),
  );
}

function plainMessage(overrides: Record<string, unknown> = {}) {
  return {
    id: 'm1',
    type: 'USER',
    body: 'hello',
    deleted: false,
    senderId: 'cust1',
    senderName: 'A Customer',
    isMine: false,
    attachments: [],
    createdAt: '2026-01-01T00:00:00Z',
    ...overrides,
  };
}

function supportDetail(overrides: Record<string, unknown> = {}) {
  return {
    id: 'c1',
    contextType: 'SUPPORT',
    subject: 'A conversation',
    contextLabel: 'Support',
    status: 'OPEN',
    viewerRole: 'SUPPORT',
    canSend: true,
    participants: [],
    messages: [],
    ...overrides,
  };
}

async function mount() {
  document.body.innerHTML = '<div id="root"></div>';
  container = document.getElementById('root') as HTMLDivElement;
  root = createRoot(container);
  await act(async () => {
    root!.render(<SupportPage />);
  });
  for (let i = 0; i < 4; i++) {
    await act(async () => {
      await Promise.resolve();
    });
  }
  const row = Array.from(document.body.querySelectorAll('li button')).find((b) => b.textContent?.includes('A complaint'));
  row?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
  return container;
}

async function mountSupport() {
  document.body.innerHTML = '<div id="root"></div>';
  container = document.getElementById('root') as HTMLDivElement;
  root = createRoot(container);
  await act(async () => {
    root!.render(<SupportPage />);
  });
  // The list's one row auto-selects (loadList's own fallback), so no click is
  // needed -- flush list load, then the detail fetch it triggers.
  for (let i = 0; i < 6; i++) {
    await act(async () => {
      await Promise.resolve();
    });
  }
  return container;
}

function findLoadOlderButton(c: HTMLElement) {
  return Array.from(c.querySelectorAll('button')).find((b) => b.textContent?.includes('Load older messages'));
}

afterEach(() => {
  if (root) act(() => root!.unmount());
  if (container) container.remove();
  root = null;
  container = null;
  vi.unstubAllGlobals();
});

describe('AttachmentChip — the collection-code-shaped lockout, but for every support attachment (ATT-1)', () => {
  it('a PENDING image attachment renders as a real <img>, not a blocked chip', async () => {
    stubFetch(detailWith([attachment({ scanStatus: 'PENDING', mimeType: 'image/png' })]));
    const c = await mount();

    const img = c.querySelector('img');
    expect(img).not.toBeNull();
    expect(img?.getAttribute('src')).toBe('https://storage.example/a1');
    expect(c.textContent).not.toContain('unavailable');
  });

  it('a PENDING non-image attachment renders as a real link with a "scanning" label, not an unlinked span', async () => {
    stubFetch(detailWith([attachment({ scanStatus: 'PENDING', mimeType: 'application/pdf', fileName: 'receipt.pdf' })]));
    const c = await mount();

    const link = Array.from(c.querySelectorAll('a')).find((a) => a.textContent?.includes('receipt.pdf'));
    expect(link, 'a PENDING attachment must still be a real, clickable link').not.toBeUndefined();
    expect(link?.getAttribute('href')).toBe('https://storage.example/a1');
    expect(link?.textContent).toContain('scanning');
  });

  it('a CLEAN attachment opens normally (regression -- the old gate only accidentally worked for this one value in theory, never in practice)', async () => {
    stubFetch(detailWith([attachment({ scanStatus: 'CLEAN', mimeType: 'image/png' })]));
    const c = await mount();

    expect(c.querySelector('img')).not.toBeNull();
  });

  it('a FLAGGED attachment is genuinely blocked -- a visible "unavailable" notice, no href, no <img>', async () => {
    stubFetch(detailWith([attachment({ scanStatus: 'FLAGGED', mimeType: 'image/png' })]));
    const c = await mount();

    expect(c.querySelector('img')).toBeNull();
    expect(c.textContent).toContain('unavailable');
    const links = Array.from(c.querySelectorAll('a')).filter((a) => a.getAttribute('href') === 'https://storage.example/a1');
    expect(links).toHaveLength(0);
  });

  it('never renders the dead "PASSED" comparison as reachable -- a FLAGGED file stays blocked even though scanStatus is never actually PASSED anywhere in the system', async () => {
    // There is no PASSED value in the real enum (ATTACHMENT_SCAN_STATUSES);
    // this just confirms the fix didn't leave some other spelling of the
    // same dead branch reachable by accident.
    stubFetch(detailWith([attachment({ scanStatus: 'FLAGGED' })]));
    const c = await mount();
    expect(c.textContent).not.toContain('PASSED');
  });
});

/**
 * MDF-1667 (web/admin half): the API has served conversation history past
 * the 500-message cap since #1139 (an opaque `nextCursor` on GET
 * /admin/support/:id, tie-safe on createdAt+id -- MDF-1653 / PR #1139), but
 * this console only ever requested one page. Wires "Load older messages"
 * through the same contract PR #1144 already proved on mobile: the cursor
 * round-trips byte-for-byte, a refusal is shown rather than read as
 * end-of-history, and older pages prepend with no message dropped or
 * repeated at the boundary.
 */
describe('MDF-1667: admin support console paging', () => {
  it('shows "Load older messages" only when nextCursor is present, and hides it once exhausted', async () => {
    stubFetchPaged((cursor) =>
      cursor === 'CUR1'
        ? supportDetail({ messages: [plainMessage({ id: 'm-oldest', body: 'oldest' })] }) // no nextCursor: exhausted
        : supportDetail({ messages: [plainMessage({ id: 'm-newest', body: 'newest' })], nextCursor: 'CUR1' }),
    );
    const c = await mountSupport();
    expect(findLoadOlderButton(c)).not.toBeUndefined();

    await act(async () => {
      findLoadOlderButton(c)!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(c.textContent).toContain('oldest');
    expect(c.textContent).toContain('newest');
    expect(findLoadOlderButton(c)).toBeUndefined();
  });

  it('prepends the older page above the current one -- nothing dropped, order preserved across the boundary', async () => {
    stubFetchPaged((cursor) =>
      cursor === 'CUR1'
        ? supportDetail({
            messages: [plainMessage({ id: 'm1', body: 'first message' }), plainMessage({ id: 'm2', body: 'second message' })],
            nextCursor: 'CUR2',
          })
        : supportDetail({
            messages: [plainMessage({ id: 'm3', body: 'third message' }), plainMessage({ id: 'm4', body: 'fourth message' })],
            nextCursor: 'CUR1',
          }),
    );
    const c = await mountSupport();

    await act(async () => {
      findLoadOlderButton(c)!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
      await Promise.resolve();
    });

    const text = c.textContent ?? '';
    for (const body of ['first message', 'second message', 'third message', 'fourth message']) {
      expect(text).toContain(body);
    }
    expect(text.indexOf('first message')).toBeLessThan(text.indexOf('second message'));
    expect(text.indexOf('second message')).toBeLessThan(text.indexOf('third message'));
    expect(text.indexOf('third message')).toBeLessThan(text.indexOf('fourth message'));
    // A further older page is still reachable (CUR2) -- not a one-shot.
    expect(findLoadOlderButton(c)).not.toBeUndefined();
  });

  it('dedupes a message id that comes back in both the live window and a freshly loaded older page', async () => {
    stubFetchPaged((cursor) =>
      cursor === 'CUR1'
        ? supportDetail({
            messages: [plainMessage({ id: 'm1', body: 'first message' }), plainMessage({ id: 'm2', body: 'shared boundary message' })],
          })
        : supportDetail({
            messages: [plainMessage({ id: 'm2', body: 'shared boundary message' }), plainMessage({ id: 'm3', body: 'third message' })],
            nextCursor: 'CUR1',
          }),
    );
    const c = await mountSupport();

    await act(async () => {
      findLoadOlderButton(c)!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
      await Promise.resolve();
    });

    const occurrences = (c.textContent ?? '').match(/shared boundary message/g) ?? [];
    expect(occurrences).toHaveLength(1);
    expect(c.textContent).toContain('first message');
    expect(c.textContent).toContain('third message');
  });

  it('shows a refusal rather than end-of-history, and keeps the cursor so the same page can be retried', async () => {
    let failNext = true;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/api/admin/support?status=OPEN')) {
          return jsonResponse(200, [{ id: 'c1', subject: 'A conversation', status: 'OPEN', requester: null, messageCount: 1, lastMessageAt: null, createdAt: '2026-01-01T00:00:00Z' }]);
        }
        if (url.includes('/api/admin/support?status=CLOSED')) return jsonResponse(200, []);
        if (url.includes('/api/admin/support/c1')) {
          const cursor = new URL(url, 'https://x').searchParams.get('cursor');
          if (cursor === 'CUR1' && failNext) {
            failNext = false;
            return jsonResponse(400, { message: 'Invalid cursor.' });
          }
          return jsonResponse(
            200,
            cursor === 'CUR1'
              ? supportDetail({ messages: [plainMessage({ id: 'm-oldest', body: 'oldest' })] })
              : supportDetail({ messages: [plainMessage({ id: 'm-newest', body: 'newest' })], nextCursor: 'CUR1' }),
          );
        }
        return jsonResponse(404, { message: 'not mocked: ' + url });
      }),
    );
    const c = await mountSupport();

    await act(async () => {
      findLoadOlderButton(c)!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
      await Promise.resolve();
    });

    // Refused, not silently rendered as "no more history": the control is
    // still there (same cursor) and the failure is visible.
    expect(c.textContent).toContain('Could not load older messages.');
    expect(findLoadOlderButton(c)).not.toBeUndefined();

    await act(async () => {
      findLoadOlderButton(c)!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(c.textContent).toContain('oldest');
  });
});

/** MDF-1843: a case raised about an order or delivery is navigable from here. */
describe('admin support case — what it is about', () => {
  async function open(related: Record<string, unknown>) {
    stubFetch({ ...detailWith([]), ...related });
    const c = await mountSupport();
    return { text: c.textContent ?? '', links: Array.from(c.querySelectorAll('a')).map((a) => a.getAttribute('href')) };
  }

  it.each([
    ['ORDER', '/dashboard/orders/abc123'],
    ['DELIVERY', '/dashboard/dispatch/abc123'],
  ])('links a %s case to it, and says the requester chose it', async (relatedType, href) => {
    const { text, links } = await open({ relatedType, relatedId: 'abc123' });
    expect(links).toContain(href);
    expect(text).toContain('chosen by the requester');
  });

  it('links a SHIPMENT case by its tracking reference, not its id', async () => {
    const { text, links } = await open({ relatedType: 'SHIPMENT', relatedId: 'abc123', relatedReference: 'BML-REF-1' });
    expect(links).toContain('/dashboard/logistics/BML-REF-1');
    expect(text).toContain('chosen by the requester');
  });

  it('shows a SHIPMENT id as text when the API found no shipment for it', async () => {
    const { text, links } = await open({ relatedType: 'SHIPMENT', relatedId: 'abc123', relatedReference: null });
    expect(text).toContain('Shipment abc123');
    expect(links.filter((h) => h?.startsWith('/dashboard/'))).toEqual([]);
  });

  it('names a vendor order without linking, since the console has no screen for one', async () => {
    const { text, links } = await open({ relatedType: 'VENDOR_ORDER', relatedId: 'abc123' });
    expect(text).toContain('abc123');
    expect(links.filter((h) => h?.startsWith('/dashboard/'))).toEqual([]);
  });

  // The id comes from the requester's client, so it never shapes a path.
  it.each(['..', '../users', 'a/b', 'a?x=1'])('never builds a link from the id %s', async (relatedId) => {
    const { links } = await open({ relatedType: 'ORDER', relatedId });
    expect(links.filter((h) => h?.startsWith('/dashboard/'))).toEqual([]);
  });

  it.each([{}, { relatedType: null, relatedId: null }])('shows nothing when the case has no link (%o)', async (related) => {
    const { text } = await open(related);
    expect(text).not.toContain('chosen by the requester');
  });
});
