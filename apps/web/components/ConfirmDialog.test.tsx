// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConfirmDialog } from './ConfirmDialog';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/**
 * The sprint's own hard rule: verify the DISMISS path, not only confirm — a
 * dialog that cancels anyway on dismiss is worse than no dialog. Every test
 * below that exercises "keep it", Escape or the backdrop asserts onConfirm
 * was never called, not just that onClose was.
 */

let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  document.body.innerHTML = '';
  root = null;
  container = null;
});

function mount(el: React.ReactElement) {
  document.body.innerHTML = '<div id="root"></div>';
  container = document.getElementById('root') as HTMLDivElement;
  root = createRoot(container);
  act(() => root!.render(el));
}

function baseProps(overrides: Partial<Parameters<typeof ConfirmDialog>[0]> = {}) {
  return {
    open: true,
    title: 'Cancel this booking?',
    description: 'This cannot be undone.',
    confirmLabel: 'Cancel booking',
    busy: false,
    onConfirm: vi.fn(),
    onClose: vi.fn(),
    ...overrides,
  };
}

describe('ConfirmDialog', () => {
  it('renders nothing when closed', () => {
    mount(<ConfirmDialog {...baseProps({ open: false })} />);
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
  });

  it('shows the title and description as an accessible alertdialog when open', () => {
    mount(<ConfirmDialog {...baseProps()} />);
    const dialog = document.querySelector('[role="alertdialog"]')!;
    expect(dialog).not.toBeNull();
    expect(dialog.getAttribute('aria-modal')).toBe('true');
    expect(dialog.textContent).toContain('Cancel this booking?');
    expect(dialog.textContent).toContain('This cannot be undone.');
  });

  it('clicking "Keep it" calls onClose and never onConfirm', () => {
    const onConfirm = vi.fn();
    const onClose = vi.fn();
    mount(<ConfirmDialog {...baseProps({ onConfirm, onClose })} />);
    const keepButton = Array.from(document.querySelectorAll('button')).find((b) => b.textContent === 'Keep it')!;
    act(() => keepButton.dispatchEvent(new MouseEvent('click', { bubbles: true })));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it('clicking the confirm button calls onConfirm, not onClose', () => {
    const onConfirm = vi.fn();
    const onClose = vi.fn();
    mount(<ConfirmDialog {...baseProps({ onConfirm, onClose })} />);
    const confirmButton = Array.from(document.querySelectorAll('button')).find((b) => b.textContent === 'Cancel booking')!;
    act(() => confirmButton.dispatchEvent(new MouseEvent('click', { bubbles: true })));
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();
  });

  it('Escape calls onClose and never onConfirm', () => {
    const onConfirm = vi.fn();
    const onClose = vi.fn();
    mount(<ConfirmDialog {...baseProps({ onConfirm, onClose })} />);
    act(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it('a backdrop click calls onClose and never onConfirm; a click inside the panel does not close it', () => {
    const onConfirm = vi.fn();
    const onClose = vi.fn();
    mount(<ConfirmDialog {...baseProps({ onConfirm, onClose })} />);
    const panel = document.querySelector('[role="alertdialog"]') as HTMLElement;
    const backdrop = panel.parentElement!;

    act(() => panel.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })));
    expect(onClose).not.toHaveBeenCalled();

    act(() => backdrop.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it('while busy: both buttons are disabled, Escape is ignored, and a disabled confirm click never reaches onConfirm', () => {
    const onConfirm = vi.fn();
    const onClose = vi.fn();
    mount(<ConfirmDialog {...baseProps({ onConfirm, onClose, busy: true })} />);

    const keepButton = Array.from(document.querySelectorAll('button')).find((b) => b.textContent === 'Keep it') as HTMLButtonElement;
    const confirmButton = Array.from(document.querySelectorAll('button')).find((b) => b.textContent === 'Working…') as HTMLButtonElement;
    expect(keepButton.disabled).toBe(true);
    expect(confirmButton.disabled).toBe(true);

    act(() => confirmButton.dispatchEvent(new MouseEvent('click', { bubbles: true })));
    expect(onConfirm).not.toHaveBeenCalled();

    act(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(onClose).not.toHaveBeenCalled();
  });

  it('a double click on confirm (second click while the first request is still in flight) only ever reaches onConfirm once', () => {
    // Mirrors a real caller: busy flips to true on the first confirm and
    // the dialog re-renders disabled before a second click can land.
    function Harness() {
      const [busy, setBusy] = useState(false);
      const onConfirm = vi.fn(() => setBusy(true));
      return <ConfirmDialog {...baseProps({ onConfirm, busy })} />;
    }
    mount(<Harness />);
    const confirmButton = () => Array.from(document.querySelectorAll('button')).find((b) => !b.disabled && b.textContent !== 'Keep it') as HTMLButtonElement | undefined;

    const first = confirmButton()!;
    act(() => first.dispatchEvent(new MouseEvent('click', { bubbles: true })));
    // After the first click the component is busy; the button either no
    // longer exists in an enabled state or is disabled outright.
    expect(confirmButton()).toBeUndefined();
  });
});
