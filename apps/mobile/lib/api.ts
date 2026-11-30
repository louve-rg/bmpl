import Constants from 'expo-constants';
import * as SecureStore from 'expo-secure-store';
import { createApiClient, type TokenStore } from './http';

export { ApiError, isNetworkError } from './http';

/**
 * Mobile API client. Tokens are held in the device secure enclave
 * (expo-secure-store) and sent as Bearer headers — the mobile counterpart to
 * the web's HTTP-only cookies. Same /api/auth/* endpoints as the web; no
 * second auth system. The request/refresh logic lives in ./http (platform-free).
 */
const API_URL =
  (Constants.expoConfig?.extra?.apiUrl as string) ??
  process.env.EXPO_PUBLIC_API_URL ??
  'http://localhost:4000';

const ACCESS_KEY = 'bmpl.access';
const REFRESH_KEY = 'bmpl.refresh';

const secureStore: TokenStore = {
  getAccess: () => SecureStore.getItemAsync(ACCESS_KEY),
  getRefresh: () => SecureStore.getItemAsync(REFRESH_KEY),
  async save(accessToken, refreshToken) {
    await SecureStore.setItemAsync(ACCESS_KEY, accessToken);
    await SecureStore.setItemAsync(REFRESH_KEY, refreshToken);
  },
  async clear() {
    await SecureStore.deleteItemAsync(ACCESS_KEY);
    await SecureStore.deleteItemAsync(REFRESH_KEY);
  },
};

let expiredListener: (() => void) | null = null;
/** The auth context registers here to drop to the sign-in screen when the server ends the session. */
export function onSessionExpired(fn: (() => void) | null) {
  expiredListener = fn;
}

export const mobileApi = createApiClient({
  baseUrl: API_URL,
  store: secureStore,
  onSessionExpired: () => expiredListener?.(),
});

export const getAccessToken = () => secureStore.getAccess();
export const clearTokens = () => secureStore.clear();
