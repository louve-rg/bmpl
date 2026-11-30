// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PromotionForm, type PromotionDetailsValues } from './PromotionForm';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLDivElement | null = null;
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
});

function render(onSubmit: (v: PromotionDetailsValues) => void) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => {
    root!.render(<PromotionForm campaigns={[]} includeType onSubmit={onSubmit} />);
  });
  return host;
}

describe('PromotionForm — an owner is offered only controls that do something', () => {
  it('has no priority control (ranking is set by the platform and the API ignores it)', () => {
    const el = render(vi.fn());
    expect(el.textContent).not.toMatch(/priority/i);
    expect(el.querySelector('input[type="number"]')).toBeNull();
  });

  it('does not send a priority when saved', () => {
    const onSubmit = vi.fn<(v: PromotionDetailsValues) => void>();
    const el = render(onSubmit);
    const title = el.querySelector('input[maxlength="160"]') as HTMLInputElement;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    act(() => {
      setter.call(title, 'Weekend sale');
      title.dispatchEvent(new Event('input', { bubbles: true }));
    });
    act(() => {
      (el.querySelector('form') as HTMLFormElement).dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(onSubmit).toHaveBeenCalledTimes(1);
    const sent = onSubmit.mock.calls[0]![0];
    expect(sent.title).toBe('Weekend sale');
    expect('priority' in sent).toBe(false);
  });
});
