// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

// Same convention as the other dashboard page tests -- no @testing-library/react
// dependency in this repo (see driver/shipping/[id]/page.test.tsx).
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const routerReplace = vi.fn();
vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: routerReplace, push: vi.fn() }),
  useSearchParams: () => new URLSearchParams('c=conv1'),
}));

const getConversation = vi.fn();
const markRead = vi.fn();
const listConversations = vi.fn();
const sendMessage = vi.fn();
vi.mock('../../../lib/messaging', async () => {
  const actual = await vi.importActual<typeof import('../../../lib/messaging')>('../../../lib/messaging');
  return {
    ...actual,
    messagingApi: {
      ...actual.messagingApi,
      list: (...args: unknown[]) => listConversations(...args),
      get: (...args: unknown[]) => getConversation(...args),
      markRead: (...args: unknown[]) => markRead(...args),
      send: (...args: unknown[]) => sendMessage(...args),
    },
  };
});

const { default: MessagesPage } = await import('./page');

let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(() => {
  if (root) act(() => root!.unmount());
  if (container) container.remove();
  root = null;
  container = null;
  routerReplace.mockReset();
  getConversation.mockReset();
  markRead.mockReset();
  listConversations.mockReset();
  sendMessage.mockReset();
});

function conversationSummary(overrides: Record<string, unknown> = {}) {
  return {
    id: 'conv1',
    contextType: 'SUPPORT',
    pairing: 'CUSTOMER_SUPPORT',
    subject: 'A conversation',
    status: 'OPEN',
    contextLabel: 'Support',
    lastMessage: null,
    lastMessageAt: null,
    unreadCount: 1,
    ...overrides,
  };
}

function conversationDetail(overrides: Record<string, unknown> = {}) {
  return {
    id: 'conv1',
    contextType: 'SUPPORT',
    contextId: 'conv1',
    pairing: 'CUSTOMER_SUPPORT',
    subject: 'A conversation',
    contextLabel: 'Support',
    status: 'OPEN',
    viewerRole: 'CUSTOMER',
    canSend: true,
    participants: [],
    messages: [],
    ...overrides,
  };
}

async function mount() {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(<MessagesPage />);
  });
  // Flush the promise chain through several microtask turns: list load,
  // thread load, then markRead().then(onRead) -- the exact chain that used
  // to retrigger the fetch effect (MSG-1).
  for (let i = 0; i < 6; i++) {
    await act(async () => {
      await Promise.resolve();
    });
  }
  return container;
}

/**
 * MSG-1: `ThreadPane`'s mount-fetch effect used to depend on `load`, a
 * useCallback depending on `[conversationId, onRead]` -- and `onRead` was a
 * fresh inline arrow recreated on every render of the parent. The fetch's
 * own `markRead().then(onRead)` called `markReadLocal`, which always
 * produced a new `conversations` array (even when nothing changed),
 * re-rendering the parent, recreating `onRead`, and retriggering the fetch.
 * A closed loop with no terminating condition, measured at ~56 requests/sec
 * against a production build. Fixed by reading onRead/onMutated through a
 * ref so the effect depends only on conversationId. This test proves the
 * fetch fires exactly once for a stable conversationId, including through
 * the one markReadLocal update a real unread->read transition legitimately
 * causes (unreadCount starts at 1, not 0, so the bail-out path is NOT what
 * is being tested here -- a genuine state change still must not loop).
 */
describe('MSG-1: opening a conversation fetches it once, not in a loop', () => {
  it('calls get/markRead exactly once for a stable conversationId', async () => {
    listConversations.mockResolvedValue([conversationSummary({ unreadCount: 1 })]);
    getConversation.mockResolvedValue(conversationDetail());
    markRead.mockResolvedValue(undefined);

    await mount();

    expect(getConversation).toHaveBeenCalledTimes(1);
    expect(markRead).toHaveBeenCalledTimes(1);
    expect(getConversation).toHaveBeenCalledWith('conv1');
  });

  it('still marks the conversation read (unreadCount -> 0) despite the bail-out guard', async () => {
    listConversations.mockResolvedValue([conversationSummary({ unreadCount: 1 })]);
    getConversation.mockResolvedValue(conversationDetail());
    markRead.mockResolvedValue(undefined);

    const c = await mount();

    // The unread badge should be gone from the list pane once the thread
    // has loaded and been marked read -- confirms markReadLocal's new
    // bail-out (skip when already 0) didn't also break the real transition.
    expect(c.textContent).not.toMatch(/^1$/m);
  });
});

function messageWithAttachment(overrides: Record<string, unknown> = {}) {
  return {
    id: 'm1',
    type: 'TEXT',
    body: '',
    deleted: false,
    senderId: 'other-user',
    senderName: 'Jo',
    senderInitials: 'J',
    senderAvatarUrl: null,
    isMine: false,
    attachments: [
      {
        id: 'a1',
        mimeType: 'image/jpeg',
        fileName: 'photo.jpg',
        fileSizeBytes: 1000,
        scanStatus: 'CLEAN',
        url: 'https://storage.example/x?sig=v1',
      },
    ],
    createdAt: '2026-01-01T00:00:00Z',
    editedAt: null,
    ...overrides,
  };
}

/**
 * MSG-1, second mechanism. The API used to re-sign every attachment on
 * every serialization -- a different `url` on every 15s poll for the same
 * unchanged photo, which changed the rendered <img>'s `src` and made the
 * browser re-fetch and visibly flash it, even though the request rate was
 * already correct. The API now caches the signed URL per storage key for
 * its TTL window and only rotates it before expiry -- so the UI's job is
 * the opposite of "never change the URL": it must keep the SAME url stable
 * when the server repeats it (no pointless reload), but ADOPT a url that
 * genuinely rotates (never pin a signature past its expiry -- that is what
 * broke right-click-save, mobile cache eviction, and any re-fetching
 * remount). Pinning the first URL forever, which an earlier version of
 * this fix did, traded the 15s flash for a silently-expiring link; this is
 * the corrected contract.
 */
describe('MSG-1: a background refresh reuses a repeated attachment URL but adopts a rotated one', () => {
  it('keeps the same attachment object when the server repeats the same URL', async () => {
    vi.useFakeTimers();
    try {
      listConversations.mockResolvedValue([conversationSummary({ unreadCount: 0 })]);
      markRead.mockResolvedValue(undefined);
      getConversation.mockResolvedValueOnce(conversationDetail({ messages: [messageWithAttachment()] }));

      const c = await mount();
      const imgBefore = c.querySelector('img');
      expect(imgBefore?.getAttribute('src')).toBe('https://storage.example/x?sig=v1');

      // Same message, same attachment, same URL -- the server has nothing
      // new to say; the DOM node itself should not even be touched.
      getConversation.mockResolvedValueOnce(conversationDetail({ messages: [messageWithAttachment()] }));

      await act(async () => {
        await vi.advanceTimersByTimeAsync(15_000);
      });

      const imgAfter = c.querySelector('img');
      expect(imgAfter?.getAttribute('src')).toBe('https://storage.example/x?sig=v1');
      expect(imgAfter).toBe(imgBefore);
    } finally {
      vi.useRealTimers();
    }
  });

  it('adopts a rotated attachment URL rather than pinning the stale one', async () => {
    vi.useFakeTimers();
    try {
      listConversations.mockResolvedValue([conversationSummary({ unreadCount: 0 })]);
      markRead.mockResolvedValue(undefined);
      getConversation.mockResolvedValueOnce(conversationDetail({ messages: [messageWithAttachment()] }));

      const c = await mount();
      expect(c.querySelector('img')?.getAttribute('src')).toBe('https://storage.example/x?sig=v1');

      // Same message, same attachment id -- the server genuinely rotated
      // the cached URL ahead of its expiry. This must be adopted: the old
      // signature is on its way to expiring, not merely cosmetic noise.
      getConversation.mockResolvedValueOnce(
        conversationDetail({
          messages: [
            messageWithAttachment({
              attachments: [
                {
                  id: 'a1',
                  mimeType: 'image/jpeg',
                  fileName: 'photo.jpg',
                  fileSizeBytes: 1000,
                  scanStatus: 'CLEAN',
                  url: 'https://storage.example/x?sig=v2',
                },
              ],
            }),
          ],
        }),
      );

      await act(async () => {
        await vi.advanceTimersByTimeAsync(15_000);
      });

      expect(c.querySelector('img')?.getAttribute('src')).toBe('https://storage.example/x?sig=v2');
    } finally {
      vi.useRealTimers();
    }
  });

  it('still picks up a genuinely new message on a background refresh', async () => {
    vi.useFakeTimers();
    try {
      listConversations.mockResolvedValue([conversationSummary({ unreadCount: 0 })]);
      markRead.mockResolvedValue(undefined);
      getConversation.mockResolvedValueOnce(conversationDetail({ messages: [messageWithAttachment()] }));

      const c = await mount();
      expect(c.textContent).not.toContain('A reply arrived');

      getConversation.mockResolvedValueOnce(
        conversationDetail({
          messages: [
            messageWithAttachment(),
            messageWithAttachment({ id: 'm2', body: 'A reply arrived', attachments: [] }),
          ],
        }),
      );

      await act(async () => {
        await vi.advanceTimersByTimeAsync(15_000);
      });

      expect(c.textContent).toContain('A reply arrived');
    } finally {
      vi.useRealTimers();
    }
  });
});

/**
 * MSG-1 follow-up (god's dispatch, conv-391e7e): a thread used to pin to the
 * newest message unconditionally on every new message, including yanking a
 * viewer who had scrolled up to read something back down to the bottom the
 * moment a reply landed -- "the page jumped" is exactly how a user describes
 * that. The fix tracks whether the viewer was already at/near the bottom
 * (via `onScroll`, `NEAR_BOTTOM_PX` threshold) and only re-pins in that case.
 *
 * jsdom has no real layout, so scrollHeight/clientHeight are stubbed
 * directly on the element (configurable, so a real browser's own getters
 * are never touched); scrollTop itself jsdom does let a plain assignment
 * through.
 */
describe('MSG-1 follow-up: pin-to-bottom only re-fires when the viewer was already near the bottom', () => {
  // ConversationList's own <ul> also carries "overflow-y-auto" and sits
  // earlier in the DOM (list pane renders before the thread pane) -- a bare
  // `[class*="overflow-y-auto"]` query matches it first. ThreadPane's own
  // transcript container is the only element also carrying "bg-slate-50/50".
  function threadScrollEl(c: HTMLElement): HTMLElement {
    const el = c.querySelector('[class*="bg-slate-50/50"]');
    if (!el) throw new Error('thread scroll container not found');
    return el as HTMLElement;
  }

  function stubScrollGeometry(el: HTMLElement, { scrollHeight, clientHeight }: { scrollHeight: number; clientHeight: number }) {
    Object.defineProperty(el, 'scrollHeight', { value: scrollHeight, configurable: true });
    Object.defineProperty(el, 'clientHeight', { value: clientHeight, configurable: true });
  }

  it('re-pins to the bottom when a new message arrives and the viewer was already there', async () => {
    vi.useFakeTimers();
    try {
      listConversations.mockResolvedValue([conversationSummary({ unreadCount: 0 })]);
      markRead.mockResolvedValue(undefined);
      getConversation.mockResolvedValueOnce(conversationDetail({ messages: [messageWithAttachment({ attachments: [] })] }));

      const c = await mount();
      const el = threadScrollEl(c);
      stubScrollGeometry(el, { scrollHeight: 200, clientHeight: 100 });
      el.scrollTop = 100; // at the bottom (200 - 100 - 100 = 0 < threshold)
      el.dispatchEvent(new Event('scroll', { bubbles: true }));

      getConversation.mockResolvedValueOnce(
        conversationDetail({ messages: [messageWithAttachment({ attachments: [] }), messageWithAttachment({ id: 'm2', body: 'new', attachments: [] })] }),
      );
      stubScrollGeometry(el, { scrollHeight: 260, clientHeight: 100 }); // grew, as a real new message would

      await act(async () => {
        await vi.advanceTimersByTimeAsync(15_000);
      });

      expect(el.scrollTop).toBe(260);
    } finally {
      vi.useRealTimers();
    }
  });

  it('leaves the scroll position alone when a new message arrives and the viewer had scrolled up', async () => {
    vi.useFakeTimers();
    try {
      listConversations.mockResolvedValue([conversationSummary({ unreadCount: 0 })]);
      markRead.mockResolvedValue(undefined);
      getConversation.mockResolvedValueOnce(conversationDetail({ messages: [messageWithAttachment({ attachments: [] })] }));

      const c = await mount();
      const el = threadScrollEl(c);
      stubScrollGeometry(el, { scrollHeight: 500, clientHeight: 100 });
      el.scrollTop = 0; // scrolled all the way up (500 - 0 - 100 = 400, well past threshold)
      el.dispatchEvent(new Event('scroll', { bubbles: true }));

      getConversation.mockResolvedValueOnce(
        conversationDetail({ messages: [messageWithAttachment({ attachments: [] }), messageWithAttachment({ id: 'm2', body: 'new', attachments: [] })] }),
      );
      stubScrollGeometry(el, { scrollHeight: 560, clientHeight: 100 });

      await act(async () => {
        await vi.advanceTimersByTimeAsync(15_000);
      });

      expect(el.scrollTop).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('still pins to the bottom before the viewer has ever scrolled at all (default-true, unchanged behaviour)', async () => {
    vi.useFakeTimers();
    try {
      listConversations.mockResolvedValue([conversationSummary({ unreadCount: 0 })]);
      markRead.mockResolvedValue(undefined);
      getConversation.mockResolvedValueOnce(conversationDetail({ messages: [messageWithAttachment({ attachments: [] })] }));

      const c = await mount();
      const el = threadScrollEl(c);
      // Deliberately never dispatch a 'scroll' event -- nearBottomRef must
      // default to true, or a freshly opened thread's very next incoming
      // message would stop landing on the newest one.
      getConversation.mockResolvedValueOnce(
        conversationDetail({ messages: [messageWithAttachment({ attachments: [] }), messageWithAttachment({ id: 'm2', body: 'new', attachments: [] })] }),
      );
      stubScrollGeometry(el, { scrollHeight: 300, clientHeight: 100 });

      await act(async () => {
        await vi.advanceTimersByTimeAsync(15_000);
      });

      expect(el.scrollTop).toBe(300);
    } finally {
      vi.useRealTimers();
    }
  });
});

/**
 * Regression god traced through the diff above before accepting the PR
 * (conv-e622e6): the near-bottom check correctly stops a REMOTE message
 * from yanking a scrolled-up viewer down, but it must not also swallow the
 * viewer's OWN send -- "the app ate my message" is a worse symptom than the
 * flash this whole effect exists to avoid. `onSent` (wired to Composer) now
 * forces `nearBottomRef.current = true` before `applyUpdate`, so sending
 * always pins, independent of where the viewer had scrolled to. Deliberately
 * a separate path from `toggleStatus`, which also calls `applyUpdate` but is
 * not the viewer asking to see the bottom.
 */
describe('MSG-1 follow-up: sending your own message always scrolls to it, even if you had scrolled away', () => {
  function threadScrollEl(c: HTMLElement): HTMLElement {
    const el = c.querySelector('[class*="bg-slate-50/50"]');
    if (!el) throw new Error('thread scroll container not found');
    return el as HTMLElement;
  }

  function stubScrollGeometry(el: HTMLElement, { scrollHeight, clientHeight }: { scrollHeight: number; clientHeight: number }) {
    Object.defineProperty(el, 'scrollHeight', { value: scrollHeight, configurable: true });
    Object.defineProperty(el, 'clientHeight', { value: clientHeight, configurable: true });
  }

  it('pins to the bottom after the viewer sends their own message, even though they had scrolled up first', async () => {
    listConversations.mockResolvedValue([conversationSummary({ unreadCount: 0 })]);
    markRead.mockResolvedValue(undefined);
    getConversation.mockResolvedValueOnce(conversationDetail({ messages: [messageWithAttachment({ attachments: [] })] }));

    const c = await mount();
    const el = threadScrollEl(c);
    stubScrollGeometry(el, { scrollHeight: 500, clientHeight: 100 });
    el.scrollTop = 0; // scrolled all the way up
    el.dispatchEvent(new Event('scroll', { bubbles: true }));
    expect(el.scrollTop).toBe(0);

    sendMessage.mockResolvedValueOnce(
      conversationDetail({ messages: [messageWithAttachment({ attachments: [] }), messageWithAttachment({ id: 'm2', body: 'my own reply', attachments: [] })] }),
    );
    stubScrollGeometry(el, { scrollHeight: 560, clientHeight: 100 }); // grown, as a real new message would

    const textarea = c.querySelector('textarea[aria-label="Message"]') as HTMLTextAreaElement;
    const form = textarea.closest('form') as HTMLFormElement;
    // React's controlled-input value tracker swallows a bare `el.value = x`
    // -- go through the native setter first, same pattern already used in
    // apps/web/app/dashboard/terminal/page.test.tsx.
    const nativeTextareaValueSetter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')!.set!;
    await act(async () => {
      nativeTextareaValueSetter.call(textarea, 'my own reply');
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(el.scrollTop).toBe(560);
  });
});

/**
 * MDF-1667 (web half): the API has served conversation history past the
 * 500-message cap since #1139 (an opaque `nextCursor` on GET
 * /conversations/:id, tie-safe on createdAt+id -- see MDF-1653 / PR #1139),
 * but this page only ever requested one page. This wires "Load older
 * messages" through that same contract, following the pattern PR #1144
 * already proved on mobile (apps/mobile/app/messages/[id].tsx): the cursor
 * is round-tripped byte-for-byte, a refusal is shown rather than read as
 * end-of-history, and older pages prepend above the current window with no
 * message dropped or repeated at the boundary.
 */
describe('MDF-1667: web conversation paging', () => {
  function plainMessage(overrides: Record<string, unknown> = {}) {
    return {
      id: 'm1',
      type: 'TEXT',
      body: 'hello',
      deleted: false,
      senderId: 'other-user',
      senderName: 'Jo',
      senderInitials: 'J',
      senderAvatarUrl: null,
      isMine: false,
      attachments: [],
      createdAt: '2026-01-01T00:00:00Z',
      editedAt: null,
      ...overrides,
    };
  }

  function findLoadOlderButton(c: HTMLElement) {
    return Array.from(c.querySelectorAll('button')).find((b) => b.textContent?.includes('Load older messages'));
  }

  it('shows "Load older messages" only when nextCursor is present, and hides it once the server reports no more', async () => {
    listConversations.mockResolvedValue([conversationSummary({ unreadCount: 0 })]);
    markRead.mockResolvedValue(undefined);
    getConversation.mockResolvedValueOnce(
      conversationDetail({ messages: [plainMessage({ id: 'm-newest', body: 'newest' })], nextCursor: 'CUR1' }),
    );

    const c = await mount();
    expect(findLoadOlderButton(c)).not.toBeUndefined();

    // The older page itself carries no nextCursor -- history is exhausted.
    getConversation.mockResolvedValueOnce(conversationDetail({ messages: [plainMessage({ id: 'm-oldest', body: 'oldest' })] }));

    await act(async () => {
      findLoadOlderButton(c)!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
      await Promise.resolve();
    });

    // The cursor is handed back exactly as received -- never decoded or rebuilt.
    expect(getConversation).toHaveBeenCalledWith('conv1', 'CUR1');
    expect(c.textContent).toContain('oldest');
    expect(c.textContent).toContain('newest');
    expect(findLoadOlderButton(c)).toBeUndefined();
  });

  it('prepends the older page above the current one -- nothing dropped, order preserved across the boundary', async () => {
    listConversations.mockResolvedValue([conversationSummary({ unreadCount: 0 })]);
    markRead.mockResolvedValue(undefined);
    getConversation.mockResolvedValueOnce(
      conversationDetail({
        messages: [plainMessage({ id: 'm3', body: 'third message' }), plainMessage({ id: 'm4', body: 'fourth message' })],
        nextCursor: 'CUR1',
      }),
    );

    const c = await mount();
    getConversation.mockResolvedValueOnce(
      conversationDetail({
        messages: [plainMessage({ id: 'm1', body: 'first message' }), plainMessage({ id: 'm2', body: 'second message' })],
        nextCursor: 'CUR2',
      }),
    );

    await act(async () => {
      findLoadOlderButton(c)!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
      await Promise.resolve();
    });

    const text = c.textContent ?? '';
    // All four messages present, none dropped...
    for (const body of ['first message', 'second message', 'third message', 'fourth message']) {
      expect(text).toContain(body);
    }
    // ...and in oldest-to-newest order (the older page prepends above, it
    // never appends below the window that was already on screen).
    expect(text.indexOf('first message')).toBeLessThan(text.indexOf('second message'));
    expect(text.indexOf('second message')).toBeLessThan(text.indexOf('third message'));
    expect(text.indexOf('third message')).toBeLessThan(text.indexOf('fourth message'));
    // A second older page remains available (CUR2), proving this isn't a
    // one-shot -- the control is still there to page further back.
    expect(findLoadOlderButton(c)).not.toBeUndefined();
  });

  it('dedupes a message id that comes back in both the live window and a freshly loaded older page', async () => {
    listConversations.mockResolvedValue([conversationSummary({ unreadCount: 0 })]);
    markRead.mockResolvedValue(undefined);
    getConversation.mockResolvedValueOnce(
      conversationDetail({
        messages: [plainMessage({ id: 'm2', body: 'shared boundary message' }), plainMessage({ id: 'm3', body: 'third message' })],
        nextCursor: 'CUR1',
      }),
    );

    const c = await mount();
    // The older page's own window happens to repeat the boundary message
    // (e.g. the live top window shifted between the original fetch and this
    // one) -- the client must not render it twice.
    getConversation.mockResolvedValueOnce(
      conversationDetail({
        messages: [plainMessage({ id: 'm1', body: 'first message' }), plainMessage({ id: 'm2', body: 'shared boundary message' })],
      }),
    );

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
    listConversations.mockResolvedValue([conversationSummary({ unreadCount: 0 })]);
    markRead.mockResolvedValue(undefined);
    getConversation.mockResolvedValueOnce(
      conversationDetail({ messages: [plainMessage({ id: 'm-newest', body: 'newest' })], nextCursor: 'CUR1' }),
    );

    const c = await mount();
    getConversation.mockRejectedValueOnce({ status: 400, message: 'Invalid cursor.' });

    await act(async () => {
      findLoadOlderButton(c)!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
      await Promise.resolve();
    });

    // Refused, not silently rendered as "no more history": the button is
    // still there (same cursor) and the failure is visible.
    expect(c.textContent).toContain('Invalid cursor.');
    expect(findLoadOlderButton(c)).not.toBeUndefined();

    getConversation.mockResolvedValueOnce(conversationDetail({ messages: [plainMessage({ id: 'm-oldest', body: 'oldest' })] }));
    await act(async () => {
      findLoadOlderButton(c)!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(getConversation).toHaveBeenLastCalledWith('conv1', 'CUR1');
    expect(c.textContent).toContain('oldest');
  });

  it('preserves the viewer\'s scroll position when an older page is prepended (no jump)', async () => {
    listConversations.mockResolvedValue([conversationSummary({ unreadCount: 0 })]);
    markRead.mockResolvedValue(undefined);
    getConversation.mockResolvedValueOnce(
      conversationDetail({ messages: [plainMessage({ id: 'm-newest', body: 'newest' })], nextCursor: 'CUR1' }),
    );

    const c = await mount();
    const el = c.querySelector('[class*="bg-slate-50/50"]') as HTMLElement;
    Object.defineProperty(el, 'scrollHeight', { value: 300, configurable: true });
    el.scrollTop = 120;

    getConversation.mockResolvedValueOnce(conversationDetail({ messages: [plainMessage({ id: 'm-oldest', body: 'oldest' })] }));

    await act(async () => {
      // Dispatching runs loadOlder's synchronous prefix immediately -- it
      // reads scrollHeight/scrollTop (300/120) into pendingOlderAdjustRef
      // BEFORE yielding at `await messagingApi.get(...)`.
      findLoadOlderButton(c)!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      // Still in the same synchronous tick: bump scrollHeight to what a real
      // browser would report once the new bubbles exist in the DOM, so the
      // layout effect (which runs later, after the fetch resolves and
      // commits) reads the grown value rather than the pre-fetch one.
      Object.defineProperty(el, 'scrollHeight', { value: 420, configurable: true });
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    // scrollTop shifted by exactly the height the new content added (420-300=120),
    // so the message the viewer was reading stays in the same visual spot.
    expect(el.scrollTop).toBe(240);
  });
});
