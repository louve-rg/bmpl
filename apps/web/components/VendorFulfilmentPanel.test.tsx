// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/**
 * VEND-ORDER-DECLINE: the vendor's self-service way to say they cannot
 * fulfil THIS vendor-order, now that POST /vendor/orders/:id/decline exists
 * (#929). Closes the sharp edge Stanley found -- once "Start preparing" is
 * pressed the customer's own cancel window is gone, so until this control
 * existed nobody could stop the order from here.
 *
 * Pins: the control is hidden once the goods are already collected (status
 * PICKED_UP, or deliveryStatus DELIVERED) -- it must not be offered and then
 * refused by the API's own collected-check; the optional reason is sent
 * trimmed, or omitted entirely when blank; a confirm dialog gates the actual
 * call; a failed decline shows the real error and the control stays open for
 * another try; a successful decline calls onChanged so the page re-fetches
 * the real state rather than the panel guessing a new one.
 */

const apiPost = vi.fn();
vi.mock('../lib/api', () => ({ api: { post: (...a: unknown[]) => apiPost(...a), get: vi.fn() } }));

import { VendorFulfilmentPanel } from './VendorFulfilmentPanel';

let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  document.body.innerHTML = '';
  root = null;
  container = null;
  apiPost.mockReset();
  vi.restoreAllMocks();
});

async function render(status: string, deliveryStatus: string | null = null) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  const onChanged = vi.fn();
  await act(async () => {
    root!.render(
      <VendorFulfilmentPanel
        vendorOrderId="vo-1"
        status={status as never}
        deliveryStatus={deliveryStatus}
        onChanged={onChanged}
      />,
    );
  });
  return { onChanged };
}

function button(text: string): HTMLButtonElement | null {
  return Array.from(container!.querySelectorAll('button')).find((b) => b.textContent === text) ?? null;
}

async function click(b: HTMLButtonElement) {
  await act(async () => {
    b.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
}

function setValue(el: HTMLTextAreaElement, value: string) {
  const nativeSetter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')!.set!;
  nativeSetter.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
}

describe('decline control — availability', () => {
  it('PENDING shows the decline entry point', async () => {
    await render('PENDING');
    expect(button('Can’t fulfil this order?')).not.toBeNull();
  });

  it('PREPARING shows the decline entry point', async () => {
    await render('PREPARING');
    expect(button('Can’t fulfil this order?')).not.toBeNull();
  });

  it('READY_FOR_PICKUP (not yet collected) still shows the decline entry point', async () => {
    await render('READY_FOR_PICKUP', 'PENDING_ASSIGNMENT');
    expect(button('Can’t fulfil this order?')).not.toBeNull();
  });

  it('READY_FOR_PICKUP with the delivery already DELIVERED hides decline -- matches the API collected-check', async () => {
    await render('READY_FOR_PICKUP', 'DELIVERED');
    expect(button('Can’t fulfil this order?')).toBeNull();
  });

  it('PICKED_UP hides decline', async () => {
    await render('PICKED_UP');
    expect(button('Can’t fulfil this order?')).toBeNull();
  });

  it('CANCELLED renders nothing at all, decline included', async () => {
    await render('CANCELLED');
    expect(container!.textContent).toBe('');
  });
});

describe('decline control — submitting', () => {
  it('opens a reason field on click, and does not call the API until confirmed and submitted', async () => {
    await render('PENDING');
    await click(button('Can’t fulfil this order?')!);
    expect(container!.querySelector('#decline-reason')).not.toBeNull();
    expect(apiPost).not.toHaveBeenCalled();
  });

  it('a declined confirm() dialog aborts — no API call, control stays open', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(false);
    await render('PENDING');
    await click(button('Can’t fulfil this order?')!);
    await click(button('Decline order')!);
    expect(apiPost).not.toHaveBeenCalled();
  });

  it('confirming with a reason posts the trimmed reason and calls onChanged on success', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    apiPost.mockResolvedValueOnce({ id: 'vo-1', status: 'CANCELLED' });
    const { onChanged } = await render('PENDING');
    await click(button('Can’t fulfil this order?')!);
    const textarea = container!.querySelector<HTMLTextAreaElement>('#decline-reason')!;
    await act(async () => setValue(textarea, '  Out of stock  '));
    await click(button('Decline order')!);
    expect(apiPost).toHaveBeenCalledWith('/vendor/orders/vo-1/decline', { reason: 'Out of stock' });
    expect(onChanged).toHaveBeenCalledTimes(1);
  });

  it('confirming with a blank reason omits it rather than sending whitespace', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    apiPost.mockResolvedValueOnce({ id: 'vo-1', status: 'CANCELLED' });
    await render('PENDING');
    await click(button('Can’t fulfil this order?')!);
    await click(button('Decline order')!);
    expect(apiPost).toHaveBeenCalledWith('/vendor/orders/vo-1/decline', { reason: undefined });
  });

  it('a 409 refusal (already collected) shows the real API message and does not call onChanged', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    apiPost.mockRejectedValueOnce({
      status: 409,
      message: 'Cannot decline this order: it has already been collected — the customer already has the goods.',
    });
    const { onChanged } = await render('PENDING');
    await click(button('Can’t fulfil this order?')!);
    await click(button('Decline order')!);
    expect(container!.textContent).toContain('it has already been collected');
    expect(onChanged).not.toHaveBeenCalled();
    // the control stays open for the vendor to re-read the reason or give up
    expect(container!.querySelector('#decline-reason')).not.toBeNull();
  });

  it('"Never mind" closes the control without calling the API', async () => {
    await render('PENDING');
    await click(button('Can’t fulfil this order?')!);
    await click(button('Never mind')!);
    expect(container!.querySelector('#decline-reason')).toBeNull();
    expect(apiPost).not.toHaveBeenCalled();
  });
});
