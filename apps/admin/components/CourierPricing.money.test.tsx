// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import { CourierPricing } from './CourierPricing';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/**
 * Characterization ("oracle") test. Call sites, both in the Save button label:
 * CourierPricing.tsx:89 `money(toMinor(production) || 0)` and
 * `money(toMinor(simulation) || 0)`. The labels above the inputs hard-code
 * "(BZ$)" while the button prints a bare "$".
 */

let root: Root | null = null;

function mount(productionMinor: number, simulationMinor: number) {
  document.body.innerHTML = '<div id="root"></div>';
  root = createRoot(document.getElementById('root')!);
  return act(async () => {
    root!.render(<CourierPricing productionMinor={productionMinor} simulationMinor={simulationMinor} />);
  });
}

async function typeInto(id: string, value: string) {
  const el = document.getElementById(id) as HTMLInputElement;
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  await act(async () => {
    setter.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

const saveLabel = () => document.body.querySelector('button')!.textContent;

afterEach(() => {
  act(() => root?.unmount());
  document.body.innerHTML = '';
  root = null;
});

describe('CourierPricing: Save button money output (characterization)', () => {
  it('prints bare-$ amounts for both rates; labels hard-code BZ$', async () => {
    await mount(123456, 5);
    expect(saveLabel()).toBe('Save (BZ$1234.56 live, BZ$0.05 test)');
    expect((document.getElementById('cp-prod') as HTMLInputElement).value).toBe('1234.56');
    expect((document.getElementById('cp-sim') as HTMLInputElement).value).toBe('0.05');
    const labels = Array.from(document.body.querySelectorAll('label')).map((l) => l.textContent);
    expect(labels).toEqual(['Production rate (BZ$)', 'Simulation rate (BZ$)']);
  });

  it('zero rates', async () => {
    await mount(0, 250000);
    expect(saveLabel()).toBe('Save (BZ$0.00 live, BZ$2500.00 test)');
  });

  it('follows edits; an unparseable entry falls back to $0.00', async () => {
    await mount(0, 0);
    await typeInto('cp-prod', '12.5');
    await typeInto('cp-sim', 'abc');
    expect(saveLabel()).toBe('Save (BZ$12.50 live, BZ$0.00 test)');
  });
});
