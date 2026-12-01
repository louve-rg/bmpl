import { useState } from 'react';
import { KeyboardAvoidingView, Platform, Text, TextInput } from 'react-native';
import { Banner, Button, colors } from './ui';
import { mobileApi } from '../lib/api';
import { ApiError, errorMessage } from '../lib/http';

/** Shown for HTTP 429. These routes are strictly throttled, so a second quick tap lands here. */
export const TRY_AGAIN_SHORTLY = 'Too many requests. Please wait a little while, then try again.';

export interface AccountEmailRequestProps {
  /** POST path, e.g. /auth/forgot-password. Body is { email } and the answer is { ok: true } for any address. */
  path: '/auth/forgot-password' | '/auth/resend-verification';
  title: string;
  intro: string;
  submitLabel: string;
  /** Said after a successful request. Must read the same whether or not the address has an account. */
  confirmation: string;
}

/**
 * A request for an emailed link. The API answers { ok: true } for every address, deliberately, so
 * that the answer cannot be used to find out who has an account. Nothing here may depend on it:
 * success always shows the same sentence, and the only failures shown are ones that say nothing
 * about the address (throttled, offline, a malformed address). The emailed link opens the website,
 * so completing the reset or verification happens there, not in this app.
 */
export function AccountEmailRequest({ path, title, intro, submitLabel, confirmation }: AccountEmailRequestProps) {
  const [email, setEmail] = useState('');
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit() {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await mobileApi.post(path, { email: email.trim() });
      setSent(true);
    } catch (e) {
      // No automatic retry: a 429 is expected here and the person decides when to try again.
      setError(e instanceof ApiError && e.status === 429 ? TRY_AGAIN_SHORTLY : errorMessage(e, 'Could not send the request. Try again.'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <KeyboardAvoidingView
      behavior={Platform.OS === 'ios' ? 'padding' : undefined}
      style={{ flex: 1, backgroundColor: '#fff', padding: 24, justifyContent: 'center' }}
    >
      <Text style={{ fontSize: 24, fontWeight: '700', color: colors.text, marginBottom: 4 }}>{title}</Text>
      <Text style={{ color: colors.muted, marginBottom: 24 }}>{intro}</Text>
      {error ? <Banner tone="error">{error}</Banner> : null}
      {sent ? <Banner tone="info">{confirmation}</Banner> : null}
      <TextInput
        placeholder="Email"
        accessibilityLabel="Email"
        autoCapitalize="none"
        autoCorrect={false}
        keyboardType="email-address"
        value={email}
        onChangeText={setEmail}
        style={{ borderWidth: 1, borderColor: colors.border, borderRadius: 10, padding: 12, marginBottom: 12, fontSize: 16 }}
      />
      <Button label={sent ? 'Send again' : submitLabel} onPress={() => void submit()} busy={busy} disabled={!email.trim()} />
    </KeyboardAvoidingView>
  );
}
