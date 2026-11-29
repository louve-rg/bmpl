// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import EmployerSegmentError from './error';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  vi.restoreAllMocks();
});

describe('employer segment error boundary', () => {
  it('shows a message and a retry instead of a blank page', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const reset = vi.fn();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(<EmployerSegmentError error={Object.assign(new Error('boom'), { digest: 'abc123' })} reset={reset} />);
    });
    expect(container.textContent).toContain('This page could not be shown');
    expect(container.textContent).toContain('abc123');
    const btn = Array.from(container.querySelectorAll('button')).find((b) => b.textContent === 'Try again')!;
    await act(async () => {
      btn.click();
    });
    expect(reset).toHaveBeenCalledOnce();
  });
});
