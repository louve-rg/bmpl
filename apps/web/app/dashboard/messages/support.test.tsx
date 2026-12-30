// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let search = new URLSearchParams();
const router = { replace: vi.fn(), push: vi.fn() };
vi.mock('next/navigation', () => ({ useRouter: () => router, useSearchParams: () => search }));

const support = vi.fn();
vi.mock('../../../lib/messaging', async () => {
  const actual = await vi.importActual<typeof import('../../../lib/messaging')>('../../../lib/messaging');
  return {
    ...actual,
    messagingApi: {
      ...actual.messagingApi,
      list: () => Promise.resolve([]),
      support: (...args: unknown[]) => support(...args),
    },
  };
});

const { default: MessagesPage } = await import('./page');

const ID = 'cmy9nxud500c0bpqh5osx89ra';
let root: Root | null = null;
let container: HTMLDivElement;

async function mount(query: string) {
  search = new URLSearchParams(query);
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(<MessagesPage />);
  });
}

function type(selector: string, value: string) {
  const el = container.querySelector<HTMLTextAreaElement>(selector)!;
  act(() => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value')!.set!.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

async function send() {
  await act(async () => {
    [...container.querySelectorAll('button')].find((b) => b.textContent === 'Send to support')!.click();
  });
}

afterEach(() => {
  if (root) act(() => root!.unmount());
  root = null;
  document.body.innerHTML = '';
  support.mockReset();
});

describe('support case raised from an order or delivery', () => {
  it('opens the form naming the order and sends the link with the case', async () => {
    support.mockRejectedValue({ status: 500, message: 'x' });
    await mount(`support=ORDER&id=${ID}&ref=BML-ORD-0001`);
    expect(container.textContent).toContain('This request is linked to BML-ORD-0001');
    type('#support-message', 'It has not arrived');
    await send();
    expect(support).toHaveBeenCalledWith({
      subject: 'Help with BML-ORD-0001',
      message: 'It has not arrived',
      relatedType: 'ORDER',
      relatedId: ID,
    });
  });

  it('ignores a link type or id the API would refuse', async () => {
    await mount('support=WALLET&id=nope&ref=X');
    expect(container.querySelector('#support-subject')).toBeNull();
  });

  it('sends no link when support is opened from the Messages header', async () => {
    support.mockRejectedValue({ status: 500, message: 'x' });
    await mount(`support=DELIVERY&id=${ID}&ref=BML-VO-0001`);
    await act(async () => {
      [...container.querySelectorAll('button')].find((b) => b.textContent === 'Contact support')!.click();
    });
    type('#support-subject', 'General question');
    type('#support-message', 'Hello');
    await send();
    expect(support).toHaveBeenCalledWith({ subject: 'General question', message: 'Hello' });
  });
});
