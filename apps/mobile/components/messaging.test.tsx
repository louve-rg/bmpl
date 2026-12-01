import { useEffect } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

type Call = { method: string; path: string; body?: any };
const calls: Call[] = [];
const routes: Record<string, unknown | (() => unknown)> = {};
const pushed: string[] = [];

async function answer(method: string, path: string, body?: any) {
  calls.push({ method, path, body });
  const r = routes[`${method} ${path}`];
  if (r === undefined) throw new Error(`unmocked ${method} ${path}`);
  const v = typeof r === 'function' ? (r as () => unknown)() : r;
  if (v instanceof Error) throw v;
  return v;
}
vi.mock('expo-router', () => ({
  useRouter: () => ({ push: (p: string) => pushed.push(p) }),
  useLocalSearchParams: () => ({ id: 'c1' }),
  useFocusEffect: (cb: () => void) => useEffect(cb, []),
  Stack: { Screen: () => null },
}));
vi.mock('../lib/api', () => ({
  mobileApi: { get: (p: string) => answer('GET', p), post: (p: string, b?: any) => answer('POST', p, b) },
}));

import { ApiError } from '../lib/http';
import Messages from '../app/messages/index';
import Thread, { CLOSED_NOTE, LOAD_OLDER } from '../app/messages/[id]';

const msg = (id: string, over: Record<string, unknown> = {}) => ({
  id, type: 'USER', body: `body ${id}`, deleted: false, senderName: 'Sam Vendor', isMine: false, attachments: [], createdAt: '2026-12-01T10:00:00Z', ...over,
});
const thread = (messages: any[], over: Record<string, unknown> = {}) => ({ id: 'c1', subject: 'Order BML-1', status: 'OPEN', canSend: true, messages, ...over });
const posts = (suffix: string) => calls.filter((c) => c.method === 'POST' && c.path.endsWith(suffix));

beforeEach(() => {
  cleanup();
  calls.length = 0;
  pushed.length = 0;
  for (const k of Object.keys(routes)) delete routes[k];
  routes['POST /conversations/c1/read'] = { ok: true };
});

describe('conversation list', () => {
  it('lists the conversations the server returns, shows unread, and opens one', async () => {
    routes['GET /conversations'] = [
      { id: 'c1', subject: 'Order BML-1', status: 'OPEN', contextLabel: 'x', lastMessage: { preview: 'On my way', type: 'USER', createdAt: '2026-12-01T10:00:00Z' }, lastMessageAt: '2026-12-01T10:00:00Z', unreadCount: 2 },
      { id: 'c2', subject: 'Delivery D-9', status: 'OPEN', contextLabel: 'y', lastMessage: null, lastMessageAt: null, unreadCount: 0 },
    ];
    render(<Messages />);
    expect(await screen.findByText('On my way')).toBeTruthy();
    fireEvent.click(screen.getByText('Order BML-1 (2 new)'));
    expect(pushed).toEqual(['/messages/c1']);
    expect(screen.getByText('Delivery D-9')).toBeTruthy();
  });
  it('says so when there are none', async () => {
    routes['GET /conversations'] = [];
    render(<Messages />);
    expect(await screen.findByText('No messages yet')).toBeTruthy();
  });
});

describe('thread', () => {
  it('shows the messages, marks the thread read once, and sends the trimmed text', async () => {
    routes['GET /conversations/c1'] = thread([msg('m1')]);
    routes['POST /conversations/c1/messages'] = thread([msg('m1'), msg('m2', { isMine: true, body: 'thanks' })]);
    render(<Thread />);
    expect(await screen.findByText('body m1')).toBeTruthy();
    await waitFor(() => expect(posts('/read')).toHaveLength(1));
    fireEvent.change(screen.getByLabelText('Message'), { target: { value: '  thanks ' } });
    fireEvent.click(screen.getByText('Send'));
    expect(await screen.findByText('thanks')).toBeTruthy();
    expect(posts('/messages').map((c) => c.body)).toEqual([{ body: 'thanks' }]);
    expect(posts('/read')).toHaveLength(1); // sending does not re-mark
  });
  it("a refusal or throttle is shown in the server's words and the written text is kept", async () => {
    routes['GET /conversations/c1'] = thread([msg('m1')]);
    routes['POST /conversations/c1/messages'] = new ApiError('server', 'Too many requests. Please wait a moment and try again.', 429);
    render(<Thread />);
    await screen.findByText('body m1');
    fireEvent.change(screen.getByLabelText('Message'), { target: { value: 'hello' } });
    fireEvent.click(screen.getByText('Send'));
    expect(await screen.findByText('Too many requests. Please wait a moment and try again.')).toBeTruthy();
    expect((screen.getByLabelText('Message') as HTMLTextAreaElement).value).toBe('hello');
    expect(posts('/messages')).toHaveLength(1);
  });
  it('sends nothing for an empty message', async () => {
    routes['GET /conversations/c1'] = thread([msg('m1')]);
    render(<Thread />);
    await screen.findByText('body m1');
    fireEvent.click(screen.getByText('Send'));
    expect(posts('/messages')).toEqual([]);
  });
  it('offers no composer when the server says it cannot send', async () => {
    routes['GET /conversations/c1'] = thread([msg('m1')], { canSend: false });
    render(<Thread />);
    expect(await screen.findByText(CLOSED_NOTE)).toBeTruthy();
    expect(screen.queryByLabelText('Message')).toBeNull();
  });
  it('shows system lines, removed messages and attachment-only messages without blank bubbles', async () => {
    routes['GET /conversations/c1'] = thread([
      msg('s', { type: 'SYSTEM', body: 'Order placed', senderName: null }),
      msg('d', { deleted: true, body: '[message removed]' }),
      msg('a', { body: '', attachments: [{ id: 'x' }] }),
    ]);
    render(<Thread />);
    expect(await screen.findByText('Order placed')).toBeTruthy();
    expect(screen.getByText('This message was removed.')).toBeTruthy();
    expect(screen.getByText('Sent an attachment. Attachments are not shown in the app.')).toBeTruthy();
  });
  describe('older history (cursor paging)', () => {
    const shown = () => screen.getAllByText(/^body /).map((e) => e.textContent);
    const gets = () => calls.filter((c) => c.method === 'GET' && c.path.startsWith('/conversations/c1')).map((c) => c.path);

    it('offers no load-older control without a nextCursor, however many messages there are', async () => {
      routes['GET /conversations/c1'] = thread(Array.from({ length: 500 }, (_, i) => msg(`m${i}`)));
      render(<Thread />);
      await screen.findByText('body m0');
      expect(screen.queryByText(LOAD_OLDER)).toBeNull();
    });
    it('hands the cursor back exactly as received and puts the older page above, then follows the next cursor', async () => {
      routes['GET /conversations/c1'] = thread([msg('c'), msg('d')], { nextCursor: 'Y3Vyc29yLTE_-x' });
      routes['GET /conversations/c1?cursor=Y3Vyc29yLTE_-x'] = thread([msg('a'), msg('b')], { nextCursor: 'bmV4dC0y' });
      routes['GET /conversations/c1?cursor=bmV4dC0y'] = thread([msg('Z')]);
      render(<Thread />);
      await screen.findByText('body c');
      fireEvent.click(screen.getByText(LOAD_OLDER));
      await screen.findByText('body a');
      expect(shown()).toEqual(['body a', 'body b', 'body c', 'body d']);
      fireEvent.click(screen.getByText(LOAD_OLDER));
      await screen.findByText('body Z');
      expect(shown()).toEqual(['body Z', 'body a', 'body b', 'body c', 'body d']);
      expect(gets()).toEqual(['/conversations/c1', '/conversations/c1?cursor=Y3Vyc29yLTE_-x', '/conversations/c1?cursor=bmV4dC0y']);
      expect(screen.queryByText(LOAD_OLDER)).toBeNull(); // the last page carried no cursor
    });
    it('a refused load shows the refusal, keeps the control, and a retry uses the same cursor', async () => {
      routes['GET /conversations/c1'] = thread([msg('c')], { nextCursor: 'abc123' });
      routes['GET /conversations/c1?cursor=abc123'] = new ApiError('server', 'Invalid cursor.', 400);
      render(<Thread />);
      await screen.findByText('body c');
      fireEvent.click(screen.getByText(LOAD_OLDER));
      expect(await screen.findByText('Invalid cursor.')).toBeTruthy();
      expect(screen.getByText(LOAD_OLDER)).toBeTruthy(); // not mistaken for the end of the thread
      expect(shown()).toEqual(['body c']);
      routes['GET /conversations/c1?cursor=abc123'] = thread([msg('b')]);
      fireEvent.click(screen.getByText(LOAD_OLDER));
      await screen.findByText('body b');
      expect(gets().filter((p) => p === '/conversations/c1?cursor=abc123')).toHaveLength(2);
      expect(screen.queryByText('Invalid cursor.')).toBeNull();
    });
    it('sending after loading older keeps the older messages and adds the new one at the bottom', async () => {
      routes['GET /conversations/c1'] = thread([msg('c')], { nextCursor: 'abc123' });
      routes['GET /conversations/c1?cursor=abc123'] = thread([msg('b')]);
      routes['POST /conversations/c1/messages'] = thread([msg('c'), msg('d', { isMine: true, body: 'body d' })], { nextCursor: 'abc123' });
      render(<Thread />);
      await screen.findByText('body c');
      fireEvent.click(screen.getByText(LOAD_OLDER));
      await screen.findByText('body b');
      fireEvent.change(screen.getByLabelText('Message'), { target: { value: 'hi' } });
      fireEvent.click(screen.getByText('Send'));
      await screen.findByText('body d');
      expect(shown()).toEqual(['body b', 'body c', 'body d']);
    });
    it('Refresh returns to the newest page', async () => {
      routes['GET /conversations/c1'] = thread([msg('c')], { nextCursor: 'abc123' });
      routes['GET /conversations/c1?cursor=abc123'] = thread([msg('b')]);
      render(<Thread />);
      await screen.findByText('body c');
      fireEvent.click(screen.getByText(LOAD_OLDER));
      await screen.findByText('body b');
      fireEvent.click(screen.getByText('Refresh'));
      await waitFor(() => expect(shown()).toEqual(['body c']));
      expect(screen.getByText(LOAD_OLDER)).toBeTruthy();
    });
  });
  it('refreshing re-reads the thread without marking it read again', async () => {
    routes['GET /conversations/c1'] = () => thread([msg('m1')]);
    render(<Thread />);
    await screen.findByText('body m1');
    await waitFor(() => expect(posts('/read')).toHaveLength(1));
    fireEvent.click(screen.getByText('Refresh'));
    await waitFor(() => expect(calls.filter((c) => c.method === 'GET' && c.path === '/conversations/c1')).toHaveLength(2));
    expect(posts('/read')).toHaveLength(1);
  });
  it('failing to mark read does not disturb the thread', async () => {
    routes['GET /conversations/c1'] = thread([msg('m1')]);
    routes['POST /conversations/c1/read'] = new ApiError('network', 'offline');
    render(<Thread />);
    expect(await screen.findByText('body m1')).toBeTruthy();
    await waitFor(() => expect(posts('/read')).toHaveLength(1));
    expect(screen.queryByText('offline')).toBeNull();
  });
});
