// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RecipientContactCorrection } from './RecipientContactCorrection';
import { shippingApi, type ShipmentView } from '../../lib/shipping';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock('../../lib/shipping', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/shipping')>();
  return { ...actual, shippingApi: { ...actual.shippingApi, updateRecipientContact: vi.fn() } };
});

const update = vi.mocked(shippingApi.updateRecipientContact);

function shipment(over: Record<string, unknown> = {}) {
  return {
    reference: 'BML-ABCD2345',
    status: 'AWAITING_PICKUP',
    destination: { name: 'Ana Perez', phone: '+501 600-1111' },
    ...over,
  } as unknown as ShipmentView;
}

let root: Root | null = null;
let container: HTMLDivElement;

function render(s: ShipmentView, onUpdated = vi.fn()) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => root!.render(<RecipientContactCorrection shipment={s} onUpdated={onUpdated} />));
  return onUpdated;
}

const button = (label: string) =>
  [...container.querySelectorAll('button')].find((b) => b.textContent === label)!;
const field = (id: string) => container.querySelector<HTMLInputElement>(`#recipient-${id}`)!;

function open() {
  act(() => button('Correct recipient details').click());
}

function type(id: string, value: string) {
  const input = field(id);
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

async function save() {
  await act(async () => button('Save changes').click());
}

afterEach(() => {
  if (root) act(() => root!.unmount());
  root = null;
  document.body.innerHTML = '';
  update.mockReset();
});

describe('RecipientContactCorrection', () => {
  it.each(['DELIVERED', 'RETURNED', 'REROUTED', 'CANCELLED'])('renders nothing once the shipment is %s', (status) => {
    render(shipment({ status }));
    expect(container.innerHTML).toBe('');
  });

  it('prefills name and phone, and leaves email blank because the sender is never sent it', () => {
    render(shipment());
    open();
    expect(field('name').value).toBe('Ana Perez');
    expect(field('phone').value).toBe('+501 600-1111');
    expect(field('email').value).toBe('');
  });

  it('sends only what changed, hands the updated shipment back and says nothing was sent', async () => {
    const updated = shipment({ destination: { name: 'Ana Perez', phone: '+501 600-1111' } });
    update.mockResolvedValue(updated);
    const onUpdated = render(shipment());
    open();
    type('email', 'ana@example.com');
    await save();

    expect(update).toHaveBeenCalledWith('BML-ABCD2345', { email: 'ana@example.com' });
    expect(onUpdated).toHaveBeenCalledWith(updated);
    expect(container.textContent).toContain('Saved. Share the tracking link with them so they can ask for their code. We may also have emailed it to them.');
    expect(field('email')).toBeNull();
  });

  it('does not call the API when nothing changed', async () => {
    render(shipment());
    open();
    await save();
    expect(update).not.toHaveBeenCalled();
    expect(container.textContent).toContain('Nothing to update.');
  });

  it('does not call the API for an invalid email', async () => {
    render(shipment());
    open();
    type('email', 'not-an-email');
    await save();
    expect(update).not.toHaveBeenCalled();
    expect(container.querySelector('[role="alert"]')).not.toBeNull();
  });

  it("shows the API's refusal and keeps the form open", async () => {
    update.mockRejectedValue({ status: 400, message: "The recipient's email cannot be your own account email." });
    render(shipment());
    open();
    type('email', 'me@example.com');
    await save();
    expect(container.textContent).toContain('cannot be your own account email');
    expect(field('email').value).toBe('me@example.com');
  });
});
