import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react';
import type { RoleCode } from '@bmpl/shared';
import { getAccessToken, isNetworkError, mobileApi, onSessionExpired } from './api';

export interface MeView {
  id: string;
  email: string;
  firstName: string;
  lastName: string;
  activeRole: RoleCode | null;
  roles: Array<{ roleCode: RoleCode; label: string; status: string; isSelectable: boolean }>;
}

interface AuthState {
  loading: boolean;
  me: MeView | null;
  /**
   * True when tokens are saved on the device but the server could not be
   * reached to confirm them. The driver is NOT signed out in that case — a lost
   * signal is not a logout. The UI offers a retry (refreshMe).
   */
  offline: boolean;
  signIn: (email: string, password: string) => Promise<void>;
  signOut: () => Promise<void>;
  refreshMe: () => Promise<void>;
  /** Change the active role. The API decides whether it is allowed (APPROVED only); this only asks. */
  switchRole: (roleCode: RoleCode) => Promise<void>;
}

const AuthContext = createContext<AuthState | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [loading, setLoading] = useState(true);
  const [me, setMe] = useState<MeView | null>(null);
  const [offline, setOffline] = useState(false);

  const refreshMe = useCallback(async () => {
    try {
      const token = await getAccessToken();
      if (!token) {
        setMe(null);
        setOffline(false);
        return;
      }
      setMe(await mobileApi.get<MeView>('/me'));
      setOffline(false);
    } catch (e) {
      if (isNetworkError(e)) {
        // Keep whatever we already knew; just say we are offline.
        setOffline(true);
        return;
      }
      setOffline(false);
      setMe(null);
    }
  }, []);

  useEffect(() => {
    // The server ending the session (refresh token rejected) drops to sign-in.
    onSessionExpired(() => setMe(null));
    void (async () => {
      await refreshMe();
      setLoading(false);
    })();
    return () => onSessionExpired(null);
  }, [refreshMe]);

  async function signIn(email: string, password: string) {
    await mobileApi.login(email, password);
    await refreshMe();
  }

  async function signOut() {
    await mobileApi.logout();
    setMe(null);
    setOffline(false);
  }

  async function switchRole(roleCode: RoleCode) {
    await mobileApi.post('/roles/switch', { roleCode });
    await refreshMe();
  }

  return (
    <AuthContext.Provider value={{ loading, me, offline, signIn, signOut, refreshMe, switchRole }}>
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth(): AuthState {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used within AuthProvider');
  return ctx;
}
