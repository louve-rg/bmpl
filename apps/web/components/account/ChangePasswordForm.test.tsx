// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ChangePasswordForm } from './ChangePasswordForm';

// Same convention as addresses/page.test.tsx -- no @testing-library/react in this repo.
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const router = { push: vi.fn(), refresh: vi.fn() };
vi.mock('next/navigation', () => ({
  useRouter: () => router,
}));

const apiPost = vi.fn((_path: string, _body: unknown) => Promise.resolve({ ok: true }));
vi.mock('../../lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/api')>()),
  api: {
    get: vi.fn(),
    post: (...args: [string, unknown]) => apiPost(...args),
    patch: vi.fn(),
    del: vi.fn(),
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
  vi.clearAllMocks();
});

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

function mount() {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(<ChangePasswordForm />);
  });
}

function setValue(name: string, value: string) {
  const el = container!.querySelector(`[name="${name}"]`) as HTMLInputElement;
  act(() => {
    el.value = value;
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

function submit() {
  const form = container!.querySelector('form')!;
  act(() => {
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  });
}

/**
 * MDF-23 / MDF-1751 contract: POST /auth/change-password revokes every OTHER
 * session and keeps the caller's own signed in. So the form must stay on the
 * page, confirm in place, and tell the person their other devices were signed
 * out -- never send them to /login.
 */
describe('ChangePasswordForm (MDF-925/MDF-923)', () => {
  it('says other devices get signed out, and this one does not, before any submission happens', async () => {
    mount();
    await flush();

    expect(container!.textContent).toContain('signs you out of your other devices');
    expect(container!.textContent).toContain('You stay signed in here');
    expect(container!.textContent).not.toContain('including this one');
    expect(apiPost).not.toHaveBeenCalled();
  });

  it('submits currentPassword and newPassword to POST /auth/change-password -- confirmPassword never leaves the browser', async () => {
    mount();
    await flush();
    setValue('currentPassword', 'old-password-1');
    setValue('newPassword', 'new-password-2');
    setValue('confirmPassword', 'new-password-2');
    submit();
    await flush();

    expect(apiPost).toHaveBeenCalledWith('/auth/change-password', {
      currentPassword: 'old-password-1',
      newPassword: 'new-password-2',
    });
  });

  it('on success, stays signed in on this page and says other devices were signed out', async () => {
    mount();
    await flush();
    setValue('currentPassword', 'old-password-1');
    setValue('newPassword', 'new-password-2');
    setValue('confirmPassword', 'new-password-2');
    submit();
    await flush();

    expect(router.push).not.toHaveBeenCalled();
    expect(container!.textContent).toContain('Your password was changed');
    expect(container!.textContent).toContain('Your other devices were signed out');
    const button = container!.querySelector('button[type="submit"]') as HTMLButtonElement;
    expect(button.disabled).toBe(false);
    expect((container!.querySelector('[name="newPassword"]') as HTMLInputElement).value).toBe('');
  });

  it('refuses a mismatched confirmation client-side, without ever calling the API', async () => {
    mount();
    await flush();
    setValue('currentPassword', 'old-password-1');
    setValue('newPassword', 'new-password-2');
    setValue('confirmPassword', 'typo-password-2');
    submit();
    await flush();

    expect(container!.textContent).toContain('New password and confirmation do not match.');
    expect(apiPost).not.toHaveBeenCalled();
    expect(router.push).not.toHaveBeenCalled();
  });

  it('shows the bare current-password refusal (no errors array) by its own message', async () => {
    apiPost.mockRejectedValueOnce({ message: 'Current password is incorrect.' });
    mount();
    await flush();
    submit();
    await flush();

    expect(container!.textContent).toContain('Current password is incorrect.');
    expect(router.push).not.toHaveBeenCalled();
  });

  it('shows the specific field reason for the Zod-shape 400, not the generic "Validation failed" wrapper', async () => {
    apiPost.mockRejectedValueOnce({
      message: 'Validation failed: newPassword — Password must be at least 10 characters.',
      errors: [{ path: 'newPassword', message: 'Password must be at least 10 characters.' }],
    });
    mount();
    await flush();
    submit();
    await flush();

    expect(container!.textContent).toContain('Password must be at least 10 characters.');
    expect(container!.textContent).not.toContain('Validation failed');
    expect(router.push).not.toHaveBeenCalled();
  });

  it('re-enables the button after a failed submit, so the person can try again', async () => {
    apiPost.mockRejectedValueOnce({ message: 'Current password is incorrect.' });
    mount();
    await flush();
    submit();
    await flush();

    const button = container!.querySelector('button[type="submit"]') as HTMLButtonElement;
    expect(button.disabled).toBe(false);
    expect(button.textContent).toBe('Change password');
  });
});
