// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DashboardNavList } from './DashboardNavList';
import type { MeView } from '../../lib/types';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/**
 * MDF-526: a carrier applicant's own pending application must be findable
 * from the nav before the SHIPPING_PROVIDER role is approved — see
 * `useCarrierApplicationStatus` and `visibleRoleGroupsWithOverrides`. These
 * tests exercise the composed behaviour; the underlying pure functions have
 * their own unit tests in dashboard-nav.test.ts and shipping-provider.test.ts.
 */

// Stable reference across renders -- a fresh object literal from useRouter()
// on every call would make the hook's effect (deps include `router`) look
// like it changed every render and re-run forever (BMPL-380's own hazard).
const router = { push: vi.fn() };
// MDF-777: a mutable mock so a test can simulate being on a page outside
// BASE_NAV -- every existing test keeps today's unchanged default ('/dashboard',
// BASE_NAV's own Overview href) unless it explicitly overrides this.
const pathname = vi.fn(() => '/dashboard');
vi.mock('next/navigation', () => ({ usePathname: () => pathname(), useRouter: () => router }));

const apiGet = vi.fn();
vi.mock('../../lib/api', () => ({
  api: { get: (...args: unknown[]) => apiGet(...args) },
}));

function meWith(roles: MeView['roles']): MeView {
  return {
    id: 'u1',
    email: 'carrier@example.com',
    firstName: 'C',
    lastName: 'A',
    phone: null,
    district: null,
    addressLine1: null,
    addressLine2: null,
    city: null,
    avatarUrl: null,
    avatarStatus: 'NONE',
    avatarPendingUrl: null,
    avatarRejectedReason: null,
    avatarRequired: false,
    status: 'ACTIVE',
    emailVerified: true,
    activeRole: 'CUSTOMER',
    roles,
  };
}

let root: Root | null = null;
let container: HTMLDivElement | null = null;

beforeEach(() => {
  apiGet.mockReset();
  router.push.mockReset();
  pathname.mockReturnValue('/dashboard');
});

afterEach(() => {
  if (root) act(() => root!.unmount());
  if (container) container.remove();
  root = null;
  container = null;
});

async function mount(me: MeView) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(<DashboardNavList me={me} unread={0} />);
  });
  // Let every chained call the nav makes settle before the test continues. usePropertySeekerActivity
  // keeps a module-level in-flight request that only clears when it settles; if a test ends first,
  // the next test's mount shares the previous test's (stale) request. Microtask turns, not timers,
  // so it also works under vi.useFakeTimers().
  await act(async () => {
    for (let i = 0; i < 25; i++) await Promise.resolve();
  });
  return container;
}

describe('DashboardNavList — Carrier group (MDF-526)', () => {
  it('is hidden for a user who never started a carrier profile', async () => {
    apiGet.mockImplementation((path: string) => (path === '/shipping/provider/profile' ? Promise.resolve(null) : Promise.resolve([])));
    const c = await mount(meWith([{ roleCode: 'CUSTOMER', label: 'Customer', status: 'APPROVED', isSelectable: true }]));

    expect(c.textContent).not.toMatch(/Carrier/);
  });

  it('is shown, labelled Pending, for a PENDING application before role approval', async () => {
    apiGet.mockImplementation((path: string) =>
      path === '/shipping/provider/profile' ? Promise.resolve({ id: 'p1', status: 'PENDING' }) : Promise.resolve([]),
    );
    const c = await mount(meWith([{ roleCode: 'CUSTOMER', label: 'Customer', status: 'APPROVED', isSelectable: true }]));

    expect(c.textContent).toMatch(/Carrier/);
    expect(c.textContent).toMatch(/Pending/);
  });

  it('drops the pending badge once the SHIPPING_PROVIDER role itself is approved', async () => {
    apiGet.mockImplementation((path: string) =>
      path === '/shipping/provider/profile' ? Promise.resolve({ id: 'p1', status: 'APPROVED' }) : Promise.resolve([]),
    );
    const c = await mount(
      meWith([
        { roleCode: 'CUSTOMER', label: 'Customer', status: 'APPROVED', isSelectable: true },
        { roleCode: 'SHIPPING_PROVIDER', label: 'Carrier', status: 'APPROVED', isSelectable: true },
      ]),
    );

    expect(c.textContent).toMatch(/Carrier/);
    expect(c.textContent).not.toMatch(/Pending/);
    expect(c.textContent).not.toMatch(/Role pending/);
  });

  it('shows a REJECTED application\'s own status rather than a generic "pending" label', async () => {
    apiGet.mockImplementation((path: string) =>
      path === '/shipping/provider/profile' ? Promise.resolve({ id: 'p1', status: 'REJECTED' }) : Promise.resolve([]),
    );
    const c = await mount(meWith([{ roleCode: 'CUSTOMER', label: 'Customer', status: 'APPROVED', isSelectable: true }]));

    expect(c.textContent).toMatch(/Carrier/);
    expect(c.textContent).toMatch(/Rejected/);
  });
});

/**
 * TERM-11: terminal staff hold no account role code at all, so "Terminal" can
 * only ever appear through this same forced-visible override shape MDF-526
 * built for Carrier -- see useTerminalMembership and the empty `requires: []`
 * on the Terminal entry in dashboard-nav-items.ts.
 */
describe('DashboardNavList — Terminal group (TERM-11)', () => {
  it('is hidden for a user with no active terminal company membership', async () => {
    apiGet.mockImplementation((path: string) => (path === '/terminal/me' ? Promise.reject({ status: 403 }) : Promise.resolve([])));
    const c = await mount(meWith([{ roleCode: 'CUSTOMER', label: 'Customer', status: 'APPROVED', isSelectable: true }]));

    expect(c.textContent).not.toMatch(/Terminal/);
  });

  it('is shown for an active terminal company member, even though no account role grants it', async () => {
    apiGet.mockImplementation((path: string) =>
      path === '/terminal/me'
        ? Promise.resolve({ companyId: 'co_1', companyName: 'Tropic Air', memberRole: 'OPERATOR', locations: [] })
        : Promise.resolve([]),
    );
    const c = await mount(meWith([{ roleCode: 'CUSTOMER', label: 'Customer', status: 'APPROVED', isSelectable: true }]));

    expect(c.textContent).toMatch(/Terminal/);
    expect(c.textContent).toMatch(/Terminal Workspace/);
  });

  /**
   * F-NAV: Stanley drove the real product as an invited Manager and landed
   * on the ordinary customer dashboard with the only route to the workspace
   * a COLLAPSED "Terminal" group below ~18 customer items, below the fold
   * at 1280x900. `textContent` matching "Terminal Workspace" (the test
   * above) does not prove the link is actually reachable without a click --
   * jsdom still includes a `hidden`-classed element's text, which is
   * exactly how this stayed uncaught. This checks the real rendered state:
   * the group's own item container must NOT carry the `hidden` class the
   * collapsed state applies (DashboardNavList.tsx's isOpen/render), with
   * the mocked pathname ('/dashboard', mocked at the top of this file) NOT
   * inside the Terminal group at all -- proving membership alone opens it,
   * not happening to already be on one of its pages.
   */
  it('the Terminal group is expanded by default for a member -- not collapsed behind a click (F-NAV)', async () => {
    apiGet.mockImplementation((path: string) =>
      path === '/terminal/me'
        ? Promise.resolve({ companyId: 'co_1', companyName: 'Tropic Air', memberRole: 'OPERATOR', locations: [] })
        : Promise.resolve([]),
    );
    const c = await mount(meWith([{ roleCode: 'CUSTOMER', label: 'Customer', status: 'APPROVED', isSelectable: true }]));

    const link = Array.from(c.querySelectorAll('a')).find((a) => a.textContent === 'Terminal Workspace');
    expect(link).toBeDefined();
    const itemsContainer = link!.closest('div')!;
    expect(itemsContainer.className).not.toMatch(/hidden/);
  });

  it('does not affect whether the Carrier group shows -- the two overrides are independent', async () => {
    apiGet.mockImplementation((path: string) => {
      if (path === '/terminal/me') return Promise.resolve({ companyId: 'co_1', companyName: 'Tropic Air', memberRole: 'OPERATOR', locations: [] });
      if (path === '/shipping/provider/profile') return Promise.resolve(null);
      return Promise.resolve([]);
    });
    const c = await mount(meWith([{ roleCode: 'CUSTOMER', label: 'Customer', status: 'APPROVED', isSelectable: true }]));

    expect(c.textContent).toMatch(/Terminal/);
    expect(c.textContent).not.toMatch(/Carrier/);
  });

  /**
   * MDF-720: Jim's live run (apps/web/e2e/mdf720-terminal-membership-
   * loading-state.local-only.spec.ts) proved the defect was logic-shaped --
   * `isMember` only ever flipped `true` on success, so a pending fetch, a
   * failed fetch and a genuine non-member were ALL the identical silent
   * "hide the nav" state, forever, for the failed case. These tests drive
   * each of the four distinct outcomes (loading/member/not-member/error)
   * `useTerminalMembership` now exposes, using fake timers for the retry
   * backoff and a manually-resolved promise to observe the loading state
   * before it settles.
   */
  describe('MDF-720 — loading, error and not-a-member are three visibly distinct outcomes, never collapsed into one', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('shows a visible loading affordance while the first check is pending -- never the same blank state a non-member sees', async () => {
      let resolveMe: ((v: unknown) => void) | undefined;
      apiGet.mockImplementation((path: string) =>
        path === '/terminal/me' ? new Promise((resolve) => { resolveMe = resolve; }) : Promise.resolve([]),
      );

      container = document.createElement('div');
      document.body.appendChild(container);
      root = createRoot(container);
      await act(async () => {
        root!.render(<DashboardNavList me={meWith([{ roleCode: 'CUSTOMER', label: 'Customer', status: 'APPROVED', isSelectable: true }])} unread={0} />);
      });
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(container.querySelector('[data-testid="terminal-membership-loading"]')).not.toBeNull();
      expect(container.textContent).toMatch(/Loading terminal access/);
      expect(container.textContent).not.toMatch(/Terminal Workspace/);

      await act(async () => {
        resolveMe!({ companyId: 'co_1', companyName: 'Tropic Air', memberRole: 'MANAGER', locations: [] });
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(container.textContent).toMatch(/Terminal Workspace/);
      expect(container.querySelector('[data-testid="terminal-membership-loading"]')).toBeNull();
    });

    it('shows a visible error affordance on a non-403 failure (network error, timeout, 5xx) -- never the same blank state a non-member sees', async () => {
      let calls = 0;
      apiGet.mockImplementation((path: string) => {
        if (path !== '/terminal/me') return Promise.resolve([]);
        calls += 1;
        return Promise.reject(new Error('network error'));
      });

      container = document.createElement('div');
      document.body.appendChild(container);
      root = createRoot(container);
      await act(async () => {
        root!.render(<DashboardNavList me={meWith([{ roleCode: 'CUSTOMER', label: 'Customer', status: 'APPROVED', isSelectable: true }])} unread={0} />);
      });
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(container.querySelector('[data-testid="terminal-membership-error"]')).not.toBeNull();
      expect(container.textContent).toMatch(/something went wrong/i);
      expect(container.textContent).toMatch(/try again/i);
      expect(container.textContent).not.toMatch(/Terminal Workspace/);
      expect(calls).toBe(1);
    });

    it('retries automatically on a backoff after a non-403 failure, and shows the nav once a retry succeeds', async () => {
      let calls = 0;
      apiGet.mockImplementation((path: string) => {
        if (path !== '/terminal/me') return Promise.resolve([]);
        calls += 1;
        if (calls === 1) return Promise.reject(new Error('network error'));
        return Promise.resolve({ companyId: 'co_1', companyName: 'Tropic Air', memberRole: 'MANAGER', locations: [] });
      });

      container = document.createElement('div');
      document.body.appendChild(container);
      root = createRoot(container);
      await act(async () => {
        root!.render(<DashboardNavList me={meWith([{ roleCode: 'CUSTOMER', label: 'Customer', status: 'APPROVED', isSelectable: true }])} unread={0} />);
      });
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(calls).toBe(1);
      expect(container.querySelector('[data-testid="terminal-membership-error"]')).not.toBeNull();

      // Advance past the first backoff delay (1000ms) and flush the retry.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1000);
      });

      expect(calls).toBe(2);
      expect(container.textContent).toMatch(/Terminal Workspace/);
      expect(container.querySelector('[data-testid="terminal-membership-error"]')).toBeNull();
    });

    it('a manual "Try again" click retries immediately, without waiting for the backoff timer', async () => {
      let calls = 0;
      apiGet.mockImplementation((path: string) => {
        if (path !== '/terminal/me') return Promise.resolve([]);
        calls += 1;
        if (calls === 1) return Promise.reject(new Error('network error'));
        return Promise.resolve({ companyId: 'co_1', companyName: 'Tropic Air', memberRole: 'OPERATOR', locations: [] });
      });

      container = document.createElement('div');
      document.body.appendChild(container);
      root = createRoot(container);
      await act(async () => {
        root!.render(<DashboardNavList me={meWith([{ roleCode: 'CUSTOMER', label: 'Customer', status: 'APPROVED', isSelectable: true }])} unread={0} />);
      });
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(calls).toBe(1);
      const retryButton = Array.from(container.querySelectorAll('button')).find((b) => b.textContent === 'Try again')!;
      expect(retryButton).toBeDefined();

      await act(async () => {
        retryButton.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        await Promise.resolve();
        await Promise.resolve();
      });

      // Resolved on the click itself -- no timer advanced.
      expect(calls).toBe(2);
      expect(container.textContent).toMatch(/Terminal Workspace/);
    });

    it('never retries after a real 403, and shows neither the loading nor the error affordance -- the definitive, correct "not a member" case', async () => {
      let calls = 0;
      apiGet.mockImplementation((path: string) => {
        if (path !== '/terminal/me') return Promise.resolve([]);
        calls += 1;
        return Promise.reject({ status: 403 });
      });

      container = document.createElement('div');
      document.body.appendChild(container);
      root = createRoot(container);
      await act(async () => {
        root!.render(<DashboardNavList me={meWith([{ roleCode: 'CUSTOMER', label: 'Customer', status: 'APPROVED', isSelectable: true }])} unread={0} />);
      });
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(calls).toBe(1);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(60000);
      });

      // No retry ever fired for a confirmed non-member.
      expect(calls).toBe(1);
      expect(container.textContent).not.toMatch(/Terminal/);
      expect(container.querySelector('[data-testid="terminal-membership-loading"]')).toBeNull();
      expect(container.querySelector('[data-testid="terminal-membership-error"]')).toBeNull();
    });
  });

  /**
   * TERM-NAV-401 (Stanley's read of F-NAV). Two defects in the same hook:
   * a 401 was treated identically to any other failure -- retried forever
   * on the backoff, showing "Something went wrong" for a session that
   * merely ended, which "Try again" can never fix -- and a re-check that
   * failed again re-set `error` to the same value, so a working retry and
   * a dead one looked identical on screen.
   */
  describe('TERM-NAV-401 — a 401 is a dead session, not a retryable error', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('redirects to sign-in on a 401, shows neither loading nor error, and never schedules a retry', async () => {
      let calls = 0;
      apiGet.mockImplementation((path: string) => {
        if (path !== '/terminal/me') return Promise.resolve([]);
        calls += 1;
        return Promise.reject({ status: 401 });
      });

      container = document.createElement('div');
      document.body.appendChild(container);
      root = createRoot(container);
      await act(async () => {
        root!.render(<DashboardNavList me={meWith([{ roleCode: 'CUSTOMER', label: 'Customer', status: 'APPROVED', isSelectable: true }])} unread={0} />);
      });
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(calls).toBe(1);
      expect(router.push).toHaveBeenCalledTimes(1);
      expect(router.push.mock.calls[0]![0]).toMatch(/^\/login\?next=/);
      // Never "Something went wrong" for a session that merely ended.
      expect(container.textContent).not.toMatch(/something went wrong/i);

      // No retry fires even after the full backoff window -- unlike a
      // genuine error, nothing here can self-heal an expired session.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(60000);
      });
      expect(calls).toBe(1);
      expect(router.push).toHaveBeenCalledTimes(1);
    });

    it('a retry that fails again visibly returns to loading first, rather than silently re-showing the same error', async () => {
      let calls = 0;
      let resolveSecond: (() => void) | undefined;
      apiGet.mockImplementation((path: string) => {
        if (path !== '/terminal/me') return Promise.resolve([]);
        calls += 1;
        if (calls === 1) return Promise.reject(new Error('network error'));
        return new Promise((_resolve, reject) => {
          resolveSecond = () => reject(new Error('network error again'));
        });
      });

      container = document.createElement('div');
      document.body.appendChild(container);
      root = createRoot(container);
      await act(async () => {
        root!.render(<DashboardNavList me={meWith([{ roleCode: 'CUSTOMER', label: 'Customer', status: 'APPROVED', isSelectable: true }])} unread={0} />);
      });
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(container.querySelector('[data-testid="terminal-membership-error"]')).not.toBeNull();
      const retryButton = Array.from(container.querySelectorAll('button')).find((b) => b.textContent === 'Try again')!;

      await act(async () => {
        retryButton.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        await Promise.resolve();
      });

      // The second attempt is in flight (deliberately held open above) --
      // this must show loading, not the stale error affordance, proving
      // the retry visibly happened rather than nothing changing on screen.
      expect(container.querySelector('[data-testid="terminal-membership-loading"]')).not.toBeNull();
      expect(container.querySelector('[data-testid="terminal-membership-error"]')).toBeNull();

      await act(async () => {
        resolveSecond!();
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(container.querySelector('[data-testid="terminal-membership-error"]')).not.toBeNull();
    });
  });

  /**
   * MDF-777: the owner's complaint was a live Terminal Company MANAGER
   * seeing the generic marketplace sidebar -- BASE_NAV rendered flat and
   * un-collapsible above a single buried "Terminal" link. For a member
   * only, BASE_NAV now wraps under its own collapsed-by-default
   * "Marketplace" heading and Terminal leads. Every other user's nav
   * (asserted by the TERM-11/MDF-720/TERM-NAV-401 tests above, none of
   * which this touches) is unchanged.
   */
  describe('Marketplace reshaping for a terminal member (MDF-777)', () => {
    function mockMember(memberRole: 'MANAGER' | 'OPERATOR' = 'MANAGER') {
      apiGet.mockImplementation((path: string) =>
        path === '/terminal/me' ? Promise.resolve({ companyId: 'co_1', companyName: 'Tropic Air', memberRole, locations: [] }) : Promise.resolve([]),
      );
    }

    it('wraps BASE_NAV under a collapsed-by-default "Marketplace" heading when the current page is not inside it', async () => {
      mockMember();
      pathname.mockReturnValue('/dashboard/terminal'); // inside Terminal, not BASE_NAV
      const c = await mount(meWith([{ roleCode: 'CUSTOMER', label: 'Customer', status: 'APPROVED', isSelectable: true }]));

      expect(c.textContent).toMatch(/Marketplace/);
      const overviewLink = Array.from(c.querySelectorAll('a')).find((a) => a.textContent === 'Overview');
      expect(overviewLink).toBeDefined();
      expect(overviewLink!.closest('div')!.className).toMatch(/hidden/);
    });

    it('Marketplace stays fully reachable -- its own toggle expands it, same as any other collapsible group', async () => {
      mockMember();
      pathname.mockReturnValue('/dashboard/terminal');
      const c = await mount(meWith([{ roleCode: 'CUSTOMER', label: 'Customer', status: 'APPROVED', isSelectable: true }]));

      const heading = Array.from(c.querySelectorAll('button')).find((b) => b.textContent?.includes('Marketplace'))!;
      expect(heading).toBeDefined();
      await act(async () => {
        heading.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      });

      const overviewLink = Array.from(c.querySelectorAll('a')).find((a) => a.textContent === 'Overview')!;
      expect(overviewLink.closest('div')!.className).not.toMatch(/hidden/);
      // Nothing was removed -- every BASE_NAV item, e.g. Wallet, is still there.
      expect(c.textContent).toMatch(/Wallet/);
    });

    it('does not reshape the nav for a non-member -- BASE_NAV stays flat and un-collapsible, exactly as before', async () => {
      apiGet.mockImplementation((path: string) => (path === '/terminal/me' ? Promise.reject({ status: 403 }) : Promise.resolve([])));
      pathname.mockReturnValue('/wallet'); // not a BASE_NAV href prefix match target either
      const c = await mount(meWith([{ roleCode: 'CUSTOMER', label: 'Customer', status: 'APPROVED', isSelectable: true }]));

      expect(c.textContent).not.toMatch(/Marketplace/);
      const overviewLink = Array.from(c.querySelectorAll('a')).find((a) => a.textContent === 'Overview')!;
      expect(overviewLink.closest('div')!.className).not.toMatch(/hidden/);
    });
  });
});

/** Viewing is activity too: the recently-viewed list lives on Saved Properties, so a seeker who only viewed must reach it. */
describe('DashboardNavList — seeker group on recently viewed', () => {
  const customer = [{ roleCode: 'CUSTOMER' as const, label: 'Customer', status: 'APPROVED', isSelectable: true }];
  const driver = [...customer, { roleCode: 'DELIVERY_DRIVER' as const, label: 'Driver', status: 'APPROVED', isSelectable: true }];
  const activity = (saved: string[], viewed: unknown[]) => (path: string) =>
    path === '/property-seeker/saved/ids'
      ? Promise.resolve({ listingIds: saved })
      : path === '/property-seeker/recently-viewed'
        ? Promise.resolve({ items: viewed })
        : Promise.resolve([]);

  // Two sequential calls (saved ids, then recently viewed) can need more microtask turns than a short
  // mount() wait, so wait for them explicitly rather than depend on how long mount() waits.
  const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 20)); });

  it('viewed but saved nothing -> group shown; viewed nothing and saved nothing -> hidden (same account)', async () => {
    apiGet.mockImplementation(activity([], [{ id: 'l1' }]));
    const viewedOnly = await mount(meWith(driver));
    await settle();
    expect(viewedOnly.textContent).toMatch(/Saved Properties/);
    act(() => root!.unmount());
    viewedOnly.remove();
    root = null;
    container = null;

    apiGet.mockImplementation(activity([], []));
    const neither = await mount(meWith(driver));
    await settle();
    expect(neither.textContent).not.toMatch(/Saved Properties/);
    expect(neither.textContent).toMatch(/Driver/);
  });

  it('the recently-viewed call is skipped when a saved property already shows the group', async () => {
    apiGet.mockClear();
    apiGet.mockImplementation(activity(['l1'], []));
    await mount(meWith(customer));
    expect(apiGet.mock.calls.map((c) => c[0])).not.toContain('/property-seeker/recently-viewed');
  });

  it('a failed recently-viewed call leaves the nav as it was', async () => {
    apiGet.mockImplementation((path: string) =>
      path === '/property-seeker/recently-viewed' ? Promise.reject({ status: 500 }) : Promise.resolve(path === '/property-seeker/saved/ids' ? { listingIds: [] } : []),
    );
    const c = await mount(meWith(driver));
    await settle();
    expect(c.textContent).not.toMatch(/Saved Properties/);
    expect(c.textContent).toMatch(/Overview/);
  });
});

/** Inquiring or requesting a viewing is activity too, even with nothing saved and nothing viewed. */
describe('DashboardNavList — seeker group on inquiries and viewing requests', () => {
  const customer = [{ roleCode: 'CUSTOMER' as const, label: 'Customer', status: 'APPROVED', isSelectable: true }];
  const driver = [...customer, { roleCode: 'DELIVERY_DRIVER' as const, label: 'Driver', status: 'APPROVED', isSelectable: true }];
  const world = (enquiries: unknown[] | 'fail', viewings: unknown[] | 'fail') => (path: string) =>
    path === '/property-seeker/saved/ids'
      ? Promise.resolve({ listingIds: [] })
      : path === '/property-seeker/recently-viewed'
        ? Promise.resolve({ items: [] })
        : path === '/property-seeker/enquiries'
          ? enquiries === 'fail' ? Promise.reject({ status: 500 }) : Promise.resolve(enquiries)
          : path === '/property-seeker/viewing-requests'
            ? viewings === 'fail' ? Promise.reject({ status: 500 }) : Promise.resolve(viewings)
            : Promise.resolve([]);
  const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 20)); });
  const links = (c: HTMLElement) => Array.from(c.querySelectorAll('a')).map((a) => a.getAttribute('href'));

  it('inquired only -> group shown, with My Inquiries and My Viewings still in place', async () => {
    apiGet.mockImplementation(world([{ id: 'e1' }], []));
    const c = await mount(meWith(customer));
    await settle();
    expect(links(c)).toEqual(expect.arrayContaining(['/dashboard/properties/saved', '/dashboard/properties/enquiries', '/dashboard/properties/viewings']));
  });

  it('viewing request only -> group shown', async () => {
    apiGet.mockImplementation(world([], [{ id: 'v1' }]));
    const c = await mount(meWith(customer));
    await settle();
    expect(c.textContent).toMatch(/My Viewings/);
  });

  it('no activity of any kind -> hidden (same account, so "shown for everyone" cannot pass)', async () => {
    apiGet.mockImplementation(world([], []));
    const c = await mount(meWith(driver));
    await settle();
    expect(c.textContent).not.toMatch(/Saved Properties/);
    expect(c.textContent).toMatch(/Driver/);
  });

  it('failed inquiry and viewing calls leave the nav as it was', async () => {
    apiGet.mockImplementation(world('fail', 'fail'));
    const c = await mount(meWith(driver));
    await settle();
    expect(c.textContent).not.toMatch(/Saved Properties/);
    expect(c.textContent).toMatch(/Overview/);
  });

  it('the inquiry calls are not made when a saved property already shows the group', async () => {
    apiGet.mockClear();
    apiGet.mockImplementation((p: string) => (p === '/property-seeker/saved/ids' ? Promise.resolve({ listingIds: ['l1'] }) : Promise.resolve([])));
    await mount(meWith(customer));
    const paths = apiGet.mock.calls.map((c) => c[0]);
    expect(paths).not.toContain('/property-seeker/enquiries');
    expect(paths).not.toContain('/property-seeker/viewing-requests');
  });
});

/**
 * MDF-1311: the seeker Real Estate group (Saved Properties / My Inquiries / My
 * Viewings) is shown on ACTIVITY, not identity: CUSTOMER is held by every account,
 * so a role gate would put it in front of every driver and vendor. These assert
 * both directions on the SAME account, so "forced visible for everyone" cannot pass.
 */
describe('DashboardNavList — seeker Real Estate group (MDF-1311)', () => {
  const customer = [{ roleCode: 'CUSTOMER' as const, label: 'Customer', status: 'APPROVED', isSelectable: true }];
  const driver = [...customer, { roleCode: 'DELIVERY_DRIVER' as const, label: 'Driver', status: 'APPROVED', isSelectable: true }];
  const savedIds = (listingIds: string[] | 'fail') => (path: string) =>
    path === '/property-seeker/saved/ids'
      ? listingIds === 'fail'
        ? Promise.reject({ status: 500 })
        : Promise.resolve({ listingIds })
      : Promise.resolve([]);

  it('a customer WITH a saved property sees the group; the same customer with none does not', async () => {
    apiGet.mockImplementation(savedIds(['l1']));
    const withSaved = await mount(meWith(customer));
    expect(withSaved.textContent).toMatch(/Saved Properties/);
    expect(withSaved.textContent).toMatch(/My Viewings/);
    act(() => root!.unmount());
    withSaved.remove();
    root = null;
    container = null;

    apiGet.mockImplementation(savedIds([]));
    const without = await mount(meWith(customer));
    expect(without.textContent).not.toMatch(/Saved Properties/);
    expect(without.textContent).not.toMatch(/My Viewings/);
  });

  it('a driver with no property activity still sees no Real Estate group', async () => {
    apiGet.mockImplementation(savedIds([]));
    const c = await mount(meWith(driver));
    expect(c.textContent).not.toMatch(/Saved Properties/);
    expect(c.textContent).toMatch(/Driver/);
  });

  it('a failed call leaves the nav as it was (group hidden, everything else intact)', async () => {
    apiGet.mockImplementation(savedIds('fail'));
    const c = await mount(meWith(driver));
    expect(c.textContent).not.toMatch(/Saved Properties/);
    expect(c.textContent).toMatch(/Overview/);
    expect(c.textContent).toMatch(/Driver/);
  });

  it('a property owner keeps the group regardless of saved properties', async () => {
    apiGet.mockImplementation(savedIds([]));
    const c = await mount(meWith([...customer, { roleCode: 'PROPERTY_OWNER' as const, label: 'Owner', status: 'APPROVED', isSelectable: true }]));
    expect(c.textContent).toMatch(/Saved Properties/);
    expect(c.textContent).toMatch(/My Listings/);
  });

  it('renders the nav before the call resolves', async () => {
    // usePropertySeekerActivity keeps ONE module-level in-flight request that is only cleared when
    // it settles. A call that never resolves would leave it pending for every later test in this
    // file (order-dependent failures under --sequence.shuffle), so hold the call open, assert,
    // then release it and let it settle.
    // The hook may chain a second call once the first settles, so keep every pending resolver and
    // drain them all.
    const pending: Array<(v: unknown) => void> = [];
    apiGet.mockImplementation(() => new Promise((r) => { pending.push(r); }));
    const c = await mount(meWith(driver));
    expect(c.textContent).toMatch(/Overview/);
    expect(c.textContent).not.toMatch(/Saved Properties/);
    await act(async () => {
      for (let i = 0; i < 10; i++) {
        while (pending.length) pending.shift()!({ listingIds: [], items: [] });
        await Promise.resolve();
      }
    });
  });
});

/**
 * A badge inside a collapsed group is invisible, so a group heading shows the SUM of its items' badges while
 * the group is collapsed (one rule, itemBadge). This matters most to a terminal member, whose customer items
 * (Messages) are collapsed under "Marketplace".
 */
describe('DashboardNavList — collapsed group badge roll-up', () => {
  const customer = [{ roleCode: 'CUSTOMER' as const, label: 'Customer', status: 'APPROVED', isSelectable: true }];
  const member = (path: string) =>
    path === '/terminal/me'
      ? Promise.resolve({ companyId: 'co_1', companyName: 'Tropic Air', memberRole: 'OPERATOR', locations: [] })
      : Promise.resolve([]);

  async function mountWithUnread(me: MeView, unread: number) {
    pathname.mockReturnValue('/dashboard/terminal'); // inside Terminal, so Marketplace starts collapsed
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(<DashboardNavList me={me} unread={unread} />);
    });
    await act(async () => {
      for (let i = 0; i < 25; i++) await Promise.resolve();
    });
    return container;
  }
  const headingBadge = (c: HTMLElement, heading: string) => {
    const btn = Array.from(c.querySelectorAll('button')).find((b) => b.textContent?.startsWith(heading));
    return btn?.querySelector('[data-testid="group-badge"]') ?? null;
  };

  it('a terminal member with unread messages sees the total on the collapsed Marketplace heading', async () => {
    apiGet.mockImplementation(member);
    const c = await mountWithUnread(meWith(customer), 7);
    const b = headingBadge(c, 'Marketplace');
    expect(b?.textContent).toBe('7');
    expect(b?.getAttribute('aria-label')).toBe('7 unread');
  });

  it('opening the group moves the count to the item and does not double-count on the heading', async () => {
    apiGet.mockImplementation(member);
    const c = await mountWithUnread(meWith(customer), 7);
    const btn = Array.from(c.querySelectorAll('button')).find((b) => b.textContent?.startsWith('Marketplace'))!;
    await act(async () => {
      btn.click();
    });
    expect(headingBadge(c, 'Marketplace')).toBeNull();
    expect(c.querySelectorAll('[aria-label="7 unread"]')).toHaveLength(1);
  });

  it('no unread: no number on any heading', async () => {
    apiGet.mockImplementation(member);
    const c = await mountWithUnread(meWith(customer), 0);
    expect(c.querySelector('[data-testid="group-badge"]')).toBeNull();
  });

  it('a collapsed group with no badge-carrying item shows no number even when there are unread messages', async () => {
    apiGet.mockImplementation(member);
    const c = await mountWithUnread(meWith(customer), 7);
    expect(headingBadge(c, 'Terminal')).toBeNull();
  });
});

/** A passenger applicant builds their profile before approval (the endpoints are open to any customer), so the group must be findable. */
describe('DashboardNavList — passenger applicant groups', () => {
  const customer = [{ roleCode: 'CUSTOMER' as const, label: 'Customer', status: 'APPROVED', isSelectable: true }];
  const approvedProvider = [...customer, { roleCode: 'PASSENGER_PROVIDER' as const, label: 'Provider', status: 'APPROVED', isSelectable: true }];
  const world = (provider: unknown, driver: unknown) => (path: string) =>
    path === '/passenger/provider/profile' ? Promise.resolve(provider) : path === '/passenger/driver/profile' ? Promise.resolve(driver) : Promise.resolve([]);
  const hrefs = (c: HTMLElement) => Array.from(c.querySelectorAll('a')).map((a) => a.getAttribute('href'));

  it('provider applicant (profile, role not approved) sees Passenger Operator, and not the driver group', async () => {
    apiGet.mockImplementation(world({ id: 'p1' }, null));
    const c = await mount(meWith(customer));
    expect(c.textContent).toMatch(/Passenger Operator/);
    expect(c.textContent).not.toMatch(/Passenger Driver/);
    expect(hrefs(c)).toContain('/dashboard/passenger-operator/profile');
  });

  it('driver applicant (profile, role not approved) sees Passenger Driver, and not the operator group', async () => {
    apiGet.mockImplementation(world(null, { id: 'd1' }));
    const c = await mount(meWith(customer));
    expect(c.textContent).toMatch(/Passenger Driver/);
    expect(c.textContent).not.toMatch(/Passenger Operator/);
  });

  it('no profile and no role: neither group shows (null answer)', async () => {
    apiGet.mockImplementation(world(null, null));
    const c = await mount(meWith(customer));
    expect(c.textContent).not.toMatch(/Passenger Operator|Passenger Driver/);
  });

  it('failed profile calls leave the nav as it was', async () => {
    apiGet.mockImplementation((p: string) => (p.startsWith('/passenger/') ? Promise.reject({ status: 500 }) : Promise.resolve([])));
    const c = await mount(meWith(customer));
    expect(c.textContent).not.toMatch(/Passenger Operator|Passenger Driver/);
    expect(c.textContent).toMatch(/Overview/);
  });

  it('an APPROVED provider sees the same links with or without a profile row', async () => {
    apiGet.mockImplementation(world({ id: 'p1' }, null));
    const withProfile = hrefs(await mount(meWith(approvedProvider)));
    act(() => root!.unmount());
    container!.remove();
    root = null;
    container = null;
    apiGet.mockImplementation(world(null, null));
    const without = hrefs(await mount(meWith(approvedProvider)));
    expect(withProfile).toEqual(without);
    expect(withProfile).toContain('/dashboard/passenger-operator/profile');
  });
});

/** A delivery driver applicant can build their profile before approval (GET /driver/profile is open to any customer). */
describe('DashboardNavList — delivery driver applicant group', () => {
  const customer = [{ roleCode: 'CUSTOMER' as const, label: 'Customer', status: 'APPROVED', isSelectable: true }];
  const approvedDriver = [...customer, { roleCode: 'DELIVERY_DRIVER' as const, label: 'Driver', status: 'APPROVED', isSelectable: true }];
  const world = (driver: unknown) => (path: string) => (path === '/driver/profile' ? Promise.resolve(driver) : Promise.resolve([]));
  const hrefs = (c: HTMLElement) => Array.from(c.querySelectorAll('a')).map((a) => a.getAttribute('href'));

  it('applicant (profile, role not approved) gets the Driver group', async () => {
    apiGet.mockImplementation(world({ id: 'dp1' }));
    const c = await mount(meWith(customer));
    expect(hrefs(c)).toContain('/dashboard/driver');
  });

  it('no profile (null): no Driver group, same account', async () => {
    apiGet.mockImplementation(world(null));
    const c = await mount(meWith(customer));
    expect(hrefs(c)).not.toContain('/dashboard/driver');
  });

  it('a failed profile call leaves the nav as it was', async () => {
    apiGet.mockImplementation((p: string) => (p === '/driver/profile' ? Promise.reject({ status: 500 }) : Promise.resolve([])));
    const c = await mount(meWith(customer));
    expect(hrefs(c)).not.toContain('/dashboard/driver');
    expect(c.textContent).toMatch(/Overview/);
  });

  it('an APPROVED driver sees the same links with or without a profile row', async () => {
    apiGet.mockImplementation(world({ id: 'dp1' }));
    const withProfile = hrefs(await mount(meWith(approvedDriver)));
    act(() => root!.unmount());
    container!.remove();
    root = null;
    container = null;
    apiGet.mockImplementation(world(null));
    const without = hrefs(await mount(meWith(approvedDriver)));
    expect(withProfile).toEqual(without);
    expect(withProfile).toContain('/dashboard/driver');
  });
});
