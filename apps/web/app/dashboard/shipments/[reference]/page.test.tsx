// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock('next/navigation', () => ({
  useParams: () => ({ reference: 'SHP-0001' }),
}));
vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

// These subcomponents each need their own real fixture shapes and are
// covered by their own tests — irrelevant to the cancel pop-up this file
// exercises.
vi.mock('../../../../components/shipping/ShipmentJourney', () => ({ ShipmentJourney: () => null }));
vi.mock('../../../../components/shipping/ShareTrackingLink', () => ({ ShareTrackingLink: () => null }));
vi.mock('../../../../components/shipping/SenderCollectionCode', () => ({ SenderCollectionCode: () => null }));
vi.mock('../../../../components/shipping/AvailabilityWindows', () => ({ AvailabilityWindows: () => null }));
vi.mock('../../../../components/shipping/RoutingProposalConfirm', () => ({ RoutingProposalConfirm: () => null }));

const track = vi.fn();
const cancel = vi.fn();
vi.mock('../../../../lib/shipping', () => ({
  shippingApi: {
    track: (...args: unknown[]) => track(...args),
    cancel: (...args: unknown[]) => cancel(...args),
  },
}));

const { default: TrackShipmentPage } = await import('./page');

function shipment(overrides: Record<string, unknown> = {}) {
  return {
    id: 'ship1',
    reference: 'SHP-0001',
    service: 'DOOR_TO_DOOR',
    serviceLabel: 'Door to door',
    status: 'BOOKED',
    statusLabel: 'Booked',
    endsAtHub: false,
    quotedTotalMinor: 1500,
    quotedMinutes: null,
    explanation: null,
    description: null,
    pieces: 1,
    bookedAt: new Date().toISOString(),
    deliveredAt: null,
    cancelledAt: null,
    cancellationReason: null,
    exceptionReason: null,
    origin: {},
    destination: {},
    currentLegSequence: null,
    legs: [{ status: 'PENDING' }],
    custody: [],
    collectionCode: null,
    ...overrides,
  };
}

let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(() => {
  if (root) act(() => root!.unmount());
  if (container) container.remove();
  document.body.innerHTML = '';
  root = null;
  container = null;
  track.mockReset();
  cancel.mockReset();
});

async function mount() {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(<TrackShipmentPage />);
  });
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
  return container;
}

function dialog() {
  return document.querySelector('[role="alertdialog"]') as HTMLElement | null;
}

function dialogBtn(label: string) {
  return Array.from(dialog()!.querySelectorAll('button')).find((b) => b.textContent === label)!;
}

/**
 * MDF sprint — every cancellation gets a confirmation pop-up. This page's
 * "Cancel this shipment" used to go straight to `window.prompt()`: any
 * non-empty answer submitted immediately, with no distinct "are you sure"
 * step and no accessible dialog. Now the button opens the shared
 * `ConfirmDialog`, which carries the reason field, and only the dialog's
 * own confirm button calls the API.
 */
describe('TrackShipmentPage — cancel pop-up', () => {
  it('clicking "Cancel this shipment" opens the pop-up without calling the API', async () => {
    track.mockResolvedValue(shipment());
    const el = await mount();

    const trigger = Array.from(el.querySelectorAll('button')).find((b) => b.textContent === 'Cancel this shipment')!;
    await act(async () => trigger.click());

    expect(dialog()).not.toBeNull();
    expect(cancel).not.toHaveBeenCalled();
  });

  it('dismissing with "Keep this shipment" never calls the API', async () => {
    track.mockResolvedValue(shipment());
    const el = await mount();
    const trigger = Array.from(el.querySelectorAll('button')).find((b) => b.textContent === 'Cancel this shipment')!;
    await act(async () => trigger.click());

    await act(async () => dialogBtn('Keep this shipment').click());

    expect(cancel).not.toHaveBeenCalled();
    expect(dialog()).toBeNull();
  });

  it('confirming with too short a reason shows a validation error and never calls the API', async () => {
    track.mockResolvedValue(shipment());
    const el = await mount();
    const trigger = Array.from(el.querySelectorAll('button')).find((b) => b.textContent === 'Cancel this shipment')!;
    await act(async () => trigger.click());

    const textarea = dialog()!.querySelector('textarea')!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
      setter.call(textarea, 'no');
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => dialogBtn('Cancel this shipment').click());

    expect(cancel).not.toHaveBeenCalled();
    expect(dialog()!.textContent).toContain('Say why');
  });

  it('confirming with a real reason calls the API and replaces the shipment with the server response', async () => {
    track.mockResolvedValue(shipment());
    cancel.mockResolvedValue(shipment({ status: 'CANCELLED', cancelledAt: new Date().toISOString(), cancellationReason: 'Customer called to cancel' }));
    const el = await mount();
    const trigger = Array.from(el.querySelectorAll('button')).find((b) => b.textContent === 'Cancel this shipment')!;
    await act(async () => trigger.click());

    const textarea = dialog()!.querySelector('textarea')!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
      setter.call(textarea, 'Customer called to cancel');
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      dialogBtn('Cancel this shipment').click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(cancel).toHaveBeenCalledWith('ship1', 'Customer called to cancel');
    expect(dialog()).toBeNull();
    expect(el.textContent).not.toContain('Cancel this shipment');
  });

  it('a server refusal is shown inside the pop-up, which stays open', async () => {
    track.mockResolvedValue(shipment());
    cancel.mockRejectedValue({ message: 'A leg is already under way — contact support to cancel this shipment.' });
    const el = await mount();
    const trigger = Array.from(el.querySelectorAll('button')).find((b) => b.textContent === 'Cancel this shipment')!;
    await act(async () => trigger.click());

    const textarea = dialog()!.querySelector('textarea')!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
      setter.call(textarea, 'Customer called to cancel');
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      dialogBtn('Cancel this shipment').click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(dialog()).not.toBeNull();
    expect(dialog()!.textContent).toContain('A leg is already under way');
  });

  it('no cancel affordance once a leg has moved past PENDING/READY', async () => {
    track.mockResolvedValue(shipment({ legs: [{ status: 'IN_PROGRESS' }] }));
    const el = await mount();
    expect(el.textContent).not.toContain('Cancel this shipment');
  });
});

describe('TrackShipmentPage — help with this shipment (MDF-1843)', () => {
  it('links to the support form with the shipment id attached, not the reference', async () => {
    track.mockResolvedValue(shipment());
    const el = await mount();

    const link = Array.from(el.querySelectorAll('a')).find((a) => a.textContent === 'Get help with this shipment');
    expect(link?.getAttribute('href')).toBe('/dashboard/messages?support=SHIPMENT&id=ship1&ref=SHP-0001');
  });
});
