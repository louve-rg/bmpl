// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));

import RegisterPage from './page';

it('the required consent links open the Terms and Privacy pages in a new tab, so the form is not lost', () => {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  act(() => root.render(<RegisterPage />));
  const a = (text: string) => Array.from(host.querySelectorAll('a')).find((l) => l.textContent === text);
  expect(a('Terms')?.getAttribute('href')).toBe('/terms');
  expect(a('Terms')?.getAttribute('target')).toBe('_blank');
  expect(a('Terms')?.getAttribute('rel')).toContain('noopener');
  expect(a('Privacy Policy')?.getAttribute('href')).toBe('/privacy');
  expect(a('Privacy Policy')?.getAttribute('target')).toBe('_blank');
  expect(host.querySelector('a[href="#"]')).toBeNull();
  act(() => root.unmount());
});
