// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AdminConfirmPickupPanel } from './AdminConfirmPickupPanel';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const apiPost = vi.fn();
vi.mock('../lib/api', () => ({
  api: {
    get: vi.fn(),
    post: (...args: unknown[]) => apiPost(...args),
    patch: vi.fn(),
    del: vi.fn(),
  },
}));

let root: Root | null = null;
let container: HTMLDivElement | null = null;
const onClose = vi.fn();
const onConfirmed = vi.fn(async () => {});

beforeEach(() => {
  apiPost.mockReset();
  onClose.mockClear();
  onConfirmed.mockClear();
});

afterEach(() => {
  if (root) act(() => root!.unmount());
  if (container) container.remove();
  root = null;
  container = null;
});

function mount(extra: { pickupPinAttempts?: number | null; readyForPickupAt?: string | null } = {}) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(
      <AdminConfirmPickupPanel
        vendorOrderId="vo_1"
        orderNumber="ORD-ABC123-V1"
        pickupPinAttempts={extra.pickupPinAttempts}
        readyForPickupAt={extra.readyForPickupAt}
        onClose={onClose}
        onConfirmed={onConfirmed}
      />,
    );
  });
  return container;
}

function findButton(text: string) {
  return Array.from(container!.querySelectorAll('button')).find((b) => b.textContent === text) ?? null;
}

function setValue(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')!.set!;
  act(() => {
    setter.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

function orderNumberInput() {
  return container!.querySelector('input[aria-label="Type the order number to confirm"]') as HTMLInputElement;
}

function reasonInput() {
  return container!.querySelector('textarea') as HTMLTextAreaElement;
}

async function fillValidForm() {
  setValue(reasonInput(), 'Vendor PIN locked after 5 attempts; customer confirmed by phone.');
  setValue(orderNumberInput(), 'ORD-ABC123-V1');
}

/**
 * MDF-ADMIN-CONFIRM-PICKUP: the exact path and payload the API route expects
 * (admin-orders.controller.ts:60-64 — `@RequirePermission('orders.manage')
 * @Post('vendor-orders/:vendorOrderId/confirm-pickup')`, body validated by
 * `pickupOverrideSchema`, `{ reason: string }` only).
 */
describe('AdminConfirmPickupPanel — confirm posts the exact path and payload', () => {
  it('requires both the typed order number and a reason before the button enables', async () => {
    mount();
    const button = findButton('Confirm pickup')!;
    expect(button.hasAttribute('disabled')).toBe(true);

    setValue(reasonInput(), 'PIN is locked out after five bad attempts.');
    expect(button.hasAttribute('disabled')).toBe(true);

    setValue(orderNumberInput(), 'ORD-ABC123-V1');
    expect(button.hasAttribute('disabled')).toBe(false);
  });

  it('posts /admin/orders/vendor-orders/vo_1/confirm-pickup with exactly { reason } once confirmed', async () => {
    apiPost.mockResolvedValueOnce({ id: 'vo_1', status: 'PICKED_UP' });
    mount();
    await fillValidForm();

    await act(async () => {
      findButton('Confirm pickup')!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(apiPost).toHaveBeenCalledTimes(1);
    expect(apiPost).toHaveBeenCalledWith('/admin/orders/vendor-orders/vo_1/confirm-pickup', {
      reason: 'Vendor PIN locked after 5 attempts; customer confirmed by phone.',
    });
    expect(onConfirmed).toHaveBeenCalledTimes(1);
    expect(container!.textContent).toContain('Pickup confirmed');
  });

  it('surfaces the server refusal verbatim and does not call onConfirmed on failure', async () => {
    apiPost.mockRejectedValueOnce({ status: 409, message: 'Cannot confirm pickup for a PICKED_UP order.' });
    mount();
    await fillValidForm();

    await act(async () => {
      findButton('Confirm pickup')!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container!.textContent).toContain('Cannot confirm pickup for a PICKED_UP order.');
    expect(onConfirmed).not.toHaveBeenCalled();
  });
});

/**
 * NEGATIVE / MUTATION CHECK: the button must stay disabled, and the request
 * must never fire, for every way the typed confirmation can be incomplete --
 * not just "empty". Each of these is the exact mistake a reused/loosened
 * match condition would silently pass.
 */
describe('AdminConfirmPickupPanel — typed confirmation must be an exact match (mutation-checked)', () => {
  it('stays disabled on a case-mismatched order number', () => {
    mount();
    setValue(reasonInput(), 'PIN is locked out after five bad attempts.');
    setValue(orderNumberInput(), 'ord-abc123-v1');
    expect(findButton('Confirm pickup')!.hasAttribute('disabled')).toBe(true);
  });

  it('stays disabled on an order number that is merely a prefix of the real one', () => {
    mount();
    setValue(reasonInput(), 'PIN is locked out after five bad attempts.');
    setValue(orderNumberInput(), 'ORD-ABC123');
    expect(findButton('Confirm pickup')!.hasAttribute('disabled')).toBe(true);
  });

  it('stays disabled on an empty reason -- the server\'s own floor is min(1) trimmed, so whitespace-only also fails it', () => {
    mount();
    setValue(orderNumberInput(), 'ORD-ABC123-V1');
    setValue(reasonInput(), '   ');
    expect(findButton('Confirm pickup')!.hasAttribute('disabled')).toBe(true);
  });

  it('enables on a single non-whitespace character -- pickupOverrideSchema has no 4-character floor, unlike OrderResolution\'s cancel/release reason', () => {
    mount();
    setValue(orderNumberInput(), 'ORD-ABC123-V1');
    setValue(reasonInput(), 'x');
    expect(findButton('Confirm pickup')!.hasAttribute('disabled')).toBe(false);
  });

  it('never calls the API while the button is disabled, even if clicked directly', async () => {
    mount();
    setValue(orderNumberInput(), 'ord-abc123-v1'); // wrong case, reason still empty
    await act(async () => {
      findButton('Confirm pickup')!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });
    expect(apiPost).not.toHaveBeenCalled();
  });
});

/**
 * MDF-ADMIN-CONFIRM-PICKUP (lockout context, #1065's consumer): the operator
 * can now tell a legitimate lockout override apart from an arbitrary PIN
 * bypass. This is informational ONLY -- the critical negative below proves
 * it never becomes a gate.
 */
describe('AdminConfirmPickupPanel — pickup PIN lockout context (informational only)', () => {
  it('shows the attempt count as not locked out when attempts is zero', () => {
    mount({ pickupPinAttempts: 0, readyForPickupAt: '2026-11-29T12:00:00.000Z' });
    expect(container!.textContent).toContain('NOT locked out yet (0 of 5 wrong attempts)');
    expect(container!.textContent).toContain('Marked ready for pickup at');
  });

  it('shows the attempt count as locked out at the server\'s own threshold (5, pickup.service.ts:19)', () => {
    mount({ pickupPinAttempts: 5, readyForPickupAt: '2026-11-29T12:00:00.000Z' });
    expect(container!.textContent).toContain('locked out (5 of 5 wrong attempts)');
    expect(container!.textContent).not.toContain('NOT locked out');
  });

  it('renders a not-available line, not "null" or a crash, when both fields are absent (older cached read)', () => {
    mount({});
    expect(container!.textContent).toContain("pickup PIN attempt count isn't available");
    expect(container!.textContent).not.toContain('null');
    expect(container!.textContent).not.toContain('undefined');
  });

  it('renders a not-available line, not "null", when pickupPinAttempts is explicitly null', () => {
    mount({ pickupPinAttempts: null, readyForPickupAt: null });
    expect(container!.textContent).toContain("pickup PIN attempt count isn't available");
    expect(container!.textContent).toContain('Not yet marked ready for pickup');
    expect(container!.textContent).not.toContain('null');
  });

  it('CRITICAL NEGATIVE: the confirm button\'s enabled state is unchanged across attempts=0, attempts=5 (locked), and fields missing', async () => {
    for (const extra of [{ pickupPinAttempts: 0 }, { pickupPinAttempts: 5 }, {}, { pickupPinAttempts: null }]) {
      mount(extra);
      const button = findButton('Confirm pickup')!;
      expect(button.hasAttribute('disabled')).toBe(true); // empty form, same as always
      await fillValidForm();
      expect(button.hasAttribute('disabled')).toBe(false); // full form, same as always -- attempts/lockout never consulted
      act(() => root!.unmount());
      container!.remove();
      root = null;
      container = null;
    }
  });
});
