// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const get = vi.fn();
vi.mock('../../lib/api', () => ({ api: { get: (...a: unknown[]) => get(...a), post: vi.fn() } }));

const { LegAssignModal } = await import('./LegAssignModal');

const DRIVER = { driverProfileId: 'd1', displayName: 'Ana', name: 'Ana R', homeDistrict: 'BELIZE', completedDeliveries: 3, activeJobs: 0, vehicles: [] };
const EXCLUDED = [
  {
    driverProfileId: 'd2',
    name: 'Carlos M',
    displayName: null,
    reasonCode: 'ALREADY_CARRIED_EARLIER_LEG',
    reason: 'This driver already carried leg 1 (FIRST_MILE) of this same shipment.',
  },
];

let root: Root;
let container: HTMLDivElement;
function route(eligible: unknown, excluded: unknown | Error) {
  get.mockImplementation((url: string) => {
    if (url.endsWith('/eligible-drivers')) return Promise.resolve(eligible);
    if (excluded instanceof Error) return Promise.reject(excluded);
    return Promise.resolve(excluded);
  });
}
async function mount(legDistrict?: string | null) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root.render(
      <LegAssignModal legId="leg1" mode="assign" currentOperator={null} legDistrict={legDistrict} onClose={() => {}} onDone={() => {}} />,
    );
  });
  await act(async () => {
    await Promise.resolve();
  });
}
beforeEach(() => {
  get.mockReset();
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('LegAssignModal: why a driver is missing', () => {
  it('nobody eligible but drivers excluded: says drivers exist and gives each server reason verbatim', async () => {
    route([], EXCLUDED);
    await mount();
    expect(container.textContent).toContain('one driver exists');
    expect(container.textContent).toContain('Carlos M');
    expect(container.textContent).toContain('This driver already carried leg 1 (FIRST_MILE) of this same shipment.');
    expect(container.textContent).not.toContain('nobody online in this district');
  });

  it('nobody eligible and nobody excluded: the plain "no driver" message, unchanged', async () => {
    route([], []);
    await mount();
    expect(container.textContent).toContain('nobody online in this district can take it');
    expect(container.querySelector('ul[aria-label="Drivers not listed"]')).toBeNull();
  });

  it('some eligible plus some excluded: dropdown stays, excluded sit in a labelled disclosure', async () => {
    route([DRIVER], EXCLUDED);
    await mount();
    expect(container.querySelector('select')).not.toBeNull();
    expect(container.querySelector('summary')?.textContent).toContain('1 driver not listed, and why');
    expect(container.textContent).toContain('already carried leg 1');
  });

  it('if the excluded endpoint is unavailable, assignment still works and nothing is invented', async () => {
    route([DRIVER], Object.assign(new Error('not found'), { status: 404 }));
    await mount();
    expect(container.querySelector('select')).not.toBeNull();
    expect(container.querySelector('summary')).toBeNull();
    expect(container.textContent).not.toMatch(/not listed|null|undefined/);
  });
});

describe("LegAssignModal: the LEG's own district (MDF-849)", () => {
  it("shows the leg's district as the assignment's own context, separately from a driver's own home district", async () => {
    route([DRIVER], []);
    await mount('CAYO');
    expect(container.textContent).toContain('This leg needs a driver in CAYO');
    // The driver's own declared district is labelled as the driver's,
    // never presented as the leg's — even though it differs from it here
    // (CAYO leg, BELIZE-home driver), exactly the Stanley-found case.
    expect(container.textContent).toContain('home: BELIZE');
  });

  it('says nothing about the district when the API has not deployed the field yet, rather than showing a blank or a literal null', async () => {
    route([DRIVER], []);
    await mount(undefined);
    expect(container.textContent).not.toContain('This leg needs a driver in');
    expect(container.textContent).not.toMatch(/null|undefined/);
  });
});
