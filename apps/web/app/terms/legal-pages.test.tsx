// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock('../../components/landing/Header', () => ({ Header: () => null }));
vi.mock('../../components/landing/Footer', () => ({ Footer: () => null }));

import TermsPage from './page';
import PrivacyPage from '../privacy/page';
import { LEGAL_PLACEHOLDER_NOTICE, LEGAL_SECTION_PLACEHOLDER, PRIVACY_SECTIONS, TERMS_SECTIONS } from '../../lib/legal-placeholder';

let root: Root | null = null;
let host: HTMLDivElement | null = null;
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
});
function render(el: React.ReactElement) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root!.render(el));
  return host;
}

describe.each([
  ['Terms', TermsPage, TERMS_SECTIONS],
  ['Privacy Policy', PrivacyPage, PRIVACY_SECTIONS],
] as const)('%s page', (title, Page, sections) => {
  it('has a title, a structure-created date, the not-binding notice and one heading per section', () => {
    const h = render(<Page />);
    expect(h.querySelector('h1')?.textContent).toBe(title);
    expect(h.textContent).toMatch(/Placeholder structure created: \d{4}-\d{2}-\d{2}/);
    // "Last updated" is the effective date of a policy in force; this page has none.
    expect(h.textContent).not.toContain('Last updated');
    expect(h.querySelector('[role="alert"]')?.textContent).toBe(LEGAL_PLACEHOLDER_NOTICE);
    expect(Array.from(h.querySelectorAll('h2')).map((e) => e.textContent)).toEqual(sections.map((s, i) => `${i + 1}. ${s.heading}`));
  });

  it('every section body is only the one placeholder sentence (no drafted terms)', () => {
    const h = render(<Page />);
    const bodies = Array.from(h.querySelectorAll('section p')).map((p) => p.textContent);
    expect(bodies).toHaveLength(sections.length);
    for (const b of bodies) expect(b).toBe(LEGAL_SECTION_PLACEHOLDER);
  });
});
