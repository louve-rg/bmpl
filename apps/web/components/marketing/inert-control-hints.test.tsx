// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const coupons = vi.fn();
vi.mock('../../lib/marketing', async (orig) => {
  const real = await orig<typeof import('../../lib/marketing')>();
  return { ...real, marketingApi: { ...real.marketingApi, coupons: (...a: unknown[]) => coupons(...a) } };
});

const { CouponForm } = await import('./CouponForm');
const { CampaignForm } = await import('./CampaignForm');
const { ScheduleManager } = await import('./ScheduleManager');
const { default: CouponsPage } = await import('../../app/dashboard/business/marketing/coupons/page');

let root: Root | null = null;
let host: HTMLDivElement | null = null;
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
  coupons.mockReset();
});

async function mount(el: React.ReactElement) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(el);
  });
  return host;
}

/** MDF-1329: a marketing control that does nothing yet must say so, not stay silent. */
describe('controls that do not take effect yet say so', () => {
  it('Stackable checkbox: stacking is not applied', async () => {
    const el = await mount(<CouponForm onSubmit={vi.fn()} />);
    expect(el.querySelector('[data-testid="stackable-hint"]')?.textContent).toMatch(/stacking is not applied/i);
  });

  it('Schedules: do not affect delivery yet', async () => {
    const campaign = { id: 'c1', schedules: [] } as never;
    const el = await mount(<ScheduleManager campaign={campaign} onChanged={vi.fn()} />);
    expect(el.querySelector('[data-testid="schedule-hint"]')?.textContent).toMatch(/do not affect delivery yet/i);
  });

  it('Campaign Type and Timezone each carry their own hint', async () => {
    const el = await mount(<CampaignForm onSubmit={vi.fn()} />);
    expect(el.textContent).toMatch(/label only\. It does not change how the campaign is delivered/i);
    expect(el.textContent).toMatch(/Only used for campaign schedules, which do not affect delivery yet/i);
  });

  it('Coupons empty state no longer claims coupons apply to orders; it agrees with the page header', async () => {
    coupons.mockRejectedValue({ status: 403, message: 'No vendor profile.' });
    const el = await mount(<CouponsPage />);
    await act(async () => {
      await Promise.resolve();
    });
    expect(el.textContent).toContain('Coupons are for stores');
    expect(el.textContent).not.toContain('Coupons apply to marketplace orders');
    expect(el.textContent).toMatch(/not yet accepted at checkout/i);
  });
});
