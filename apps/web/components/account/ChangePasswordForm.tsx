'use client';

import { useState } from 'react';
import { api, errorMessage } from '../../lib/api';
import { FormError, FormSuccess } from '../auth/AuthShell';
import { Button, Card, Field, Input } from '../ui';

/**
 * MDF-1751 / MDF-23: POST /auth/change-password revokes every OTHER session
 * for the account and keeps the one making the call signed in. So success is
 * shown here, in place, and says plainly that other devices were signed out;
 * the person is not sent to /login.
 *
 * The two 400 shapes the contract defines (a bare current-password refusal,
 * and the standard Zod {message, errors[]} shape) are already told apart by
 * `errorMessage` -- it prefers `errors[0].message` when present, falling
 * back to the bare `message` otherwise, exactly the "tell them apart by
 * shape, not status code" rule the contract states. No special-casing
 * needed here.
 *
 * "Confirm new password" is client-side only, not duplicated server
 * validation: a typo in a field nobody can see signs the account out
 * everywhere and leaves them holding a password they cannot reproduce, so
 * this catches it before the API ever sees the mismatched value. No
 * existing auth form in this repo has one to reuse (register, reset-password
 * -- checked both) -- this is a new, isolated addition for this form only.
 */
export function ChangePasswordForm() {
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  async function onSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setError(null);
    setDone(false);
    const formEl = e.currentTarget;
    const form = new FormData(formEl);
    const newPassword = form.get('newPassword');
    const confirmPassword = form.get('confirmPassword');
    if (newPassword !== confirmPassword) {
      setError('New password and confirmation do not match.');
      return;
    }
    setSubmitting(true);
    try {
      await api.post('/auth/change-password', {
        currentPassword: form.get('currentPassword'),
        newPassword,
      });
      formEl.reset();
      setDone(true);
      setSubmitting(false);
    } catch (err) {
      setError(errorMessage(err, 'Unable to change your password.'));
      setSubmitting(false);
    }
  }

  return (
    <Card className="p-6">
      <form onSubmit={onSubmit} className="space-y-4">
        <FormError message={error} />
        <FormSuccess
          message={done ? 'Your password was changed. Your other devices were signed out; you stay signed in here.' : null}
        />
        <p className="text-sm text-[color:var(--bmpl-text-muted-strong)]">
          Changing your password signs you out of your other devices. You stay signed in here.
        </p>
        <Field label="Current password" htmlFor="currentPassword">
          <Input id="currentPassword" name="currentPassword" type="password" autoComplete="current-password" required />
        </Field>
        <Field label="New password" htmlFor="newPassword">
          <Input
            id="newPassword"
            name="newPassword"
            type="password"
            autoComplete="new-password"
            required
            placeholder="At least 10 characters, with a letter and a number"
          />
        </Field>
        <Field label="Confirm new password" htmlFor="confirmPassword">
          <Input id="confirmPassword" name="confirmPassword" type="password" autoComplete="new-password" required />
        </Field>
        <div className="pt-2">
          <Button type="submit" disabled={submitting}>
            {submitting ? 'Changing…' : 'Change password'}
          </Button>
        </div>
      </form>
    </Card>
  );
}
