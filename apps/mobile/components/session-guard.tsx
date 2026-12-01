import { useEffect } from 'react';
import { useRouter, useSegments } from 'expo-router';
import { useAuth } from '../lib/auth-context';

/**
 * One place, above the whole authenticated stack: when the session ends (the server
 * rejects the refresh token, or the person signs out) while they are on ANY screen, send
 * them to sign-in. Screens do not each check this. `index` decides the first launch and
 * `login` is where they are going, so neither is redirected; nor are the screens reached from it.
 */
/** Screens a signed-out person must be able to reach: they exist to get back into an account. */
export const SIGNED_OUT_SCREENS = ['login', 'forgot-password', 'resend-verification', 'reset-password', 'verify-email'];

export function SessionGuard() {
  const { loading, me } = useAuth();
  const segments = useSegments() as string[];
  const router = useRouter();
  const first = segments[0];
  const exempt = first === undefined || SIGNED_OUT_SCREENS.includes(first);
  useEffect(() => {
    if (!loading && !me && !exempt) router.replace('/login' as never);
  }, [loading, me, exempt, router]);
  return null;
}
