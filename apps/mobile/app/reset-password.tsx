import { useState } from 'react';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { KeyboardAvoidingView, Platform, Text, TextInput } from 'react-native';
import { Banner, Button, colors } from '../components/ui';
import { mobileApi } from '../lib/api';
import { ApiError, errorMessage } from '../lib/http';
import { TRY_AGAIN_SHORTLY } from '../components/account-email-request';

export const MISSING_TOKEN = 'This reset link is missing its token. Request a new one from the sign-in screen.';
export const RESET_DONE = 'Your password has been reset. You can now sign in.';

/**
 * Where an emailed reset link lands. The route name is the web path (`/reset-password?token=`), so
 * once the OS hands that web link to the app, expo-router resolves it here with no mapping.
 * The token, its expiry and the password rule are all the server's: this posts { token, password }
 * to the same route the website uses and shows the server's own words if it refuses.
 */
export default function ResetPassword() {
  const { token } = useLocalSearchParams<{ token?: string }>();
  const router = useRouter();
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit() {
    if (busy || !token) return;
    setBusy(true);
    setError(null);
    try {
      await mobileApi.post('/auth/reset-password', { token: String(token), password });
      setPassword('');
      setDone(true);
    } catch (e) {
      setError(e instanceof ApiError && e.status === 429 ? TRY_AGAIN_SHORTLY : errorMessage(e, 'Unable to reset password.'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <KeyboardAvoidingView behavior={Platform.OS === 'ios' ? 'padding' : undefined} style={{ flex: 1, backgroundColor: '#fff', padding: 24, justifyContent: 'center' }}>
      <Text style={{ fontSize: 24, fontWeight: '700', color: colors.text, marginBottom: 16 }}>Choose a new password</Text>
      {!token ? (
        <>
          <Banner tone="error">{MISSING_TOKEN}</Banner>
          <Button label="Back to sign in" onPress={() => router.replace('/login' as never)} />
        </>
      ) : done ? (
        <>
          <Banner tone="info">{RESET_DONE}</Banner>
          <Button label="Go to sign in" onPress={() => router.replace('/login' as never)} />
        </>
      ) : (
        <>
          {error ? <Banner tone="error">{error}</Banner> : null}
          <TextInput
            placeholder="New password"
            accessibilityLabel="New password"
            secureTextEntry
            autoCapitalize="none"
            autoCorrect={false}
            textContentType="newPassword"
            value={password}
            onChangeText={setPassword}
            style={{ borderWidth: 1, borderColor: colors.border, borderRadius: 10, padding: 12, marginBottom: 12, fontSize: 16 }}
          />
          <Button label="Update password" onPress={() => void submit()} busy={busy} disabled={!password} />
        </>
      )}
    </KeyboardAvoidingView>
  );
}
