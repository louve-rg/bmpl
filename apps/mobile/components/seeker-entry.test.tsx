import { useEffect } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

type Role = { roleCode: string; label: string; status: string; isSelectable: boolean };
const pushed: string[] = [];
const posts: Array<{ path: string; body: any }> = [];
let me: any;
let postResult: unknown = {};
const refreshMe = vi.fn(async () => {});

vi.mock('expo-router', () => ({
  useRouter: () => ({ push: (p: string) => pushed.push(p), replace: () => {} }),
  useFocusEffect: (cb: () => void) => useEffect(cb, []),
}));
vi.mock('../lib/auth-context', () => ({ useAuth: () => ({ me, offline: false, refreshMe }) }));
vi.mock('../lib/api', () => ({
  mobileApi: {
    get: async () => ({ count: 0 }), // Home's unread-count row; covered in notifications.test.tsx
    post: async (path: string, body?: any) => {
      posts.push({ path, body });
      if (postResult instanceof Error) throw postResult;
      return postResult;
    },
  },
}));

import { ApiError } from '../lib/http';
import Home from '../app/(tabs)/home';
import { visibleSections, type NavUser } from '../lib/nav';

const role = (roleCode: string, status = 'APPROVED'): Role => ({ roleCode, label: roleCode, status, isSelectable: status === 'APPROVED' });
const account = (...roles: Role[]) => ({ id: 'u1', email: 'a@b.c', firstName: 'Ana', lastName: 'B', activeRole: 'CUSTOMER', roles });

beforeEach(() => {
  cleanup();
  pushed.length = 0;
  posts.length = 0;
  postResult = {};
  refreshMe.mockClear();
  me = account(role('CUSTOMER')); // a CUSTOMER-only account: no owner, no agent, no job seeker
});

describe('a customer-only account can reach discovery from Home', () => {
  const entries: Array<[string, string]> = [
    ['Browse properties', '/realestate'],
    ['Saved properties', '/property-seeker/saved'],
    ['Saved searches', '/property-seeker/saved-searches'],
    ['My inquiries', '/property-seeker/enquiries'],
    ['My viewings', '/property-seeker/viewings'],
    ['Recently viewed', '/property-seeker/recent'],
    ['Browse jobs', '/connect'],
  ];
  for (const [label, href] of entries) {
    it(`${label} opens ${href}`, () => {
      render(<Home />);
      fireEvent.click(screen.getByText(label));
      expect(pushed).toEqual([href]);
    });
  }
  it('and it still shows no Real Estate or Belize Connect area, because the gate is unchanged', () => {
    render(<Home />);
    expect(screen.queryByText('Real Estate')).toBeNull();
    expect(screen.queryByText('Belize Connect')).toBeNull();
  });
});

describe('opting in to the Belize Connect workspace', () => {
  it('asks the same endpoint web does, with no documents, then refreshes who the person is', async () => {
    render(<Home />);
    fireEvent.click(screen.getByText('Turn on Belize Connect'));
    await waitFor(() => expect(refreshMe).toHaveBeenCalledTimes(1));
    expect(posts).toEqual([{ path: '/roles/applications', body: { roleCode: 'JOB_SEEKER', documentKeys: [] } }]);
  });
  it("a refusal is shown in the server's words and nothing is refreshed", async () => {
    postResult = new ApiError('server', 'You already have a Job Seeker role or a pending request.', 400);
    render(<Home />);
    fireEvent.click(screen.getByText('Turn on Belize Connect'));
    expect(await screen.findByText('You already have a Job Seeker role or a pending request.')).toBeTruthy();
    expect(refreshMe).not.toHaveBeenCalled();
  });
  it('is not offered to someone who already holds, or has a pending or declined, Job Seeker role', () => {
    for (const status of ['APPROVED', 'PENDING', 'REJECTED', 'REVOKED']) {
      cleanup();
      me = account(role('CUSTOMER'), role('JOB_SEEKER', status));
      render(<Home />);
      expect(screen.queryByText('Turn on Belize Connect')).toBeNull();
    }
  });
});

describe('the gate itself is unchanged for every role combination', () => {
  const ROLES = ['CUSTOMER', 'DELIVERY_DRIVER', 'JOB_SEEKER', 'PROPERTY_OWNER', 'REAL_ESTATE_AGENT', 'VENDOR'] as const;
  it('visibleSections matches the written-out rule for all 64 combinations of approved roles', () => {
    for (let mask = 0; mask < 1 << ROLES.length; mask++) {
      const held = ROLES.filter((_, i) => mask & (1 << i));
      const user = { id: 'u', activeRole: null, roles: held.map((roleCode) => ({ roleCode, status: 'APPROVED' })) } as NavUser;
      const has = (c: string) => (held as readonly string[]).includes(c);
      const expected = [
        ...(has('CUSTOMER') ? ['customer'] : []),
        ...(has('DELIVERY_DRIVER') ? ['driver'] : []),
        ...(has('JOB_SEEKER') ? ['connect'] : []),
        ...(has('PROPERTY_OWNER') || has('REAL_ESTATE_AGENT') ? ['realestate'] : []),
      ];
      expect(visibleSections(user).map((s) => s.id), held.join('+') || 'no roles').toEqual(expected);
    }
  });
  it('a role that is not APPROVED opens nothing', () => {
    const user = { id: 'u', activeRole: null, roles: [{ roleCode: 'PROPERTY_OWNER', status: 'PENDING' }, { roleCode: 'JOB_SEEKER', status: 'REVOKED' }] } as NavUser;
    expect(visibleSections(user)).toEqual([]);
  });
});
