import { StrictMode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

const posts: Array<{ path: string; body: any }> = [];
let outcome: (path: string) => unknown = () => ({ ok: true });
let params: Record<string, string | undefined> = {};
const replaced: string[] = [];
vi.mock('expo-router', () => ({
  useRouter: () => ({ replace: (p: string) => replaced.push(p) }),
  useLocalSearchParams: () => params,
}));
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
import ResetPassword, { MISSING_TOKEN, RESET_DONE } from '../app/reset-password';
import VerifyEmail, { VERIFIED, VERIFY_FAILED } from '../app/verify-email';
import { TRY_AGAIN_SHORTLY } from './account-email-request';

const TOKEN = 'test-token-test-token';
const submit = (pw: string) => {
  fireEvent.change(screen.getByLabelText('New password'), { target: { value: pw } });
  fireEvent.click(screen.getByText('Update password'));
};

beforeEach(() => {
  cleanup();
  posts.length = 0;
  replaced.length = 0;
  params = { token: TOKEN };
  outcome = () => ({ ok: true });
});

describe('reset password link', () => {
  it('posts the emailed token and the new password to the same route the website uses, then offers sign-in', async () => {
    render(<ResetPassword />);
    submit('a-new-password');
    expect(await screen.findByText(RESET_DONE)).toBeTruthy();
    expect(posts).toEqual([{ path: '/auth/reset-password', body: { token: TOKEN, password: 'a-new-password' } }]);
    fireEvent.click(screen.getByText('Go to sign in'));
    expect(replaced).toEqual(['/login']);
  });
  it("shows the server's own words when it refuses, keeps the form, and never says done", async () => {
    outcome = () => new ApiError('server', 'This reset link is invalid or has expired.', 400);
    render(<ResetPassword />);
    submit('whatever-password');
    expect(await screen.findByText('This reset link is invalid or has expired.')).toBeTruthy();
    expect(screen.queryByText(RESET_DONE)).toBeNull();
    expect(screen.getByLabelText('New password')).toBeTruthy();
  });
  it('uses the fixed throttle copy for a 429', async () => {
    outcome = () => new ApiError('server', 'Throttled', 429);
    render(<ResetPassword />);
    submit('whatever-password');
    expect(await screen.findByText(TRY_AGAIN_SHORTLY)).toBeTruthy();
  });
  it('with no token shows no form and posts nothing', () => {
    params = {};
    render(<ResetPassword />);
    expect(screen.getByText(MISSING_TOKEN)).toBeTruthy();
    expect(screen.queryByLabelText('New password')).toBeNull();
    expect(posts).toEqual([]);
  });
  it('sends nothing for an empty password', () => {
    render(<ResetPassword />);
    fireEvent.click(screen.getByText('Update password'));
    expect(posts).toEqual([]);
  });
});

describe('verify email link', () => {
  it('posts the token once (even under StrictMode, which runs effects twice) and says it is verified', async () => {
    render(<StrictMode><VerifyEmail /></StrictMode>);
    expect(await screen.findByText(VERIFIED)).toBeTruthy();
    expect(posts).toEqual([{ path: '/auth/verify-email', body: { token: TOKEN } }]);
    fireEvent.click(screen.getByText('Continue'));
    expect(replaced).toEqual(['/']);
  });
  it('any refusal reads the same, without saying why', async () => {
    outcome = () => new ApiError('server', 'Token expired at 12:00', 400);
    render(<VerifyEmail />);
    expect(await screen.findByText(VERIFY_FAILED)).toBeTruthy();
    expect(screen.queryByText(/12:00/)).toBeNull();
    expect(screen.queryByText(VERIFIED)).toBeNull();
  });
  it('with no token posts nothing and says the link is invalid', async () => {
    params = {};
    render(<VerifyEmail />);
    await waitFor(() => expect(screen.getByText(VERIFY_FAILED)).toBeTruthy());
    expect(posts).toEqual([]);
  });
});
