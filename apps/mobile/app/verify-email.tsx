import { useEffect, useRef, useState } from 'react';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { Text, View } from 'react-native';
import { Banner, Button, colors } from '../components/ui';
import { mobileApi } from '../lib/api';

export const VERIFIED = 'Your email is verified. Thank you!';
export const VERIFY_FAILED = 'This verification link is invalid or has expired.';

/**
 * Where an emailed verification link lands (web path `/verify-email?token=`). Opening the link is
 * the act, as on the website: it posts the token once and reports the outcome. Like the website,
 * any failure reads the same, so the screen says nothing about why a token was refused.
 */
export default function VerifyEmail() {
  const { token } = useLocalSearchParams<{ token?: string }>();
  const router = useRouter();
  const [state, setState] = useState<'loading' | 'ok' | 'error'>('loading');
  const posted = useRef<string | null>(null);

  useEffect(() => {
    if (!token) {
      setState('error');
      return;
    }
    // One post per token: re-renders must not spend a single-use link twice.
    if (posted.current === String(token)) return;
    posted.current = String(token);
    mobileApi
      .post('/auth/verify-email', { token: String(token) })
      .then(() => setState('ok'))
      .catch(() => setState('error'));
  }, [token]);

  return (
    <View style={{ flex: 1, backgroundColor: '#fff', padding: 24, justifyContent: 'center' }}>
      <Text style={{ fontSize: 24, fontWeight: '700', color: colors.text, marginBottom: 16 }}>Email verification</Text>
      {state === 'loading' ? <Text style={{ color: colors.muted }}>Verifying your email…</Text> : null}
      {state === 'ok' ? <Banner tone="info">{VERIFIED}</Banner> : null}
      {state === 'error' ? <Banner tone="error">{VERIFY_FAILED}</Banner> : null}
      {state !== 'loading' ? <Button label="Continue" onPress={() => router.replace('/' as never)} /> : null}
    </View>
  );
}
