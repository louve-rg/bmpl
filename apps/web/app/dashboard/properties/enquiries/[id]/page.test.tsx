// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock('next/navigation', () => ({
  useParams: () => ({ id: 'enq1' }),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
}));
vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

import EnquiryDetailPage from './page';

let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  container = null;
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

async function mount() {
  document.body.innerHTML = '<div id="root"></div>';
  container = document.getElementById('root') as HTMLDivElement;
  root = createRoot(container);
  await act(async () => {
    root!.render(<EnquiryDetailPage />);
  });
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
  return container!;
}

function stubFetch404(message: string) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/api/property-seeker/enquiries/enq1')) {
        return new Response(JSON.stringify({ statusCode: 404, message, error: 'Not Found' }), {
          status: 404,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ message: 'not mocked: ' + url }), { status: 404 });
    }),
  );
}

/**
 * MDF-1701: this page collapsed EVERY 404 into the hardcoded string
 * 'Inquiry not found.', discarding whatever the API actually said. Now it
 * shows the API's own message, like every other failure already did.
 */
describe('property-seeker enquiry detail page — a 404 shows the API\'s real message', () => {
  it('renders the API message verbatim, not the old hardcoded string', async () => {
    stubFetch404('This inquiry was withdrawn by its sender.');
    const el = await mount();

    const text = el.textContent ?? '';
    expect(text).toContain('This inquiry was withdrawn by its sender.');
    expect(text).not.toContain('Inquiry not found.');

    const backLink = Array.from(el.querySelectorAll('a')).find((a) => a.textContent === '← My inquiries');
    expect(backLink).toBeTruthy();
    expect(backLink!.getAttribute('href')).toBe('/dashboard/properties/enquiries');
  });

  it('a genuinely-missing inquiry still renders sensibly, worded by the API', async () => {
    stubFetch404('Inquiry not found.');
    const el = await mount();

    const text = el.textContent ?? '';
    expect(text).toContain('Inquiry not found.');
    const backLink = Array.from(el.querySelectorAll('a')).find((a) => a.textContent === '← My inquiries');
    expect(backLink).toBeTruthy();
  });
});
