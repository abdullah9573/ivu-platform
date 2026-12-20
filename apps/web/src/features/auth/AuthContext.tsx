'use client';

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import { QueryClientContext } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { USE_MOCKS } from '@/lib/mode';
import type { Me, Membership } from './identity';
import type { PortalId } from './permissions';
import { membershipsFor } from './portals';

const KEY = 'ivu-session';
const LIFETIME_MS = 8 * 60 * 60 * 1000;

interface Stored {
  me: Me;
  expiresAt: number;
}

/** Removes drafts, notes and preferences, so the next person on this device sees none of them. */
function clearPersonalData() {
  for (const store of [window.localStorage, window.sessionStorage]) {
    for (const key of Object.keys(store)) {
      if (key.startsWith('ivu-') && key !== 'ivu-text-size') store.removeItem(key);
    }
  }
}

/**
 * The preview session exists only in mock mode. It holds a fake profile and no token. The real
 * sign-in (Keycloak with PKCE) keeps nothing in Web Storage (CONTRIBUTING.md section 4).
 */
function read(): Me | null {
  if (!USE_MOCKS) return null;
  try {
    const stored = JSON.parse(window.sessionStorage.getItem(KEY) ?? 'null') as Stored | null;
    if (!stored || stored.expiresAt < Date.now()) {
      if (stored) clearPersonalData();
      return null;
    }
    // A session saved by an older build has no memberships: sign in again.
    return Array.isArray(stored.me?.memberships) ? stored.me : null;
  } catch {
    return null;
  }
}

type SignIn = { status: 'ok' } | { status: 'mfa' } | { status: 'error'; message: string };

interface Auth {
  user: Me | null;
  /** False until the saved session has been read, so guards do not redirect too early. */
  ready: boolean;
  signIn: (email: string, password: string) => Promise<SignIn>;
  verify: (code: string) => Promise<{ ok: boolean; message?: string }>;
  signOut: () => void;
  /** The active membership of a portal, or undefined when the person has none there. */
  tenantFor: (portal: PortalId) => Membership | undefined;
  /** Switches the active tenant of a portal, for people who work for several. */
  chooseTenant: (portal: PortalId, tenantId: string) => void;
}

const AuthCtx = createContext<Auth | null>(null);

/** Holds who is signed in and which tenant each portal is showing. */
export function AuthProvider({ children }: { children: ReactNode }) {
  const client = useContext(QueryClientContext);
  const [user, setUser] = useState<Me | null>(null);
  const [ready, setReady] = useState(false);
  const [pending, setPending] = useState<Me | null>(null);
  const [chosen, setChosen] = useState<Partial<Record<PortalId, string>>>({});

  useEffect(() => {
    setUser(read());
    setReady(true);
  }, []);

  const start = (me: Me) => {
    const stored: Stored = { me, expiresAt: Date.now() + LIFETIME_MS };
    window.sessionStorage.setItem(KEY, JSON.stringify(stored));
    setUser(me);
  };

  const signIn = useCallback<Auth['signIn']>(async (email, password) => {
    const result = await api.login(email, password);
    if (result.status === 'ok') {
      start(result.me);
      return { status: 'ok' };
    }
    if (result.status === 'mfa') {
      setPending(result.me);
      return { status: 'mfa' };
    }
    return result;
  }, []);

  const verify = useCallback<Auth['verify']>(
    async (code) => {
      const result = await api.verifyMfa(code);
      if (result.ok && pending) {
        start(pending);
        setPending(null);
      }
      return result;
    },
    [pending],
  );

  const signOut = useCallback(() => {
    clearPersonalData();
    client?.clear();
    setUser(null);
    setPending(null);
    setChosen({});
  }, [client]);

  const tenantFor = useCallback<Auth['tenantFor']>(
    (portal) => {
      if (!user) return undefined;
      const open = membershipsFor(portal, user);
      return open.find((m) => m.tenantId === chosen[portal]) ?? open[0];
    },
    [user, chosen],
  );

  const chooseTenant = useCallback<Auth['chooseTenant']>((portal, tenantId) => {
    setChosen((current) => ({ ...current, [portal]: tenantId }));
  }, []);

  const value = useMemo(
    () => ({ user, ready, signIn, verify, signOut, tenantFor, chooseTenant }),
    [user, ready, signIn, verify, signOut, tenantFor, chooseTenant],
  );
  return <AuthCtx.Provider value={value}>{children}</AuthCtx.Provider>;
}

/** The current session. Must be used inside `AuthProvider`. */
export function useAuth(): Auth {
  const ctx = useContext(AuthCtx);
  if (!ctx) throw new Error('useAuth must be used inside AuthProvider');
  return ctx;
}
