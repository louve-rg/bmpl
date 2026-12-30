// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RecipientInstructions } from './RecipientInstructions';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const send = vi.fn();
vi.mock('../../lib/shipping', () => ({ shippingApi: { sendRecipientInstructions: (...a: unknown[]) => send(...a) } }));

let root: Root | null = null;
let el: HTMLDivElement;

async function press() {
  el = document.createElement('div');
  root = createRoot(el);
  act(() => root!.render(<RecipientInstructions reference="BML-1" />));
  await act(async () => el.querySelector('button')!.click());
  return el;
}

afterEach(() => {
  act(() => root!.unmount());
  send.mockReset();
});

describe('RecipientInstructions', () => {
  it('confirms a send and will not let them press again straight away', async () => {
    send.mockResolvedValue({ outcome: 'SENT', retryAfter: '2026-12-29T15:05:00.000Z' });
    await press();
    expect(send).toHaveBeenCalledWith('BML-1');
    expect(el.textContent).toContain('Sent to your recipient');
    expect(el.querySelector('button')!.disabled).toBe(true);
  });

  it('says nothing new was sent during the cooldown', async () => {
    send.mockResolvedValue({ outcome: 'COOLDOWN', retryAfter: '2026-12-29T15:05:00.000Z' });
    await press();
    expect(el.textContent).toContain('Already sent recently');
    expect(el.textContent).not.toContain('Sent to your recipient');
  });

  it('never claims a failed send went out, and lets them try again', async () => {
    send.mockResolvedValue({ outcome: 'SEND_FAILED', retryAfter: null });
    await press();
    expect(el.textContent).toContain('could not send the email');
    expect(el.querySelector('button')!.disabled).toBe(false);
  });

  it("shows the API's reason when it refuses, such as no recipient email", async () => {
    send.mockRejectedValue({ status: 400, message: "Add the recipient's email address before sending instructions." });
    await press();
    expect(el.textContent).toContain("Add the recipient's email address");
  });
});
