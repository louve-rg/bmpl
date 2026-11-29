// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/**
 * TERM-4, closed out by TERM-6-UI. Contract read from
 * apps/api/src/terminal/{terminal.controller.ts,terminal.service.ts} on
 * origin/main plus Pam's TERM-6 PR #629 diff (bb112650) -- see the page's
 * own header comment for the exact citations. Covers: profile (now
 * editable), the absent/broken-locations distinction, the
 * no-implicit-whole-company-grant messaging (a member with zero
 * currently-active locations reads as having no access regardless of
 * role), cross-referencing a member's location grants against the
 * company's own isActive flag rather than trusting a cached list,
 * invite/revoke, end-membership, direct reactivate, and per-member
 * location grant/revoke (still no in-place role change -- that's the one
 * gap TERM-6 left, and the page still says so).
 */

vi.mock('next/navigation', () => ({
  useParams: () => ({ id: 'tc_1' }),
}));

const { default: TerminalCompanyDetailPage } = await import('./page');

const BASE_COMPANY = {
  id: 'tc_1',
  businessName: 'Belize Terminal Services',
  contactEmail: 'ops@bts.bz',
  contactPhone: '+501-610-0000',
  isActive: true,
  isTest: false,
  createdAt: new Date().toISOString(),
  locations: [] as unknown[],
  members: [] as unknown[],
  pendingInvites: [] as unknown[],
};

const ACTIVE_LOCATION = { id: 'loc_1', isActive: true, hub: { id: 'hub_1', code: 'BZE', name: 'Belize City Hub', city: 'Belize City' } };
const DEACTIVATED_LOCATION = { id: 'loc_2', isActive: false, hub: { id: 'hub_2', code: 'COR', name: 'Corozal Hub', city: 'Corozal' } };

const HUB_1 = { id: 'hub_1', code: 'BZE', name: 'Belize City Hub', district: 'BELIZE', city: 'Belize City', isActive: true, isTest: false };
const HUB_3 = { id: 'hub_3', code: 'SPR', name: 'San Pedro Hub', district: 'BELIZE', city: 'San Pedro', isActive: true, isTest: false };

let root: Root | null = null;
let container: HTMLDivElement | null = null;

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

type StubOpts = {
  adminPermissions?: string[];
  companyStatus?: number;
  company?: unknown;
  hubs?: unknown[];
  inviteDelivery?: { delivered: boolean; outcome: string };
  resendDelivery?: { delivered: boolean; outcome: string };
  // MDF-722 regression tests only: a real network call always has a real
  // timing gap between the mutation's response and the refresh's response.
  // Without one, a synchronous/microtask-only mock lets React's automatic
  // batching coalesce "mutation response -> setLoading(true)" and "refresh
  // response -> setLoading(false)" into a SINGLE commit, so the bug this
  // card fixes (a real, separately-painted unmount in between) never
  // actually manifests in the test even against the unfixed code -- the
  // trap the card explicitly warned about. A few milliseconds of real
  // setTimeout delay is enough to force React to commit and paint each
  // state separately, the same way a real browser against a real API
  // would. Every other test in this file relies on near-instant resolution
  // (a single `setTimeout(r, 0)` tick), so this defaults to 0 and must
  // never become the file's default.
  networkDelayMs?: number;
};

function stubFetch(opts: StubOpts = {}) {
  const permissions = opts.adminPermissions ?? ['terminals.manage', 'terminals.read'];
  const company = opts.company ?? BASE_COMPANY;
  const posts: Array<{ url: string; method: string; body: unknown }> = [];
  const delay = opts.networkDelayMs ?? 0;
  const respond = (status: number, body: unknown): Response | Promise<Response> =>
    delay > 0 ? new Promise((resolve) => setTimeout(() => resolve(jsonResponse(status, body)), delay)) : jsonResponse(status, body);
  // The FIRST company GET (the page's own initial load) stays instant even
  // when networkDelayMs is set -- only a later refresh (triggered by a
  // card's onChanged) needs the real timing gap. Delaying the first load
  // too would just need mount() to wait longer; it isn't part of what this
  // option exists to prove.
  let companyGetCount = 0;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (url.includes('/api/me')) return jsonResponse(200, { adminPermissions: permissions });
      if (url.includes('/api/admin/logistics/hubs')) return jsonResponse(200, opts.hubs ?? [HUB_1, HUB_3]);
      if (url.includes('/api/admin/terminal/companies/tc_1') && method === 'PATCH') {
        posts.push({ url, method, body: init?.body ? JSON.parse(String(init.body)) : null });
        return jsonResponse(200, { ...(company as object), ...(init?.body ? JSON.parse(String(init.body)) : {}) });
      }
      if (url.includes('/api/admin/terminal/companies/tc_1') && method === 'GET' && !url.includes('/locations') && !url.includes('/members') && !url.includes('/invites')) {
        companyGetCount += 1;
        const status = opts.companyStatus ?? 200;
        return companyGetCount === 1 ? jsonResponse(status, company) : respond(status, company);
      }
      // TERM-6 member-location and reactivate endpoints both contain
      // "/members", so they're matched BEFORE the generic end-membership
      // DELETE check below, not instead of it.
      if (url.includes('/members') && url.includes('/reactivate') && method === 'POST') {
        posts.push({ url, method, body: null });
        return jsonResponse(200, {});
      }
      if (url.includes('/members') && url.includes('/locations') && (method === 'POST' || method === 'DELETE')) {
        posts.push({ url, method, body: init?.body ? JSON.parse(String(init.body)) : null });
        return jsonResponse(200, {});
      }
      if (url.includes('/api/admin/terminal/companies/tc_1/locations') && (method === 'POST' || method === 'DELETE')) {
        posts.push({ url, method, body: init?.body ? JSON.parse(String(init.body)) : null });
        return jsonResponse(200, {});
      }
      // /resend and /revoke both contain "/invites" and are POST, so they're
      // matched BEFORE the generic invite-creation POST check below.
      if (url.includes('/invites/') && url.includes('/resend') && method === 'POST') {
        posts.push({ url, method, body: null });
        return respond(200, { delivery: opts.resendDelivery ?? { delivered: true, outcome: 'accepted' } });
      }
      if (url.includes('/api/admin/terminal/companies/tc_1/invites') && method === 'POST') {
        posts.push({ url, method, body: init?.body ? JSON.parse(String(init.body)) : null });
        return respond(200, { delivery: opts.inviteDelivery ?? { delivered: true, outcome: 'accepted' } });
      }
      if (url.includes('/api/admin/terminal/companies/tc_1/members') && method === 'DELETE') {
        posts.push({ url, method, body: null });
        return jsonResponse(200, {});
      }
      return jsonResponse(404, { message: 'not mocked: ' + url });
    }),
  );
  return posts;
}

const nativeInputValueSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!;

function setValue(el: HTMLInputElement, value: string) {
  nativeInputValueSetter.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
}

async function mount() {
  document.body.innerHTML = '<div id="root"></div>';
  container = document.getElementById('root') as HTMLDivElement;
  root = createRoot(container);
  await act(async () => {
    root!.render(<TerminalCompanyDetailPage />);
  });
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
}

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  document.body.innerHTML = '';
  root = null;
  container = null;
  vi.unstubAllGlobals();
});

describe('TerminalCompanyDetailPage (TERM-4)', () => {
  it('renders the company profile with an edit control', async () => {
    stubFetch({ company: BASE_COMPANY });
    await mount();

    expect(container!.textContent).toContain('Belize Terminal Services');
    expect(container!.textContent).toContain('ops@bts.bz');
    expect(Array.from(container!.querySelectorAll('button')).some((b) => b.textContent === 'Edit')).toBe(true);
  });

  it("edits a company's profile, sending only the editable fields -- never isTest", async () => {
    const posts = stubFetch({ company: BASE_COMPANY });
    await mount();

    const editButton = Array.from(container!.querySelectorAll('button')).find((b) => b.textContent === 'Edit')!;
    await act(async () => {
      editButton.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    const nameInput = container!.querySelector<HTMLInputElement>('#tc-edit-name')!;
    await act(async () => {
      setValue(nameInput, 'Belize Terminal Services Ltd');
    });
    const saveButton = Array.from(container!.querySelectorAll('button')).find((b) => b.textContent === 'Save')!;
    await act(async () => {
      saveButton.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 0));
    });

    const patchCall = posts.find((p) => p.method === 'PATCH' && p.url.includes('/companies/tc_1'));
    expect(patchCall?.body).toEqual({ businessName: 'Belize Terminal Services Ltd', contactEmail: 'ops@bts.bz', contactPhone: '+501-610-0000' });
    expect(patchCall?.body).not.toHaveProperty('isTest');
  });

  it('shows "no locations yet" (absent), not the all-deactivated warning, when the company has never had one', async () => {
    stubFetch({ company: { ...BASE_COMPANY, locations: [] } });
    await mount();

    expect(container!.textContent).toContain('No locations yet');
    expect(container!.textContent).not.toContain('has been deactivated');
  });

  it('shows the all-deactivated warning (broken), not the absent empty state, when locations exist but none are active', async () => {
    stubFetch({ company: { ...BASE_COMPANY, locations: [DEACTIVATED_LOCATION] } });
    await mount();

    expect(container!.textContent).toContain('has been deactivated');
    expect(container!.textContent).not.toContain('No locations yet');
  });

  it('lists an active location distinctly from a deactivated one', async () => {
    stubFetch({ company: { ...BASE_COMPANY, locations: [ACTIVE_LOCATION, DEACTIVATED_LOCATION] } });
    await mount();

    expect(container!.textContent).toContain('Belize City Hub');
    expect(container!.textContent).toContain('Corozal Hub');
  });

  it('surfaces the real permission message on a 403, not a "not found" state', async () => {
    stubFetch({ companyStatus: 403, company: { message: 'You need the "terminals.read" permission.' } });
    await mount();

    expect(container!.textContent).toContain('terminals.read');
    expect(container!.textContent).not.toContain('not found');
  });

  it('shows a genuine 404 as "not found"', async () => {
    stubFetch({ companyStatus: 404, company: { message: 'Terminal company not found.' } });
    await mount();

    expect(container!.textContent).toContain('not found');
  });

  it('a MANAGER with zero currently-active location grants reads as having no access, not as fully privileged', async () => {
    stubFetch({
      company: {
        ...BASE_COMPANY,
        locations: [ACTIVE_LOCATION],
        members: [
          { id: 'm1', userId: 'u1', name: 'Jane Doe', email: 'jane@bts.bz', memberRole: 'MANAGER', status: 'ACTIVE', createdAt: new Date().toISOString(), endedAt: null, locations: [] },
        ],
      },
    });
    await mount();

    expect(container!.textContent).toContain('MANAGER');
    expect(container!.textContent).toContain('No active locations — this member currently has no access, regardless of role.');
  });

  it('TERM-SIM-MEMBERS-ROW-UNLABELLED: badges a member row "Simulation" for a simulation company, same as the other four surfaces', async () => {
    stubFetch({
      company: {
        ...BASE_COMPANY,
        isTest: true,
        locations: [ACTIVE_LOCATION],
        members: [
          { id: 'm1', userId: 'u1', name: 'Jane Doe', email: 'jane@bts.bz', memberRole: 'OPERATOR', status: 'ACTIVE', createdAt: new Date().toISOString(), endedAt: null, locations: [ACTIVE_LOCATION] },
        ],
      },
    });
    await mount();

    const memberRow = Array.from(container!.querySelectorAll('li')).find((li) => li.textContent?.includes('Jane Doe'));
    expect(memberRow?.textContent).toContain('Simulation');
  });

  it('shows no Simulation badge on a member row for a real (non-test) company', async () => {
    stubFetch({
      company: {
        ...BASE_COMPANY,
        isTest: false,
        locations: [ACTIVE_LOCATION],
        members: [
          { id: 'm1', userId: 'u1', name: 'Jane Doe', email: 'jane@bts.bz', memberRole: 'OPERATOR', status: 'ACTIVE', createdAt: new Date().toISOString(), endedAt: null, locations: [ACTIVE_LOCATION] },
        ],
      },
    });
    await mount();

    const memberRow = Array.from(container!.querySelectorAll('li')).find((li) => li.textContent?.includes('Jane Doe'));
    expect(memberRow?.textContent).not.toContain('Simulation');
  });

  it("a member's grant on a since-deactivated location does not read as current access", async () => {
    stubFetch({
      company: {
        ...BASE_COMPANY,
        locations: [ACTIVE_LOCATION, DEACTIVATED_LOCATION],
        members: [
          {
            id: 'm1',
            userId: 'u1',
            name: 'Jane Doe',
            email: 'jane@bts.bz',
            memberRole: 'OPERATOR',
            status: 'ACTIVE',
            createdAt: new Date().toISOString(),
            endedAt: null,
            // Granted ONLY the now-deactivated location.
            locations: [{ id: DEACTIVATED_LOCATION.id, hub: DEACTIVATED_LOCATION.hub }],
          },
        ],
      },
    });
    await mount();

    expect(container!.textContent).toContain('No active locations — this member currently has no access, regardless of role.');
    expect(container!.textContent).toContain('1 granted location since deactivated');
  });

  it("tells the admin to end-and-reinvite an ACTIVE member only for a ROLE change -- locations have their own control now", async () => {
    stubFetch({
      company: {
        ...BASE_COMPANY,
        locations: [ACTIVE_LOCATION],
        members: [
          { id: 'm1', userId: 'u1', name: 'Jane Doe', email: 'jane@bts.bz', memberRole: 'OPERATOR', status: 'ACTIVE', createdAt: new Date().toISOString(), endedAt: null, locations: [ACTIVE_LOCATION] },
        ],
      },
    });
    await mount();

    expect(container!.textContent).toContain("To change Jane Doe's role, end this membership and send a new invite.");
    expect(container!.textContent).not.toContain("locations or role");
    // Scoped to the member's own row -- the page's unrelated company-level
    // "Edit" button (ProfileCard) also matches /edit/i and must not count.
    const memberRow = Array.from(container!.querySelectorAll('li')).find((li) => li.textContent?.includes('Jane Doe'))!;
    expect(Array.from(memberRow.querySelectorAll('button')).some((b) => /edit/i.test(b.textContent ?? ''))).toBe(false);
  });

  it('shows an ended member with a working Reactivate button, no stale "no direct reactivate" note', async () => {
    stubFetch({
      company: {
        ...BASE_COMPANY,
        locations: [ACTIVE_LOCATION],
        members: [
          { id: 'm1', userId: 'u1', name: 'Jane Doe', email: 'jane@bts.bz', memberRole: 'OPERATOR', status: 'ENDED', createdAt: new Date().toISOString(), endedAt: new Date().toISOString(), locations: [] },
        ],
      },
    });
    await mount();

    expect(container!.textContent).toContain('ENDED');
    expect(container!.textContent).not.toContain('no direct reactivate action yet');
    expect(Array.from(container!.querySelectorAll('button')).some((b) => b.textContent === 'Reactivate')).toBe(true);
  });

  it('reactivates an ended member', async () => {
    const posts = stubFetch({
      company: {
        ...BASE_COMPANY,
        locations: [ACTIVE_LOCATION],
        members: [
          { id: 'm1', userId: 'u1', name: 'Jane Doe', email: 'jane@bts.bz', memberRole: 'OPERATOR', status: 'ENDED', createdAt: new Date().toISOString(), endedAt: new Date().toISOString(), locations: [] },
        ],
      },
    });
    await mount();

    const reactivateButton = Array.from(container!.querySelectorAll('button')).find((b) => b.textContent === 'Reactivate')!;
    await act(async () => {
      reactivateButton.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 0));
    });

    expect(posts.some((p) => p.method === 'POST' && p.url.includes('/members/u1/reactivate'))).toBe(true);
  });

  it('grants an ACTIVE member a second location without ending their membership', async () => {
    const hubBLocation = { id: 'loc_3', isActive: true, hub: { id: 'hub_3', code: 'SPR', name: 'San Pedro Hub', city: 'San Pedro' } };
    const posts = stubFetch({
      company: {
        ...BASE_COMPANY,
        locations: [ACTIVE_LOCATION, hubBLocation],
        members: [
          { id: 'm1', userId: 'u1', name: 'Jane Doe', email: 'jane@bts.bz', memberRole: 'OPERATOR', status: 'ACTIVE', createdAt: new Date().toISOString(), endedAt: null, locations: [ACTIVE_LOCATION] },
        ],
      },
    });
    await mount();

    const grantSelect = container!.querySelector<HTMLSelectElement>('select[aria-label="Grant Jane Doe a location"]')!;
    await act(async () => {
      grantSelect.value = hubBLocation.id;
      grantSelect.dispatchEvent(new Event('change', { bubbles: true }));
    });
    const grantButton = Array.from(container!.querySelectorAll('button')).find((b) => b.textContent === 'Grant')!;
    await act(async () => {
      grantButton.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 0));
    });

    const grantCall = posts.find((p) => p.method === 'POST' && p.url.includes('/members/u1/locations'));
    expect(grantCall?.body).toEqual({ locationId: hubBLocation.id });
  });

  it("revokes one of an ACTIVE member's locations without ending their membership, after confirming which hub and member", async () => {
    const hubBLocation = { id: 'loc_3', isActive: true, hub: { id: 'hub_3', code: 'SPR', name: 'San Pedro Hub', city: 'San Pedro' } };
    const posts = stubFetch({
      company: {
        ...BASE_COMPANY,
        locations: [ACTIVE_LOCATION, hubBLocation],
        members: [
          { id: 'm1', userId: 'u1', name: 'Jane Doe', email: 'jane@bts.bz', memberRole: 'OPERATOR', status: 'ACTIVE', createdAt: new Date().toISOString(), endedAt: null, locations: [ACTIVE_LOCATION, hubBLocation] },
        ],
      },
    });
    const confirmSpy = vi.fn(() => true);
    vi.stubGlobal('confirm', confirmSpy);
    await mount();

    const revokeButton = container!.querySelector<HTMLButtonElement>(`button[aria-label="Revoke ${ACTIVE_LOCATION.hub.name} from Jane Doe"]`)!;
    await act(async () => {
      revokeButton.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 0));
    });

    // Names the hub and the member, not a generic "are you sure".
    expect(confirmSpy).toHaveBeenCalledWith(expect.stringContaining(ACTIVE_LOCATION.hub.name));
    expect(confirmSpy).toHaveBeenCalledWith(expect.stringContaining('Jane Doe'));
    expect(posts.some((p) => p.method === 'DELETE' && p.url.includes(`/members/u1/locations/${ACTIVE_LOCATION.id}`))).toBe(true);
  });

  it('ADMIN-LOCATION-X-STRIPS-A-MANAGER-WITH-NO-CONFIRMATION: does nothing if the confirmation is declined', async () => {
    const posts = stubFetch({
      company: {
        ...BASE_COMPANY,
        locations: [ACTIVE_LOCATION],
        members: [
          { id: 'm1', userId: 'u1', name: 'Jane Doe', email: 'jane@bts.bz', memberRole: 'OPERATOR', status: 'ACTIVE', createdAt: new Date().toISOString(), endedAt: null, locations: [ACTIVE_LOCATION] },
        ],
      },
    });
    vi.stubGlobal('confirm', vi.fn(() => false));
    await mount();

    const revokeButton = container!.querySelector<HTMLButtonElement>(`button[aria-label="Revoke ${ACTIVE_LOCATION.hub.name} from Jane Doe"]`)!;
    await act(async () => {
      revokeButton.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 0));
    });

    expect(posts.some((p) => p.method === 'DELETE' && p.url.includes('/locations/'))).toBe(false);
  });

  it('offers no grant control for an ACTIVE member already holding every active location', async () => {
    stubFetch({
      company: {
        ...BASE_COMPANY,
        locations: [ACTIVE_LOCATION],
        members: [
          { id: 'm1', userId: 'u1', name: 'Jane Doe', email: 'jane@bts.bz', memberRole: 'OPERATOR', status: 'ACTIVE', createdAt: new Date().toISOString(), endedAt: null, locations: [ACTIVE_LOCATION] },
        ],
      },
    });
    await mount();

    expect(container!.querySelector('select[aria-label="Grant Jane Doe a location"]')).toBeNull();
  });

  it('ends an active membership, after confirming which member and company', async () => {
    const confirmSpy = vi.fn(() => true);
    vi.stubGlobal('confirm', confirmSpy);
    const posts = stubFetch({
      company: {
        ...BASE_COMPANY,
        locations: [ACTIVE_LOCATION],
        members: [
          { id: 'm1', userId: 'u1', name: 'Jane Doe', email: 'jane@bts.bz', memberRole: 'OPERATOR', status: 'ACTIVE', createdAt: new Date().toISOString(), endedAt: null, locations: [ACTIVE_LOCATION] },
        ],
      },
    });
    await mount();

    const endButton = Array.from(container!.querySelectorAll('button')).find((b) => b.textContent === 'End membership')!;
    await act(async () => {
      endButton.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 0));
    });

    expect(confirmSpy).toHaveBeenCalledWith(expect.stringContaining('Jane Doe'));
    expect(confirmSpy).toHaveBeenCalledWith(expect.stringContaining(BASE_COMPANY.businessName));
    expect(posts.some((p) => p.method === 'DELETE' && p.url.includes('/members/u1'))).toBe(true);
  });

  it('does not end the membership if the confirmation is declined', async () => {
    vi.stubGlobal('confirm', vi.fn(() => false));
    const posts = stubFetch({ company: { ...BASE_COMPANY, locations: [ACTIVE_LOCATION], members: [
      { id: 'm1', userId: 'u1', name: 'Jane Doe', email: 'jane@bts.bz', memberRole: 'OPERATOR', status: 'ACTIVE', createdAt: new Date().toISOString(), endedAt: null, locations: [ACTIVE_LOCATION] },
    ] } });
    await mount();
    const endButton = Array.from(container!.querySelectorAll('button')).find((b) => b.textContent === 'End membership')!;
    await act(async () => {
      endButton.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(posts.some((p) => p.method === 'DELETE')).toBe(false);
  });

  it('lists pending invites and revokes one', async () => {
    const posts = stubFetch({
      company: {
        ...BASE_COMPANY,
        pendingInvites: [{ id: 'inv_1', email: 'new@bts.bz', memberRole: 'OPERATOR', expiresAt: new Date().toISOString(), createdAt: new Date().toISOString(), locationCount: 1 }],
      },
    });
    await mount();

    expect(container!.textContent).toContain('new@bts.bz');
    const revokeButton = Array.from(container!.querySelectorAll('button')).find((b) => b.textContent === 'Revoke')!;
    await act(async () => {
      revokeButton.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 0));
    });

    expect(posts.some((p) => p.method === 'POST' && p.url.includes('/invites/inv_1/revoke'))).toBe(true);
  });

  /**
   * MDF-722. Dwight found this driving the real #676 resend feature:
   * InvitesCard.resend() genuinely succeeds (HTTP 201, a real delivery
   * outcome) and sets its own `delivery` state -- then calls `onChanged` in
   * the SAME tick, which used to set the page's `loading` synchronously,
   * unmounting the entire body (InvitesCard included) into the full-page
   * spinner before the administrator ever saw the outcome.
   *
   * `networkDelayMs` and a SEPARATE `act()` per real network round trip are
   * deliberate, not style: a single `act()` spanning both the resend
   * response and the refresh response lets React's automatic batching
   * coalesce "resend resolves -> setLoading(true)" and "refresh resolves ->
   * setLoading(false)" into ONE commit, so the actual unmount this card
   * fixes never gets separately painted and the bug cannot be observed even
   * against the unfixed code -- confirmed by hand: against the pre-fix
   * page.tsx, a test shaped the simpler way (one act(), one setTimeout(0))
   * passed regardless of the bug. Checked by hand against the pre-fix code
   * with this same act()-per-round-trip shape: the spinner showed after the
   * first act() and the outcome was permanently gone after the second,
   * which is exactly what this test would need to catch on a regression.
   */
  it('shows the resend outcome, and it survives the refresh that follows -- not merely in the same tick', async () => {
    const posts = stubFetch({
      company: {
        ...BASE_COMPANY,
        pendingInvites: [{ id: 'inv_1', email: 'new@bts.bz', memberRole: 'OPERATOR', expiresAt: new Date().toISOString(), createdAt: new Date().toISOString(), locationCount: 1 }],
      },
      resendDelivery: { delivered: true, outcome: 'simulated' },
      networkDelayMs: 5,
    });
    await mount();

    const resendButton = Array.from(container!.querySelectorAll('button')).find((b) => b.textContent === 'Resend')!;
    await act(async () => {
      resendButton.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    // Separate act() per real network round trip -- the resend response
    // lands and triggers a refresh in this one, the refresh's own response
    // in the next. (Collapsing both into one act() is exactly the trap this
    // test guards against -- see the comment above.)
    await act(async () => {
      await new Promise((r) => setTimeout(r, 8));
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 8));
    });

    expect(posts.some((p) => p.method === 'POST' && p.url.includes('/invites/inv_1/resend'))).toBe(true);
    expect(container!.querySelector('[role="status"]')).toBeNull(); // settled, not stuck loading
    expect(container!.textContent).toContain('Invitation resent. Email was SIMULATED by this environment, not actually delivered.');
    expect(container!.textContent).toContain('new@bts.bz');
  });

  /**
   * RESEND-BANNER-COPY: this component's own copy of the same bug apps/web
   * had -- "Invitation created" survives being said after a resend, where
   * nothing was created. Locks the two paths to different verbs.
   */
  it('says "resent", never "created", after a resend -- nothing was created', async () => {
    stubFetch({
      company: {
        ...BASE_COMPANY,
        pendingInvites: [{ id: 'inv_1', email: 'new@bts.bz', memberRole: 'OPERATOR', expiresAt: new Date().toISOString(), createdAt: new Date().toISOString(), locationCount: 1 }],
      },
      resendDelivery: { delivered: true, outcome: 'accepted' },
    });
    await mount();

    const resendButton = Array.from(container!.querySelectorAll('button')).find((b) => b.textContent === 'Resend')!;
    await act(async () => {
      resendButton.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 0));
    });

    expect(container!.textContent).toContain('Invitation resent');
    expect(container!.textContent).not.toContain('Invitation created');
  });

  it('refuses to send an invite with no location selected', async () => {
    const posts = stubFetch({ company: { ...BASE_COMPANY, locations: [ACTIVE_LOCATION] } });
    await mount();

    const emailInput = container!.querySelector<HTMLInputElement>('#tc-invite-email')!;
    await act(async () => {
      setValue(emailInput, 'new@bts.bz');
    });
    const sendButton = Array.from(container!.querySelectorAll('button')).find((b) => b.textContent === 'Send invite')!;
    await act(async () => {
      sendButton.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 0));
    });

    expect(container!.textContent).toContain('there is no whole-company grant');
    expect(posts.some((p) => p.url.includes('/invites') && p.method === 'POST')).toBe(false);
  });

  it('sends an invite with email, role and at least one location', async () => {
    const posts = stubFetch({ company: { ...BASE_COMPANY, locations: [ACTIVE_LOCATION] } });
    await mount();

    const emailInput = container!.querySelector<HTMLInputElement>('#tc-invite-email')!;
    await act(async () => {
      setValue(emailInput, 'new@bts.bz');
    });
    const roleSelect = container!.querySelector<HTMLSelectElement>('#tc-invite-role')!;
    await act(async () => {
      roleSelect.value = 'MANAGER';
      roleSelect.dispatchEvent(new Event('change', { bubbles: true }));
    });
    const locationCheckbox = container!.querySelector<HTMLInputElement>('#tc-invite-locations input[type="checkbox"]')!;
    await act(async () => {
      locationCheckbox.click();
    });
    const sendButton = Array.from(container!.querySelectorAll('button')).find((b) => b.textContent === 'Send invite')!;
    await act(async () => {
      sendButton.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 0));
    });

    const invitePost = posts.find((p) => p.url.includes('/invites') && p.method === 'POST');
    expect(invitePost?.body).toMatchObject({ email: 'new@bts.bz', memberRole: 'MANAGER', locationIds: [ACTIVE_LOCATION.id] });
  });

  /**
   * MDF-722: sending an invite sets a local `delivery` state and then calls
   * `onChanged` in the SAME tick. `onChanged` used to be `load`, which set
   * the page's own `loading` to true synchronously -- unmounting the whole
   * body, MembersCard and the outcome alert it had just set along with it,
   * into the full-page spinner. See the resend test above for why this uses
   * `networkDelayMs` and separate `act()` calls per round trip rather than
   * one `setTimeout(0)`: without a real timing gap, React's batching
   * coalesces the mutation's and the refresh's state updates into one
   * commit, and the actual unmount this fixes is never separately painted
   * -- a test shaped the other way passes even against the unfixed code.
   */
  it('shows the invite send outcome, and it survives the refresh that follows -- not merely in the same tick', async () => {
    stubFetch({
      company: { ...BASE_COMPANY, locations: [ACTIVE_LOCATION] },
      inviteDelivery: { delivered: true, outcome: 'simulated' },
      networkDelayMs: 5,
    });
    await mount();

    const emailInput = container!.querySelector<HTMLInputElement>('#tc-invite-email')!;
    await act(async () => {
      setValue(emailInput, 'new@bts.bz');
    });
    const locationCheckbox = container!.querySelector<HTMLInputElement>('#tc-invite-locations input[type="checkbox"]')!;
    await act(async () => {
      locationCheckbox.click();
    });
    const sendButton = Array.from(container!.querySelectorAll('button')).find((b) => b.textContent === 'Send invite')!;
    await act(async () => {
      sendButton.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    // Separate act() per real network round trip -- see the resend test
    // above for why this matters (one act() spanning both responses lets
    // React batch away the exact unmount this fixes).
    await act(async () => {
      await new Promise((r) => setTimeout(r, 8));
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 8));
    });

    expect(container!.querySelector('[role="status"]')).toBeNull(); // settled, not stuck loading
    expect(container!.textContent).toContain('Invitation created. Email was SIMULATED by this environment, not actually delivered.');
    expect(container!.textContent).toContain('Belize Terminal Services'); // the page body, not a blank screen
  });

  it('attaches a hub as a new location', async () => {
    const posts = stubFetch({ company: { ...BASE_COMPANY, locations: [] } });
    await mount();

    const hubSelect = container!.querySelector<HTMLSelectElement>('#tc-add-hub')!;
    await act(async () => {
      hubSelect.value = 'hub_1';
      hubSelect.dispatchEvent(new Event('change', { bubbles: true }));
    });
    const attachButton = Array.from(container!.querySelectorAll('button')).find((b) => b.textContent === 'Attach')!;
    await act(async () => {
      attachButton.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 0));
    });

    const addPost = posts.find((p) => p.url.includes('/locations') && p.method === 'POST');
    expect(addPost?.body).toMatchObject({ hubId: 'hub_1' });
  });

  it('does not remove the location if the confirmation is declined', async () => {
    vi.stubGlobal('confirm', vi.fn(() => false));
    const posts = stubFetch({ company: { ...BASE_COMPANY, locations: [ACTIVE_LOCATION] } });
    await mount();
    const removeButton = Array.from(container!.querySelectorAll('button')).find((b) => b.textContent === 'Remove')!;
    await act(async () => {
      removeButton.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(posts.some((p) => p.method === 'DELETE')).toBe(false);
  });

  it('removes an active location, after confirming which hub and company', async () => {
    const confirmSpy = vi.fn(() => true);
    vi.stubGlobal('confirm', confirmSpy);
    const posts = stubFetch({ company: { ...BASE_COMPANY, locations: [ACTIVE_LOCATION] } });
    await mount();

    const removeButton = Array.from(container!.querySelectorAll('button')).find((b) => b.textContent === 'Remove')!;
    await act(async () => {
      removeButton.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 0));
    });

    expect(confirmSpy).toHaveBeenCalledWith(expect.stringContaining(ACTIVE_LOCATION.hub.name));
    expect(confirmSpy).toHaveBeenCalledWith(expect.stringContaining(BASE_COMPANY.businessName));
    expect(posts.some((p) => p.method === 'DELETE' && p.url.includes(`/locations/${ACTIVE_LOCATION.id}`))).toBe(true);
  });

  it('hides every write control from an admin without terminals.manage', async () => {
    stubFetch({
      adminPermissions: ['terminals.read'],
      company: {
        ...BASE_COMPANY,
        locations: [ACTIVE_LOCATION],
        members: [
          { id: 'm1', userId: 'u1', name: 'Jane Doe', email: 'jane@bts.bz', memberRole: 'OPERATOR', status: 'ENDED', createdAt: new Date().toISOString(), endedAt: new Date().toISOString(), locations: [] },
        ],
        pendingInvites: [{ id: 'inv_1', email: 'new@bts.bz', memberRole: 'OPERATOR', expiresAt: new Date().toISOString(), createdAt: new Date().toISOString(), locationCount: 1 }],
      },
    });
    await mount();

    expect(container!.textContent).not.toContain('Attach');
    expect(container!.textContent).not.toContain('Send invite');
    const buttonText = Array.from(container!.querySelectorAll('button')).map((b) => b.textContent);
    expect(buttonText).not.toContain('Revoke');
    expect(buttonText).not.toContain('Edit');
    expect(buttonText).not.toContain('Reactivate');
    expect(buttonText).not.toContain('Grant');
  });
});
