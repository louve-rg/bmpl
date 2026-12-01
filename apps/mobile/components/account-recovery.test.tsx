import { beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

const posts: Array<{ path: string; body: any }> = [];
let outcome: (path: string) => unknown = () => ({ ok: true });
const pushed: string[] = [];
vi.mock('expo-router', () => ({
  useRouter: () => ({ push: (p: string) => pushed.push(p), replace: () => {} }),
  Redirect: () => null,
}));
vi.mock('../lib/auth-context', () => ({ useAuth: () => ({ me: null, signIn: async () => {} }) }));
vi.mock('../lib/api', () => ({
  mobileApi: {
    post: async (path: string, body: any) => {
      posts.push({ path, body });
      const r = outcome(path);
      if (r instanceof Error) throw r;
      return r;
    },
  },
}));

import { ApiError } from '../lib/http';
import ForgotPassword from '../app/forgot-password';
import ResendVerification from '../app/resend-verification';
import Login from '../app/login';
import { TRY_AGAIN_SHORTLY } from './account-email-request';

const NEUTRAL = 'If that address has an account, we have sent it a link.';
const send = (label: string, email: string) => {
  fireEvent.change(screen.getByLabelText('Email'), { target: { value: email } });
  fireEvent.click(screen.getByText(label));
};

beforeEach(() => {
  cleanup();
  posts.length = 0;
  pushed.length = 0;
  outcome = () => ({ ok: true });
});

describe.each([
  ['forgot password', ForgotPassword, 'Send reset link', '/auth/forgot-password'],
  ['resend verification', ResendVerification, 'Send verification link', '/auth/resend-verification'],
] as const)('%s', (_n, Screen, label, path) => {
  it('posts the trimmed address to the existing route and shows the neutral sentence', async () => {
    render(<Screen />);
    send(label, '  a@b.c ');
    expect(await screen.findByText(NEUTRAL)).toBeTruthy();
    expect(posts).toEqual([{ path, body: { email: 'a@b.c' } }]);
  });
  it('says exactly the same thing for every address the server accepts', async () => {
    const seen: string[] = [];
    for (const email of ['known@b.c', 'stranger@b.c']) {
      cleanup();
      render(<Screen />);
      send(label, email);
      await waitFor(() => expect(screen.queryByText(NEUTRAL)).toBeTruthy());
      seen.push(document.body.textContent ?? '');
    }
    expect(seen[0]).toBe(seen[1]!.replace('stranger', 'known'));
    expect(document.body.textContent).not.toMatch(/no account|not found|doesn't exist|does not exist|unknown/i);
  });
  it('a 429 gets the try-again-shortly message, one request only, and no neutral sentence', async () => {
    outcome = () => new ApiError('server', 'Too many requests. Please wait a moment and try again.', 429);
    render(<Screen />);
    send(label, 'a@b.c');
    expect(await screen.findByText(TRY_AGAIN_SHORTLY)).toBeTruthy();
    expect(screen.queryByText(NEUTRAL)).toBeNull();
    await new Promise((r) => setTimeout(r, 30));
    expect(posts).toHaveLength(1);
  });
  it('a network failure is not mistaken for success', async () => {
    outcome = () => new ApiError('network', 'You appear to be offline.');
    render(<Screen />);
    send(label, 'a@b.c');
    expect(await screen.findByText('You appear to be offline.')).toBeTruthy();
    expect(screen.queryByText(NEUTRAL)).toBeNull();
  });
  it('sends nothing for an empty address', () => {
    render(<Screen />);
    fireEvent.click(screen.getByText(label));
    expect(posts).toEqual([]);
  });
});

describe('reaching them', () => {
  it('sign-in links to both', () => {
    render(<Login />);
    fireEvent.click(screen.getByText('Forgot your password?'));
    fireEvent.click(screen.getByText('Resend verification email'));
    expect(pushed).toEqual(['/forgot-password', '/resend-verification']);
  });
});
