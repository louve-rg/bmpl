// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SearchFilters } from './SearchFilters';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const push = vi.fn();
vi.mock('next/navigation', () => ({ useRouter: () => ({ push }) }));

let root: Root | null = null;
let host: HTMLDivElement | null = null;
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
  push.mockReset();
});

function mount(initial = {}) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root!.render(<SearchFilters initial={initial} />));
  return host;
}
function type(id: string, value: string) {
  const el = host!.querySelector<HTMLInputElement>(`#${id}`)!;
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  act(() => {
    setter.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
}
const submit = () => act(() => host!.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));

describe('SearchFilters', () => {
  it('a mistyped price is flagged inline and is not sent to the search', () => {
    mount();
    type('re-price-min', 'abc');
    submit();
    expect(push).not.toHaveBeenCalled();
    expect(host!.querySelector('[role="alert"]')!.textContent).toContain('Min. price');
  });

  it('a valid search goes to the URL, and the message clears once the field is edited', () => {
    mount();
    type('re-beds', 'x');
    submit();
    expect(host!.querySelector('[role="alert"]')).not.toBeNull();
    type('re-beds', '3');
    expect(host!.querySelector('[role="alert"]')).toBeNull();
    submit();
    expect(push).toHaveBeenCalledTimes(1);
    expect(push.mock.calls[0]![0]).toContain('bedrooms=3');
  });

  it('offers ONE newest-first option, not two that behave the same', () => {
    mount();
    const labels = Array.from(host!.querySelectorAll<HTMLOptionElement>('#re-sort option')).map((o) => o.textContent);
    expect(labels.filter((l) => l === 'Newest first')).toHaveLength(1);
    expect(labels).not.toContain('Relevance');
  });

  it('a saved search with sort=relevance still opens on that one option', () => {
    mount({ sort: 'relevance' });
    expect(host!.querySelector<HTMLSelectElement>('#re-sort')!.value).toBe('');
  });
});
