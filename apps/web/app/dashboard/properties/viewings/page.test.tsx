// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

const viewings = vi.fn();
const cancelViewing = vi.fn();
vi.mock('../../../../lib/realestate', () => ({
  realEstateApi: {
    seeker: {
      viewings: (...args: unknown[]) => viewings(...args),
      cancelViewing: (...args: unknown[]) => cancelViewing(...args),
    },
  },
  fmtDateOnly: (d: string) => d,
  viewingStatusLabel: (s: string) => s,
}));

const { default: MyViewingsPage } = await import('./page');

function viewing(overrides: Record<string, unknown> = {}) {
  return {
    id: 'viewing1',
    listingId: 'listing1',
    listing: { slug: 'sea-breeze-villa', title: 'Sea Breeze Villa' },
    status: 'REQUESTED',
    requestedDate: '2026-12-10',
    requestedTime: null,
    confirmedDate: null,
    confirmedTime: null,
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
  viewings.mockReset();
  cancelViewing.mockReset();
});

async function mount() {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(<MyViewingsPage />);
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
 * MDF sprint — Edward's own named example: this page had NO confirmation at
 * all before cancelling a viewing request. Clicking "Cancel" called the API
 * directly. Now it opens the shared ConfirmDialog first.
 */
describe('MyViewingsPage — cancel pop-up', () => {
  it('clicking "Cancel" opens a pop-up naming the property, without calling the API', async () => {
    viewings.mockResolvedValue([viewing()]);
    const el = await mount();

    const trigger = Array.from(el.querySelectorAll('button')).find((b) => b.textContent === 'Cancel')!;
    await act(async () => trigger.click());

    const d = dialog();
    expect(d).not.toBeNull();
    expect(d!.textContent).toContain('Sea Breeze Villa');
    expect(cancelViewing).not.toHaveBeenCalled();
  });

  it('dismissing with "Keep request" never calls the API', async () => {
    viewings.mockResolvedValue([viewing()]);
    const el = await mount();
    const trigger = Array.from(el.querySelectorAll('button')).find((b) => b.textContent === 'Cancel')!;
    await act(async () => trigger.click());

    await act(async () => dialogBtn('Keep request').click());

    expect(cancelViewing).not.toHaveBeenCalled();
    expect(dialog()).toBeNull();
  });

  it('dismissing with Escape never calls the API', async () => {
    viewings.mockResolvedValue([viewing()]);
    const el = await mount();
    const trigger = Array.from(el.querySelectorAll('button')).find((b) => b.textContent === 'Cancel')!;
    await act(async () => trigger.click());

    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });

    expect(cancelViewing).not.toHaveBeenCalled();
    expect(dialog()).toBeNull();
  });

  it('confirming calls cancelViewing with this viewing\'s id and reloads the list', async () => {
    viewings.mockResolvedValueOnce([viewing()]);
    cancelViewing.mockResolvedValue({});
    viewings.mockResolvedValueOnce([viewing({ status: 'CANCELLED' })]);
    const el = await mount();
    const trigger = Array.from(el.querySelectorAll('button')).find((b) => b.textContent === 'Cancel')!;
    await act(async () => trigger.click());

    await act(async () => {
      dialogBtn('Cancel viewing request').click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(cancelViewing).toHaveBeenCalledWith('viewing1');
    expect(viewings).toHaveBeenCalledTimes(2);
    expect(dialog()).toBeNull();
  });

  it('a server refusal is shown inside the pop-up, which stays open', async () => {
    viewings.mockResolvedValue([viewing()]);
    cancelViewing.mockRejectedValue({ message: 'This viewing has already been confirmed by the lister.' });
    const el = await mount();
    const trigger = Array.from(el.querySelectorAll('button')).find((b) => b.textContent === 'Cancel')!;
    await act(async () => trigger.click());

    await act(async () => {
      dialogBtn('Cancel viewing request').click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(dialog()).not.toBeNull();
    expect(dialog()!.textContent).toContain('This viewing has already been confirmed by the lister.');
  });

  it('no Cancel control on a terminal viewing', async () => {
    viewings.mockResolvedValue([viewing({ status: 'CANCELLED' })]);
    const el = await mount();
    expect(el.textContent).not.toContain('Cancel');
  });
});
