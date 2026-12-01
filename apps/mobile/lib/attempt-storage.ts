import * as SecureStore from 'expo-secure-store';
import type { AttemptStorage, StoredAttempt } from './attempt-key';

const KEY = 'bmpl.checkout-attempt';

/** Device-persistent storage for the checkout attempt key (see attempt-key.ts for why this and not a tab-scoped store). */
export const checkoutAttemptStorage: AttemptStorage = {
  async read(): Promise<StoredAttempt | null> {
    const raw = await SecureStore.getItemAsync(KEY);
    if (!raw) return null;
    const p = JSON.parse(raw) as { key?: unknown; fingerprint?: unknown };
    return typeof p.key === 'string' && typeof p.fingerprint === 'string' ? { key: p.key, fingerprint: p.fingerprint } : null;
  },
  write: (a) => SecureStore.setItemAsync(KEY, JSON.stringify(a)),
  clear: () => SecureStore.deleteItemAsync(KEY),
};
