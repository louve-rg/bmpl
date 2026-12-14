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

const { EnquiryThread } = await import('./ListerEnquiries');

function detail(overrides: Record<string, unknown> = {}) {
  return {
    id: 'enquiry1',
    listing: { title: 'Sea Breeze Villa', slug: 'sea-breeze-villa' },
    type: 'GENERAL',
    status: 'OPEN',
    message: 'Is this still available?',
    contactPhone: null,
    enquirer: { name: 'Jo Example', email: 'jo@example.com' },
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
});

async function mount(api: { enquiry: ReturnType<typeof vi.fn>; closeEnquiry: ReturnType<typeof vi.fn>; replyEnquiry: ReturnType<typeof vi.fn> }) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(
      <EnquiryThread
        api={api as never}
        id="enquiry1"
        eyebrow="Property owner"
        listPath="/dashboard/property-owner/enquiries"
        onForbidden={() => {}}
      />,
    );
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
 * MDF sprint — this surface had NO confirmation at all before closing an
 * inquiry. Clicking "Close inquiry" called the API directly. Now it opens
 * the shared ConfirmDialog first.
 */
describe('EnquiryThread — close-inquiry pop-up', () => {
  function makeApi(overrides: { enquiry?: ReturnType<typeof vi.fn>; closeEnquiry?: ReturnType<typeof vi.fn> } = {}) {
    return {
      enquiry: overrides.enquiry ?? vi.fn().mockResolvedValue(detail()),
      closeEnquiry: overrides.closeEnquiry ?? vi.fn().mockResolvedValue(detail({ status: 'CLOSED' })),
      replyEnquiry: vi.fn(),
    };
  }

  it('clicking "Close inquiry" opens a pop-up naming the property, without calling the API', async () => {
    const api = makeApi();
    const el = await mount(api);

    const trigger = Array.from(el.querySelectorAll('button')).find((b) => b.textContent === 'Close inquiry')!;
    await act(async () => trigger.click());

    const d = dialog();
    expect(d).not.toBeNull();
    expect(d!.textContent).toContain('Sea Breeze Villa');
    expect(api.closeEnquiry).not.toHaveBeenCalled();
  });

  it('dismissing with "Keep it open" never calls the API', async () => {
    const api = makeApi();
    const el = await mount(api);
    const trigger = Array.from(el.querySelectorAll('button')).find((b) => b.textContent === 'Close inquiry')!;
    await act(async () => trigger.click());

    await act(async () => dialogBtn('Keep it open').click());

    expect(api.closeEnquiry).not.toHaveBeenCalled();
    expect(dialog()).toBeNull();
  });

  it('dismissing with Escape never calls the API', async () => {
    const api = makeApi();
    const el = await mount(api);
    const trigger = Array.from(el.querySelectorAll('button')).find((b) => b.textContent === 'Close inquiry')!;
    await act(async () => trigger.click());

    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });

    expect(api.closeEnquiry).not.toHaveBeenCalled();
    expect(dialog()).toBeNull();
  });

  it('confirming calls closeEnquiry with this inquiry\'s id and updates the view', async () => {
    const api = makeApi();
    const el = await mount(api);
    const trigger = Array.from(el.querySelectorAll('button')).find((b) => b.textContent === 'Close inquiry')!;
    await act(async () => trigger.click());

    await act(async () => {
      dialogBtn('Close inquiry').click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(api.closeEnquiry).toHaveBeenCalledWith('enquiry1');
    expect(dialog()).toBeNull();
    expect(el.textContent).not.toContain('Close inquiry');
  });

  it('a server refusal is shown inside the pop-up, which stays open', async () => {
    const api = makeApi({ closeEnquiry: vi.fn().mockRejectedValue({ message: 'This inquiry was already closed.' }) });
    const el = await mount(api);
    const trigger = Array.from(el.querySelectorAll('button')).find((b) => b.textContent === 'Close inquiry')!;
    await act(async () => trigger.click());

    await act(async () => {
      dialogBtn('Close inquiry').click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(dialog()).not.toBeNull();
    expect(dialog()!.textContent).toContain('This inquiry was already closed.');
  });

  it('no Close inquiry control once the inquiry is already closed', async () => {
    const api = makeApi({ enquiry: vi.fn().mockResolvedValue(detail({ status: 'CLOSED' })) });
    const el = await mount(api);
    expect(el.textContent).not.toContain('Close inquiry');
  });
});

/**
 * MDF-1701: EnquiryThread collapsed EVERY 404 into the hardcoded string
 * 'Inquiry not found.', discarding whatever the API actually said. Now it
 * shows the API's own message, like every other failure already did.
 */
describe('EnquiryThread — a 404 shows the API\'s real message', () => {
  it('renders the API message verbatim, not the old hardcoded string', async () => {
    const api = {
      enquiry: vi.fn().mockRejectedValue({ status: 404, message: 'This inquiry was withdrawn by its sender.' }),
      closeEnquiry: vi.fn(),
      replyEnquiry: vi.fn(),
    };
    const el = await mount(api);
    expect(el.textContent).toContain('This inquiry was withdrawn by its sender.');
    expect(el.textContent).not.toContain('Inquiry not found.');

    const backLink = Array.from(el.querySelectorAll('a')).find((a) => a.textContent === '← Inquiries');
    expect(backLink).toBeTruthy();
  });

  it('a genuinely-missing inquiry still renders sensibly, worded by the API', async () => {
    const api = {
      enquiry: vi.fn().mockRejectedValue({ status: 404, message: 'Inquiry not found.' }),
      closeEnquiry: vi.fn(),
      replyEnquiry: vi.fn(),
    };
    const el = await mount(api);
    expect(el.textContent).toContain('Inquiry not found.');
  });
});
