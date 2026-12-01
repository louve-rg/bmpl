// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DriverEligibilityPanel } from './DriverEligibilityPanel';

// react-dom's act() checks this flag; see ServiceAreasSection.test.tsx for the
// same convention (no @testing-library/react dependency in this repo).
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const apiGet = vi.fn();
vi.mock('../../lib/api', () => ({
  api: {
    get: (...args: unknown[]) => apiGet(...args),
  },
}));

let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  document.body.innerHTML = '';
  root = null;
  container = null;
  apiGet.mockReset();
});

async function mount() {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(<DriverEligibilityPanel />);
  });
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
  return container!;
}

/**
 * DRIVER-SELF-ELIGIBILITY: reads `GET /driver/eligibility` and must handle
 * every shape it can send back — including the no-driver-profile trap
 * (`reasonDetails: []` alongside a real `reasons` entry) and OFFLINE as a
 * normal state rather than a warning. See the component's own doc comment.
 */
describe('DriverEligibilityPanel', () => {
  it('says plainly the driver is eligible when the server says so, rather than only ever showing a problem', async () => {
    apiGet.mockResolvedValue({ eligible: true, reasons: [], reasonDetails: [] });
    const el = await mount();
    expect(el.textContent).toContain('You’re eligible for work');
  });

  it('shows OFFLINE as a plain explanation, never a warning, when it is the only reason', async () => {
    apiGet.mockResolvedValue({
      eligible: false,
      reasons: ['driver is not online'],
      reasonDetails: [{ code: 'OFFLINE', message: 'driver is not online' }],
    });
    const el = await mount();
    expect(el.textContent).toContain('You’re offline');
    expect(el.textContent).toContain('driver is not online');
    expect(el.textContent).not.toContain('Why you’re not being offered work');
  });

  it('shows every actionable reason alongside OFFLINE when both apply, never just one', async () => {
    apiGet.mockResolvedValue({
      eligible: false,
      reasons: ['driver is not online', 'no active service areas configured — add at least one district you can deliver in'],
      reasonDetails: [
        { code: 'OFFLINE', message: 'driver is not online' },
        { code: 'NO_SERVICE_AREAS', message: 'no active service areas configured — add at least one district you can deliver in' },
      ],
    });
    const el = await mount();
    expect(el.textContent).toContain('You’re offline');
    expect(el.textContent).toContain('Why you’re not being offered work');
    expect(el.textContent).toContain('no active service areas configured');
  });

  it('shows actionable reasons as a warning, with no OFFLINE note, when the driver is online', async () => {
    apiGet.mockResolvedValue({
      eligible: false,
      reasons: ["driver's licence expired"],
      reasonDetails: [{ code: 'LICENCE_EXPIRED', message: "driver's licence expired" }],
    });
    const el = await mount();
    expect(el.textContent).toContain('Why you’re not being offered work');
    expect(el.textContent).toContain("driver's licence expired");
    expect(el.textContent).not.toContain('You’re offline');
  });

  it('reads the no-profile trap from `reasons`, not the empty `reasonDetails`, so it is never a blank panel', async () => {
    apiGet.mockResolvedValue({ eligible: false, reasons: ['start your driver application first'], reasonDetails: [] });
    const el = await mount();
    expect(el.textContent).toContain('start your driver application first');
  });

  it('renders nothing on a load failure rather than blocking the page it sits on', async () => {
    apiGet.mockRejectedValue({ status: 500, message: 'Something went wrong.' });
    const el = await mount();
    expect(el.textContent).toBe('');
  });
});
