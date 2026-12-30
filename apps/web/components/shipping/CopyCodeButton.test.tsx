// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CopyCodeButton } from './CopyCodeButton';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let container: HTMLDivElement | null = null;
let writeText: ReturnType<typeof vi.fn>;

beforeEach(() => {
  writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, 'clipboard', {
    value: { writeText },
    configurable: true,
  });
});

afterEach(() => {
  if (root) act(() => root!.unmount());
  if (container) container.remove();
  root = null;
  container = null;
  vi.useRealTimers();
});

function mount(code: string) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(<CopyCodeButton code={code} />);
  });
  return container;
}

describe('CopyCodeButton', () => {
  it('copies the exact code to the clipboard and confirms it', async () => {
    const el = mount('4821');
    const button = el.querySelector('button')!;
    expect(button.textContent).toBe('Copy code');

    await act(async () => {
      button.click();
      await Promise.resolve();
    });

    expect(writeText).toHaveBeenCalledWith('4821');
    expect(button.textContent).toBe('Copied');
  });

  it('falls back to the no-op state if the clipboard API throws (blocked/insecure context)', async () => {
    writeText.mockRejectedValueOnce(new Error('blocked'));
    const el = mount('9999');
    const button = el.querySelector('button')!;

    await act(async () => {
      button.click();
      await Promise.resolve();
    });

    // Never crashes, never claims success it didn't have — the code stays
    // visible on screen either way, so this is not a dead end.
    expect(button.textContent).toBe('Copy code');
  });
});
