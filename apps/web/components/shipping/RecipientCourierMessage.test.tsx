// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RecipientCourierMessage } from './RecipientCourierMessage';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const incomingCourierConversation = vi.fn();
const openIncomingCourierConversation = vi.fn();
const push = vi.fn();
vi.mock('next/navigation', () => ({ useRouter: () => ({ push }) }));
vi.mock('../../lib/shipping', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/shipping')>();
  return {
    ...actual,
    shippingApi: {
      ...actual.shippingApi,
      incomingCourierConversation: (...args: unknown[]) => incomingCourierConversation(...args),
      openIncomingCourierConversation: (...args: unknown[]) => openIncomingCourierConversation(...args),
    },
  };
});

let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(() => {
  if (root) act(() => root!.unmount());
  if (container) container.remove();
  root = null;
  container = null;
  incomingCourierConversation.mockReset();
  openIncomingCourierConversation.mockReset();
  push.mockReset();
});

async function render(reference: string) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(<RecipientCourierMessage reference={reference} />);
  });
}

describe('RecipientCourierMessage', () => {
  async function press() {
    const button = container!.querySelector('button')!;
    await act(async () => {
      button.click();
    });
  }

  it('offers the open courier conversation without joining it on view', async () => {
    incomingCourierConversation.mockResolvedValue({ conversationId: 'conv-123' });
    await render('BML-1');
    expect(container!.querySelector('button')?.textContent).toBe('Message your courier');
    expect(incomingCourierConversation).toHaveBeenCalledWith('BML-1');
    expect(openIncomingCourierConversation).not.toHaveBeenCalled();
  });

  it('joins the conversation when pressed, then opens it', async () => {
    incomingCourierConversation.mockResolvedValue({ conversationId: 'conv-123' });
    openIncomingCourierConversation.mockResolvedValue({ id: 'conv-123' });
    await render('BML-1');
    await press();
    expect(openIncomingCourierConversation).toHaveBeenCalledWith('BML-1');
    expect(push).toHaveBeenCalledWith('/dashboard/messages?c=conv-123');
  });

  it('still opens the conversation when joining fails', async () => {
    incomingCourierConversation.mockResolvedValue({ conversationId: 'conv-123' });
    openIncomingCourierConversation.mockRejectedValue(new Error('nope'));
    await render('BML-1');
    await press();
    expect(push).toHaveBeenCalledWith('/dashboard/messages?c=conv-123');
  });

  it('renders nothing when no conversation is open yet', async () => {
    incomingCourierConversation.mockResolvedValue({ conversationId: null });
    await render('BML-1');
    expect(container!.innerHTML).toBe('');
  });

  it('renders nothing when the lookup fails', async () => {
    incomingCourierConversation.mockRejectedValue(new Error('nope'));
    await render('BML-1');
    expect(container!.innerHTML).toBe('');
  });
});
