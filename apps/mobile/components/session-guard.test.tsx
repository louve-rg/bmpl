import { beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render } from '@testing-library/react';

let segments: string[] = [];
let auth: { loading: boolean; me: unknown } = { loading: false, me: { id: 'u1' } };
const replaced: string[] = [];
vi.mock('expo-router', () => ({
  useSegments: () => segments,
  useRouter: () => ({ replace: (p: string) => replaced.push(p) }),
}));
vi.mock('../lib/auth-context', () => ({ useAuth: () => auth }));

import { SessionGuard } from './session-guard';

beforeEach(() => {
  cleanup();
  replaced.length = 0;
  segments = [];
  auth = { loading: false, me: { id: 'u1' } };
});

describe('session guard', () => {
  it('a screen other than index sends the person to /login when the session ends', () => {
    segments = ['property-seeker', 'enquiries', '[id]'];
    const { rerender } = render(<SessionGuard />);
    expect(replaced).toEqual([]); // still signed in
    auth = { loading: false, me: null }; // session expired
    rerender(<SessionGuard />);
    expect(replaced).toEqual(['/login']);
  });
  it('does not redirect while loading, on index, or on login itself', () => {
    auth = { loading: true, me: null };
    segments = ['cart'];
    render(<SessionGuard />);
    cleanup();
    auth = { loading: false, me: null };
    segments = [];
    render(<SessionGuard />);
    cleanup();
    segments = ['login'];
    render(<SessionGuard />);
    expect(replaced).toEqual([]);
  });
  it('does not redirect a signed-out person off the account-recovery screens', () => {
    auth = { loading: false, me: null };
    for (const screen of ['forgot-password', 'resend-verification', 'reset-password', 'verify-email']) {
      segments = [screen];
      render(<SessionGuard />);
      cleanup();
    }
    expect(replaced).toEqual([]);
  });
});
