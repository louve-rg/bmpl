// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import DriverServiceAreasPage from './page';

// react-dom's act() checks this flag; see LocationPicker.test.tsx /
// RoutingProposalConfirm.test.tsx for the same convention (no
// @testing-library/react dependency in this repo).
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const apiGet = vi.fn();
const apiPut = vi.fn();
vi.mock('../../../../lib/api', () => ({
  api: {
    get: (...args: unknown[]) => apiGet(...args),
    put: (...args: unknown[]) => apiPut(...args),
    post: vi.fn(),
    patch: vi.fn(),
    del: vi.fn(),
  },
}));

const BASE_DASHBOARD = {
  hasProfile: true,
  roleStatus: 'APPROVED' as const,
  application: null,
  profile: {
    legalName: 'Jane Doe',
    displayName: 'Jane',
    phone: '555-0100',
    homeDistrict: 'BELIZE',
    licenceNumber: 'L1',
    licenceExpiry: null,
    vehicleOwnership: 'OWNED' as const,
    availability: 'OFFLINE' as const,
  },
  vehicles: [],
  serviceAreas: [],
};

let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(() => {
  if (root) act(() => root!.unmount());
  if (container) container.remove();
  root = null;
  container = null;
  apiGet.mockReset();
  apiPut.mockReset();
});

async function mount() {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(<DriverServiceAreasPage />);
  });
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
  return container;
}

/**
 * WEB-1126-AMEND: the old client-side, single-cause "You can't go online
 * yet" block (gated on the dashboard payload's `eligibility.canGoOnline`)
 * is gone from this page -- `DriverEligibilityPanel`, reading the live
 * `GET /driver/eligibility`, is a strict superset of it and is the only
 * eligibility banner here now (see DriverEligibilityPanel.test.tsx for its
 * own coverage of every reason shape).
 */
describe('DriverServiceAreasPage -- the eligibility panel re-reads after a save', () => {
  /**
   * The bug this proves fixed: the panel used to fetch only on mount, so a
   * driver who added their first district ON THIS PAGE kept seeing
   * NO_SERVICE_AREAS until they navigated away and back -- worse than no
   * panel at all, because it looked authoritative and was stale. Asserts
   * the rendered text actually changes, not merely that a refresh callback
   * fired.
   */
  it('stops showing NO_SERVICE_AREAS once a district is saved, without navigating away', async () => {
    let eligibilityCalls = 0;
    const before = {
      eligible: false,
      reasons: ['no active service areas configured — add at least one district you can deliver in'],
      reasonDetails: [
        {
          code: 'NO_SERVICE_AREAS',
          message: 'no active service areas configured — add at least one district you can deliver in',
        },
      ],
    };
    const after = { eligible: true, reasons: [], reasonDetails: [] };
    apiGet.mockImplementation((path: unknown) => {
      if (path === '/driver/eligibility') {
        eligibilityCalls += 1;
        return Promise.resolve(eligibilityCalls === 1 ? before : after);
      }
      return Promise.resolve({ ...BASE_DASHBOARD, serviceAreas: [] });
    });
    apiPut.mockResolvedValue({});

    const el = await mount();
    expect(el.textContent).toContain('no active service areas configured');

    const belize = el.querySelector<HTMLInputElement>('#sa-BELIZE')!;
    await act(async () => {
      belize.click();
    });
    const saveAreas = Array.from(el.querySelectorAll('button')).find((b) => b.textContent === 'Save service areas')!;
    await act(async () => {
      saveAreas.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      // Chain is deeper than a plain save: put -> onDone -> reload (a GET) ->
      // setEligibilityRefreshKey -> panel effect re-runs -> a second GET.
      for (let i = 0; i < 8; i += 1) await Promise.resolve();
    });

    expect(apiPut).toHaveBeenCalledWith('/driver/service-areas', { districts: ['BELIZE'] });
    expect(eligibilityCalls).toBeGreaterThanOrEqual(2);
    expect(el.textContent).not.toContain('no active service areas configured');
    expect(el.textContent).toContain('You’re eligible for work');
  });
});
