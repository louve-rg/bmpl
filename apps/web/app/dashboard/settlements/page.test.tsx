// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const apiGet = vi.fn();
vi.mock('../../../lib/api', () => ({ api: { get: (...a: unknown[]) => apiGet(...a) } }));
const { default: SettlementsPage } = await import('./page');

let root: Root | null = null;
let container: HTMLDivElement | null = null;
afterEach(() => {
  if (root) act(() => root!.unmount());
  container?.remove();
  root = null;
  container = null;
  apiGet.mockReset();
});

async function textFor(totals: unknown) {
  apiGet.mockResolvedValue({ totals, settlements: [] });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(<SettlementsPage />);
  });
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
  return container.textContent ?? '';
}

describe('vendor settlement totals name the currency the data gave (MDF-1746)', () => {
  it('labels a single currency', async () => {
    const t = await textFor({
      pendingMinor: 500,
      postedMinor: 8800,
      byCurrency: [{ currency: 'BZD', pendingMinor: 500, postedMinor: 8800 }],
    });
    expect(t).toContain('BZ$5.00');
    expect(t).toContain('BZ$88.00');
  });

  it('shows one subtotal per currency, never a sum or a zero, when the flat fields are null', async () => {
    const t = await textFor({
      pendingMinor: null,
      postedMinor: null,
      byCurrency: [
        { currency: 'BZD', pendingMinor: 500, postedMinor: 8800 },
        { currency: 'USD', pendingMinor: 700, postedMinor: 1200 },
      ],
    });
    for (const f of ['BZ$5.00', 'BZ$88.00', 'US$7.00', 'US$12.00']) expect(t).toContain(f);
    expect(t).not.toContain('0.00');
    expect(t).not.toContain('100.00');
  });

  it('shows a dash, not a zero, when there is nothing to total', async () => {
    const t = await textFor({ pendingMinor: null, postedMinor: null, byCurrency: [] });
    expect(t).toContain('—');
    expect(t).not.toContain('$');
  });
});
