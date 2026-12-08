// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const post = vi.fn();
vi.mock('../lib/api', () => ({ api: { post: (...a: unknown[]) => post(...a) } }));

const { OrderResolution } = await import('./OrderResolution');

const OPEN = { canCancel: true, cannotCancelReason: null, canRelease: true, cannotReleaseReason: null };
const PAYMENT = {
  id: 'p1',
  paymentNumber: 'PAY-1',
  status: 'AUTHORIZED',
  amountMinor: 5500,
  holds: [{ id: 'h1', status: 'AUTHORIZED', amountMinor: 5500, authorizedAt: null, releasedAt: null }],
};
const VR = [{ vendorName: 'Ambergris Grill', orderNumber: 'ORD-1-V1', reservation: { state: 'HELD', itemsReserved: 2 } }];

let root: Root;
let container: HTMLDivElement;
const onResolved = vi.fn();

type Over = Partial<React.ComponentProps<typeof OrderResolution>>;
async function mount(over: Over = {}) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root.render(
      <OrderResolution
        orderId="o1"
        orderStatus="PENDING"
        canManage
        resolution={OPEN}
        payment={PAYMENT}
        currency="BZD"
        reservationsReleasedAt={null}
        vendorReservations={VR}
        onResolved={onResolved}
        {...over}
      />,
    );
  });
}
const btn = (label: string) => Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.trim() === label);
// The confirmation pop-up is portaled to document.body, outside `container`.
const dialog = () => document.querySelector('[role="alertdialog"]') as HTMLElement | null;
const dialogBtn = (label: string) => Array.from(dialog()!.querySelectorAll('button')).find((b) => b.textContent?.trim() === label);
async function click(el: Element | undefined) {
  await act(async () => {
    el!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    await Promise.resolve();
  });
}
async function type(value: string) {
  const ta = container.querySelector('textarea')!;
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
    setter.call(ta, value);
    ta.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

beforeEach(() => {
  post.mockReset();
  onResolved.mockReset();
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('OrderResolution (WS6)', () => {
  it('shows what the reservation and payment are holding', async () => {
    await mount();
    expect(container.textContent).toContain('2 line(s) of stock held');
    expect(container.textContent).toContain('PAY-1');
  });

  it('offers no controls to an admin without orders.manage, and says why', async () => {
    await mount({ canManage: false });
    expect(btn('Cancel this order')).toBeUndefined();
    expect(container.textContent).toContain('orders.manage');
  });

  it("shows the server's reason when an action is not available, with no button", async () => {
    await mount({ resolution: { ...OPEN, canCancel: false, cannotCancelReason: 'vendor-order v1 has already been picked up — the customer already has the goods' } });
    expect(container.textContent).toContain('already been picked up');
    expect(btn('Cancel this order')).toBeUndefined();
  });

  it('states the money effect before cancelling, and refuses a short reason without calling the API or opening the confirmation pop-up', async () => {
    await mount();
    await click(btn('Cancel this order'));
    expect(container.textContent).toContain('BZ$55.00 held in escrow returns to the customer');
    await type('no');
    await click(btn('Cancel the order'));
    expect(post).not.toHaveBeenCalled();
    expect(container.textContent).toContain('at least 4 characters');
    expect(dialog()).toBeNull();
  });

  it('clicking "Cancel the order" opens a confirmation pop-up first and does not call the API by itself', async () => {
    await mount();
    await click(btn('Cancel this order'));
    await type('Out of stock at vendor');
    await click(btn('Cancel the order'));
    expect(post).not.toHaveBeenCalled();
    const d = dialog();
    expect(d).not.toBeNull();
    expect(d!.textContent).toContain('This cannot be undone');
  });

  it('dismissing the pop-up ("No, keep it open") never calls the API', async () => {
    await mount();
    await click(btn('Cancel this order'));
    await type('Out of stock at vendor');
    await click(btn('Cancel the order'));
    await click(dialogBtn('No, keep it open'));
    expect(post).not.toHaveBeenCalled();
    expect(dialog()).toBeNull();
  });

  it('cancels with the trimmed reason only after confirming in the pop-up, and reloads the order', async () => {
    post.mockResolvedValue({ already: false, holdsReleased: 1, escrowReturnedMinor: 2000 });
    await mount();
    await click(btn('Cancel this order'));
    await type('  Out of stock at vendor  ');
    await click(btn('Cancel the order'));
    await click(dialogBtn('Yes, cancel this order'));
    expect(post).toHaveBeenCalledWith('/admin/orders/o1/cancel', { reason: 'Out of stock at vendor' });
    expect(container.querySelector('[role="status"]')?.textContent).toContain('Order cancelled');
    expect(container.querySelector('[role="status"]')?.textContent).toContain("BZ$20.00 was returned to the customer's wallet.");
    expect(onResolved).toHaveBeenCalledTimes(1);
    expect(dialog()).toBeNull();
  });

  it('second click (already:true, amount null): the unchanged message, no amount, no null/NaN', async () => {
    post.mockResolvedValue({ already: true, holdsReleased: null, escrowReturnedMinor: null });
    await mount();
    await click(btn('Cancel this order'));
    await type('Second click here');
    await click(btn('Cancel the order'));
    await click(dialogBtn('Yes, cancel this order'));
    const msg = container.querySelector('[role="status"]')?.textContent ?? '';
    expect(msg).toBe('Nothing changed: this had already been done.');
    expect(msg).not.toMatch(/\$|null|NaN|returned/);
  });

  it('shows the 409 refusal text verbatim and does not claim success', async () => {
    post.mockRejectedValue({ status: 409, message: 'Cannot cancel this order: vendor-order v1 has already been picked up — the customer already has the goods.' });
    await mount();
    await click(btn('Cancel this order'));
    await type('Customer asked us to');
    await click(btn('Cancel the order'));
    await click(dialogBtn('Yes, cancel this order'));
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('Cannot cancel this order: vendor-order v1 has already been picked up');
    expect(container.querySelector('[role="status"]')).toBeNull();
    expect(onResolved).not.toHaveBeenCalled();
  });

  it('release says the order is NOT cancelled, both before and after', async () => {
    post.mockResolvedValue({ released: true, alreadyReleased: false });
    await mount();
    await click(btn('Release reservations only'));
    expect(container.textContent).toContain('does NOT cancel the order');
    await type('Stock count was wrong');
    await click(btn('Release reservations'));
    expect(post).toHaveBeenCalledWith('/admin/orders/o1/release-reservations', { reason: 'Stock count was wrong' });
    expect(container.querySelector('[role="status"]')?.textContent).toContain('NOT cancelled');
  });

  it('says there is nothing to resolve on an already-cancelled order', async () => {
    await mount({ orderStatus: 'CANCELLED', resolution: { canCancel: false, cannotCancelReason: 'already cancelled', canRelease: false, cannotReleaseReason: 'already released' } });
    expect(container.textContent).toContain('nothing left to resolve');
    expect(btn('Cancel this order')).toBeUndefined();
  });
});
