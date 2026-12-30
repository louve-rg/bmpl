// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SenderCollectionCode } from './SenderCollectionCode';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// CopyCodeButton calls navigator.clipboard.writeText (MDF-1840) — stub it so
// every test in this file gets a harmless implementation, not just the ones
// that click it.
beforeEach(() => {
  Object.defineProperty(navigator, 'clipboard', {
    value: { writeText: vi.fn().mockResolvedValue(undefined) },
    configurable: true,
  });
});

let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(() => {
  if (root) act(() => root!.unmount());
  if (container) container.remove();
  root = null;
  container = null;
});

function mount(code: string | null, holdMessage?: string | null) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(<SenderCollectionCode code={code} holdMessage={holdMessage} />);
  });
  return container;
}

describe('SenderCollectionCode', () => {
  it('renders the code and explains what it is for', () => {
    const el = mount('7K3P');
    expect(el.textContent).toContain('7K3P');
    expect(el.textContent).toContain('Collection code');
    expect(el.textContent).toMatch(/pass it on/i);
  });

  // MDF-1840: the sender could see the code but had no way to copy it
  // instead of retyping it when handing it on.
  it('offers a copy button alongside the code', () => {
    const el = mount('7K3P');
    expect(el.querySelector('button')?.textContent).toBe('Copy code');
  });

  it('never offers a copy button once locked out — there is no code to copy', () => {
    const el = mount(null, 'Too many incorrect codes were entered — contact support.');
    expect(el.querySelector('button')).toBeNull();
  });

  it('renders nothing when there is no code and no hold message', () => {
    const el = mount(null);
    expect(el.textContent).toBe('');
    expect(el.childElementCount).toBe(0);
  });

  // MDF-926: before this, a locked-out code simply vanished from this slot
  // with nothing in its place -- the dead-end control the owner ruled out.
  it('renders the hold message in the code\'s own slot once the code has locked out, never the code and the message together', () => {
    const el = mount(null, 'Too many incorrect codes were entered for this collection. Our team needs to confirm it with you directly before it can be completed — contact support.');
    expect(el.textContent).toContain('Collection code');
    expect(el.textContent).toContain('Our team needs to confirm it with you directly');
    expect(el.textContent).not.toMatch(/pass it on/i);

    // MDF-942: that sentence must give a way to act on it, not just name the problem.
    const link = el.querySelector('a');
    expect(link?.getAttribute('href')).toBe('mailto:info@bzemarketplace.com?subject=Collection%20code%20locked');

    // MDF-942, deliberately NOT this component: the sender has no token to
    // re-request -- their code reappears on its own once staff clear the
    // lock. Telling them to "request a new code" would be false guidance.
    expect(el.textContent).not.toMatch(/request a new code/i);
  });
});
