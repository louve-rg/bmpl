// @vitest-environment jsdom
import { renderToStaticMarkup } from 'react-dom/server';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ExceptionRecovery, RecoveryNotice, type CodeRotated } from './ExceptionRecovery';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const apiPost = vi.fn();
vi.mock('../../lib/api', () => ({
  api: {
    get: vi.fn(),
    post: (...args: unknown[]) => apiPost(...args),
    patch: vi.fn(),
    del: vi.fn(),
  },
}));

let root: Root | null = null;
let container: HTMLDivElement | null = null;
const onResolved = vi.fn(async () => {});

beforeEach(() => {
  apiPost.mockReset();
  onResolved.mockClear();
});

afterEach(() => {
  if (root) act(() => root!.unmount());
  if (container) container.remove();
  root = null;
  container = null;
});

function mount(legKind: 'FIRST_MILE' | 'LINE_HAUL' | 'LAST_MILE' | 'DIRECT' = 'LAST_MILE', stranded = false) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(<ExceptionRecovery legId="leg_1" legKind={legKind} stranded={stranded} onResolved={onResolved} />);
  });
  return container;
}

function findButton(el: HTMLElement, text: string) {
  return Array.from(el.querySelectorAll('button')).find((b) => b.textContent === text) ?? null;
}

async function clickAndFlush(el: HTMLElement) {
  await act(async () => {
    el.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    await Promise.resolve();
    await Promise.resolve();
  });
}

function setValue(el: HTMLTextAreaElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
  act(() => {
    setter.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

/**
 * Requirement 10's gap: `POST legs/:id/resolve-exception` had zero UI callers
 * anywhere. These tests prove the wiring — both resolutions reach the real
 * endpoint with the real body shape, and a refusal shows the server's own
 * sentence verbatim, never a hardcoded one (the standing constraint named in
 * the task).
 */
describe('ExceptionRecovery — both resolutions reachable', () => {
  it('offers both triggers up front for a driver-carried leg', () => {
    const el = mount('LAST_MILE');
    expect(findButton(el, 'Resume')).toBeTruthy();
    expect(findButton(el, 'Release driver')).toBeTruthy();
  });

  it('hides Release driver for a LINE_HAUL leg — a carrier, not a driver, holds it; the server refuses this by name, this just does not offer it', () => {
    const el = mount('LINE_HAUL');
    expect(findButton(el, 'Resume')).toBeTruthy();
    expect(findButton(el, 'Release driver')).toBeFalsy();
  });

  /**
   * TERM-HANDOFF-LOCK-STRANDS-THE-PARCEL-WITH-NO-UNLOCK: "Resume" is step
   * one — it only opens this panel. Stanley's script clicked it, saw no
   * visible change in the page's own text, and concluded Resume did
   * nothing. Moving focus into the note field the instant the panel opens
   * is a signal independent of the panel's own copy (a visible caret, a
   * screen reader announcing the Note label) that something opened and a
   * further action is needed.
   */
  it('moves focus into the note field the instant Resume opens the panel, and says a further step is needed', async () => {
    const el = mount();
    await clickAndFlush(findButton(el, 'Resume')!);

    expect(document.activeElement).toBe(el.querySelector('textarea'));
    expect(el.textContent).toContain('One more step');
  });

  it('RESUME calls resolve-exception with the resolution and note, then reports success and reloads', async () => {
    const el = mount();
    await clickAndFlush(findButton(el, 'Resume')!);

    const textarea = el.querySelector('textarea')!;
    setValue(textarea, 'Flat tyre was fixed, continuing as normal.');

    apiPost.mockResolvedValueOnce({ status: 'READY' });
    await clickAndFlush(findButton(el, 'Resume leg')!);

    expect(apiPost).toHaveBeenCalledWith('/admin/logistics/legs/leg_1/resolve-exception', {
      resolution: 'RESUME',
      note: 'Flat tyre was fixed, continuing as normal.',
    });
    expect(el.textContent).toContain('Leg resumed');
    expect(onResolved).toHaveBeenCalledTimes(1);
  });

  it('RELEASE_DRIVER calls resolve-exception with its own resolution value', async () => {
    const el = mount();
    await clickAndFlush(findButton(el, 'Release driver')!);

    setValue(el.querySelector('textarea')!, 'Driver reported a mechanical breakdown.');

    apiPost.mockResolvedValueOnce({ status: 'READY' });
    await clickAndFlush(findButton(el, 'Release driver')!);

    expect(apiPost).toHaveBeenCalledWith('/admin/logistics/legs/leg_1/resolve-exception', {
      resolution: 'RELEASE_DRIVER',
      note: 'Driver reported a mechanical breakdown.',
    });
    expect(el.textContent).toContain('Driver released');
  });

  it('the submit button stays disabled until a note of at least 4 characters is entered', async () => {
    const el = mount();
    await clickAndFlush(findButton(el, 'Resume')!);

    const submit = findButton(el, 'Resume leg')!;
    expect(submit.hasAttribute('disabled')).toBe(true);

    setValue(el.querySelector('textarea')!, 'ok');
    expect(findButton(el, 'Resume leg')!.hasAttribute('disabled')).toBe(true);

    setValue(el.querySelector('textarea')!, 'Cleared the lockout.');
    expect(findButton(el, 'Resume leg')!.hasAttribute('disabled')).toBe(false);
    expect(apiPost).not.toHaveBeenCalled();
  });

  /**
   * TERM-HANDOFF-LOCK-STRANDS-THE-PARCEL-WITH-NO-UNLOCK: a disabled submit
   * button cannot run submit()'s own err-setting branch, since a disabled
   * button cannot be clicked -- so before this fix, the note-too-short case
   * had NO explanation anywhere, on screen or in the DOM. "Resume sends
   * nothing" is exactly what that reads as to an operator with the parcel
   * in hand.
   */
  it('says why the submit button is disabled before any click is possible, not only after one', async () => {
    const el = mount();
    await clickAndFlush(findButton(el, 'Resume')!);

    // Nothing typed yet.
    expect(el.textContent).toContain('Say how it was resolved.');

    setValue(el.querySelector('textarea')!, 'ok');
    expect(el.textContent).toContain('Say how it was resolved.');
    expect(findButton(el, 'Resume leg')!.hasAttribute('disabled')).toBe(true);

    setValue(el.querySelector('textarea')!, 'Cleared the lockout.');
    expect(el.textContent).not.toContain('Say how it was resolved.');
    expect(apiPost).not.toHaveBeenCalled();
  });

  it('surfaces the server refusal verbatim, never a hardcoded sentence, and does not report success', async () => {
    const el = mount();
    await clickAndFlush(findButton(el, 'Release driver')!);
    setValue(el.querySelector('textarea')!, 'Trying to release anyway.');

    apiPost.mockRejectedValueOnce({
      status: 400,
      message: 'This driver has already collected the parcel, so they cannot be released here. Resume the leg, or cancel the shipment through support.',
    });
    await clickAndFlush(findButton(el, 'Release driver')!);

    expect(el.textContent).toContain('This driver has already collected the parcel');
    expect(el.textContent).not.toContain('Driver released');
    expect(onResolved).not.toHaveBeenCalled();
  });

  it('Cancel returns to the initial two-trigger state without calling the API', async () => {
    const el = mount();
    await clickAndFlush(findButton(el, 'Resume')!);
    expect(el.querySelector('textarea')).toBeTruthy();

    await clickAndFlush(Array.from(el.querySelectorAll('button')).find((b) => b.textContent === 'Cancel')!);

    expect(findButton(el, 'Resume')).toBeTruthy();
    expect(findButton(el, 'Release driver')).toBeTruthy();
    expect(apiPost).not.toHaveBeenCalled();
  });
});

/**
 * WORKER-HUB-LEG-ADMIN-GAPS: `POST legs/:id/recover-stranded` (MDF-1074) had
 * zero UI callers — a leg left EXCEPTION after its own shipment was already
 * returned/rerouted had no button anywhere. These tests prove the third
 * action reaches the real endpoint, never RESUME/RELEASE_DRIVER (both of
 * which the server refuses outright in this exact state), and surfaces a
 * refusal verbatim exactly like the other two resolutions.
 */
describe('ExceptionRecovery — stranded leg offers only Recover', () => {
  it('offers only Recover for a stranded leg, never Resume or Release driver', () => {
    const el = mount('LAST_MILE', true);
    expect(findButton(el, 'Recover this leg')).toBeTruthy();
    expect(findButton(el, 'Resume')).toBeFalsy();
    expect(findButton(el, 'Release driver')).toBeFalsy();
  });

  it('explains why before the operator commits to anything', () => {
    const el = mount('LAST_MILE', true);
    expect(el.textContent).toContain('already resolved another way');
  });

  it('RECOVER_STRANDED calls recover-stranded with the note, then reports success and reloads', async () => {
    const el = mount('LAST_MILE', true);
    await clickAndFlush(findButton(el, 'Recover this leg')!);

    setValue(el.querySelector('textarea')!, 'Shipment was returned; releasing this leg.');

    apiPost.mockResolvedValueOnce({ alreadyRecovered: false });
    await clickAndFlush(findButton(el, 'Recover leg')!);

    expect(apiPost).toHaveBeenCalledWith('/admin/logistics/legs/leg_1/recover-stranded', {
      note: 'Shipment was returned; releasing this leg.',
    });
    expect(el.textContent).toContain('Leg recovered');
    expect(onResolved).toHaveBeenCalledTimes(1);
  });

  it('the Recover submit button stays disabled until a note of at least 4 characters is entered', async () => {
    const el = mount('LAST_MILE', true);
    await clickAndFlush(findButton(el, 'Recover this leg')!);

    const submit = findButton(el, 'Recover leg')!;
    expect(submit.hasAttribute('disabled')).toBe(true);

    setValue(el.querySelector('textarea')!, 'ok');
    expect(findButton(el, 'Recover leg')!.hasAttribute('disabled')).toBe(true);

    setValue(el.querySelector('textarea')!, 'Shipment already returned.');
    expect(findButton(el, 'Recover leg')!.hasAttribute('disabled')).toBe(false);
    expect(apiPost).not.toHaveBeenCalled();
  });

  it('surfaces the server refusal verbatim for a recover-stranded attempt', async () => {
    const el = mount('LAST_MILE', true);
    await clickAndFlush(findButton(el, 'Recover this leg')!);
    setValue(el.querySelector('textarea')!, 'Trying to recover.');

    apiPost.mockRejectedValueOnce({
      status: 400,
      message: 'This leg is not in exception, so there is nothing to recover.',
    });
    await clickAndFlush(findButton(el, 'Recover leg')!);

    expect(el.textContent).toContain('This leg is not in exception, so there is nothing to recover.');
    expect(el.textContent).not.toContain('Leg recovered');
    expect(onResolved).not.toHaveBeenCalled();
  });
});

const text = (legKind: 'FIRST_MILE' | 'LINE_HAUL' | 'LAST_MILE', rotated?: CodeRotated) => {
  const el = document.createElement('div');
  el.innerHTML = renderToStaticMarkup(<RecoveryNotice done="RESUME" legKind={legKind} rotated={rotated} />);
  return el.textContent ?? '';
};

describe('resume confirmation says which codes were replaced (MDF-1886)', () => {
  it('says the next line-haul code was replaced, and who can reveal it, only when the server says so', () => {
    const yes = text('FIRST_MILE', { handoff: true, lineHaulPropagated: true });
    expect(yes).toContain('The next line-haul code was replaced');
    expect(yes).toContain('Once the courier has handed in');
    expect(text('FIRST_MILE', { handoff: true, lineHaulPropagated: false })).not.toMatch(/line-haul/i);
  });

  it('points a line-haul handoff code at logistics.verify and a delivery code at the recipient', () => {
    expect(text('LINE_HAUL', { handoff: true })).toContain('logistics.verify');
    const delivery = text('LAST_MILE', { handoff: true });
    expect(delivery).toContain('The delivery code was replaced');
    expect(delivery).not.toContain('logistics.verify');
  });

  it('says the sender can see a first-mile pickup code', () => {
    expect(text('FIRST_MILE', { pickup: true })).toContain('The sender can see the new one');
  });

  it('says nothing about codes when none was replaced or the API does not report it', () => {
    expect(text('LINE_HAUL', { pickup: false, handoff: false })).not.toMatch(/replaced/);
    expect(text('LINE_HAUL')).not.toMatch(/replaced/);
  });
});
