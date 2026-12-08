// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ShipmentCancelPanel } from './ShipmentCancelPanel';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const apiPost = vi.fn();
vi.mock('../../lib/api', () => ({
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
const onCancelled = vi.fn(async () => {});

beforeEach(() => {
  apiPost.mockReset();
  onClose.mockClear();
  onCancelled.mockClear();
});

afterEach(() => {
  if (root) act(() => root!.unmount());
  if (container) container.remove();
  root = null;
  container = null;
});

function mount(custodyTransferred: boolean) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(
      <ShipmentCancelPanel
        shipmentId="ship_1"
        reference="SHP-1001"
        custodyTransferred={custodyTransferred}
        onClose={onClose}
        onCancelled={onCancelled}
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

function referenceInput() {
  return container!.querySelector('input[aria-label="Type the shipment reference to confirm"]') as HTMLInputElement;
}

function reasonInput() {
  return container!.querySelector('textarea') as HTMLTextAreaElement;
}

async function fillValidForm() {
  setValue(reasonInput(), 'Customer called to cancel.');
  setValue(referenceInput(), 'SHP-1001');
}

/**
 * MDF-SHIP-CANCEL: the exact path and payload the API route expects
 * (shipping.controller.ts:1024-1028 — `@RequirePermission('logistics.manage')
 * @Post('shipments/:id/cancel')`, body validated by `cancelShipmentSchema`,
 * `{ reason: string }` only).
 */
describe('ShipmentCancelPanel — confirm posts the exact path and payload', () => {
  it('requires both the typed reference and a reason before the button enables', async () => {
    mount(false);
    const button = findButton('Cancel shipment')!;
    expect(button.hasAttribute('disabled')).toBe(true);

    setValue(reasonInput(), 'Customer called to cancel.');
    expect(button.hasAttribute('disabled')).toBe(true);

    setValue(referenceInput(), 'SHP-1001');
    expect(button.hasAttribute('disabled')).toBe(false);
  });

  it('posts /admin/logistics/shipments/ship_1/cancel with exactly { reason } once confirmed', async () => {
    apiPost.mockResolvedValueOnce({ id: 'ship_1', status: 'CANCELLED' });
    mount(false);
    await fillValidForm();

    await act(async () => {
      findButton('Cancel shipment')!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(apiPost).toHaveBeenCalledTimes(1);
    expect(apiPost).toHaveBeenCalledWith('/admin/logistics/shipments/ship_1/cancel', { reason: 'Customer called to cancel.' });
    expect(onCancelled).toHaveBeenCalledTimes(1);
    expect(container!.textContent).toContain('Shipment cancelled');
  });

  it('surfaces the server refusal verbatim and does not call onCancelled on failure', async () => {
    apiPost.mockRejectedValueOnce({ status: 400, message: 'That shipment has already been delivered and cannot be cancelled.' });
    mount(false);
    await fillValidForm();

    await act(async () => {
      findButton('Cancel shipment')!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container!.textContent).toContain('That shipment has already been delivered and cannot be cancelled.');
    expect(onCancelled).not.toHaveBeenCalled();
  });
});

/**
 * NEGATIVE / MUTATION CHECK: the button must stay disabled, and the request
 * must never fire, for every way the typed confirmation can be incomplete —
 * not just "empty". Each of these is the exact mistake a reused/loosened
 * match condition would silently pass.
 */
describe('ShipmentCancelPanel — typed confirmation must be an exact match (mutation-checked)', () => {
  it('stays disabled on a case-mismatched reference', () => {
    mount(false);
    setValue(reasonInput(), 'Customer called to cancel.');
    setValue(referenceInput(), 'shp-1001');
    expect(findButton('Cancel shipment')!.hasAttribute('disabled')).toBe(true);
  });

  it('stays disabled on a reference that is merely a prefix of the real one', () => {
    mount(false);
    setValue(reasonInput(), 'Customer called to cancel.');
    setValue(referenceInput(), 'SHP-100');
    expect(findButton('Cancel shipment')!.hasAttribute('disabled')).toBe(true);
  });

  it('stays disabled on a reason below the 4-character floor the API itself enforces', () => {
    mount(false);
    setValue(referenceInput(), 'SHP-1001');
    setValue(reasonInput(), 'no');
    expect(findButton('Cancel shipment')!.hasAttribute('disabled')).toBe(true);
  });

  it('never calls the API while the button is disabled, even if clicked directly', async () => {
    mount(false);
    setValue(referenceInput(), 'shp-1001'); // wrong case, reason still empty
    await act(async () => {
      findButton('Cancel shipment')!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });
    expect(apiPost).not.toHaveBeenCalled();
  });
});

describe('ShipmentCancelPanel — custody-based messaging mirrors the server\'s own refund decision (BMPL-183), informational only', () => {
  it('tells the operator the fee stands (no refund) when custody has already transferred', () => {
    mount(true);
    expect(container!.textContent).toMatch(/will NOT refund it/);
  });

  it('tells the operator the held payment will be released when custody has not transferred', () => {
    mount(false);
    expect(container!.textContent).toMatch(/full held payment will be released/);
  });

  it('does not gate the button on custodyTransferred either way — staff cancelling a moving shipment is the point of this control', () => {
    mount(true);
    setValue(reasonInput(), 'Customer called to cancel.');
    setValue(referenceInput(), 'SHP-1001');
    expect(findButton('Cancel shipment')!.hasAttribute('disabled')).toBe(false);
  });
});

describe('ShipmentCancelPanel — accessibility (MDF sprint: platform-wide cancellation confirmation)', () => {
  it('Escape dismisses the panel and never calls the API', async () => {
    mount(false);
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(apiPost).not.toHaveBeenCalled();
  });

  it('is a labelled, focus-trapped dialog — everything outside it is inert while open', () => {
    document.body.innerHTML = '<button id="outside">Outside</button>';
    mount(false);
    expect(document.getElementById('outside')!.hasAttribute('inert')).toBe(true);
    expect(container!.querySelector('[role="dialog"]')).not.toBeNull();
  });
});
