'use client';

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { QueryClientContext } from '@tanstack/react-query';
import { api, configureApiAuth } from '@/lib/api';
import { USE_MOCKS } from '@/lib/mode';
import {
  meFromResponse,
  parseMeResponse,
  type Me,
  type Membership,
  type TenantLabel,
} from './identity';
import {
  configuredAuthority,
  createOidcSession,
  postFormInBrowser,
  type ClientKind,
  type OidcSession,
} from './oidc';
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
 * sign-in keeps its tokens in memory only (oidc.ts), so a reload signs the person out of this tab.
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

/**
 * Loads `GET /v1/me` and builds the menus' view of the person. Each access entry carries its
 * tenant's name and type (task 37b (a)), so no tenant is read separately: a person without
 * `core.tenant.read` still sees their organisation. Only an entry without them (an older answer)
 * asks `GET /v1/tenants/{id}`, and a tenant the person may not read keeps a plain name. An answer
 * that is not the contract's shape signs nobody in.
 */
async function loadMe(previewPersonId?: string): Promise<Me | null> {
  const response = parseMeResponse(await api.me(previewPersonId));
  if (!response) return null;
  const unlabelled = response.access.filter((a) => !a.tenantName || !a.tenantType);
  const ids = [...new Set(unlabelled.map((a) => a.tenantId))];
  const labels = await Promise.all(
    ids.map((id) => api.tenantLabel(id).catch((): TenantLabel | undefined => undefined)),
  );
  const tenants = new Map<string, TenantLabel>();
  ids.forEach((id, i) => {
    const label = labels[i];
    if (label) tenants.set(id, label);
  });
  return meFromResponse(response, tenants);
}

const NOT_LOADED = 'We could not load your account. Try again.';

type SignIn = { status: 'ok' } | { status: 'mfa' } | { status: 'error'; message: string };

interface Auth {
  user: Me | null;
  /** False until the saved session has been read, so guards do not redirect too early. */
  ready: boolean;
  /** True when the Keycloak sign-in is configured (outside mock mode). */
  canUseKeycloak: boolean;
  /** Preview sign-in, mock mode only. */
  signIn: (email: string, password: string) => Promise<SignIn>;
  /** Preview second step, mock mode only. */
  verify: (code: string) => Promise<{ ok: boolean; message?: string }>;
  /** Preview only: opens a portal as one preview person, without the form. Refused outside mock mode. */
  previewOpen: (personId: string) => Promise<boolean>;
  /** Sends the browser to Keycloak with one of the two clients. */
  startSignIn: (kind: ClientKind, returnTo: string) => Promise<void>;
  /** Finishes a Keycloak sign-in on the callback page; answers the page to go to next. */
  finishSignIn: (kind: ClientKind, url: string) => Promise<string>;
  signOut: () => void;
  /** The active membership of a portal, or undefined when the person has none there. */
  tenantFor: (portal: PortalId) => Membership | undefined;
  /** Switches the active tenant of a portal, for people who work for several. */
  chooseTenant: (portal: PortalId, tenantId: string) => void;
}

const AuthCtx = createContext<Auth | null>(null);

/** Props of AuthProvider. */
export interface AuthProviderProps {
  children: ReactNode;
  /** The sign-in session; tests pass their own. Built from the build settings when left out. */
  session?: OidcSession | null;
}

/** The browser's sign-in session, or null in mock mode or when Keycloak is not configured. */
function browserSession(): OidcSession | null {
  const authority = configuredAuthority();
  if (USE_MOCKS || !authority) return null;
  return createOidcSession({
    authority,
    origin: window.location.origin,
    navigate: (url) => window.location.assign(url),
    postForm: postFormInBrowser,
    now: () => Date.now() / 1000,
    stateStorage: window.sessionStorage,
  });
}

/** Holds who is signed in and which tenant each portal is showing. */
export function AuthProvider({ children, session: given }: AuthProviderProps) {
  const client = useContext(QueryClientContext);
  const [user, setUser] = useState<Me | null>(null);
  const [ready, setReady] = useState(false);
  const [pending, setPending] = useState<string | null>(null);
  const [chosen, setChosen] = useState<Partial<Record<PortalId, string>>>({});
  // Built on first use: a child's effect (the callback page) runs before this provider's effect.
  const session = useRef<OidcSession | null | undefined>(undefined);
  const oidcSession = useCallback((): OidcSession | null => {
    if (session.current === undefined)
      session.current = given === undefined ? browserSession() : given;
    return session.current;
  }, [given]);
  const [canUseKeycloak, setCanUseKeycloak] = useState(false);

  const end = useCallback(() => {
    clearPersonalData();
    client?.clear();
    setUser(null);
    setPending(null);
    setChosen({});
  }, [client]);

  useEffect(() => {
    const oidc = oidcSession();
    setCanUseKeycloak(oidc !== null);
    configureApiAuth({
      accessToken: async () => oidc?.accessToken(),
      onStepUp: (request) => {
        void oidc?.stepUp(request, `${window.location.pathname}${window.location.search}`);
      },
      onSignedOut: () => {
        if (!oidc) return;
        oidc.forget();
        end();
      },
    });
    setUser(read());
    setReady(true);
  }, [oidcSession, end]);

  // Mock mode only: the preview profile is fake and carries no token.
  const start = useCallback((me: Me) => {
    const stored: Stored = { me, expiresAt: Date.now() + LIFETIME_MS };
    window.sessionStorage.setItem(KEY, JSON.stringify(stored));
    setUser(me);
  }, []);

  const signIn = useCallback<Auth['signIn']>(
    async (email, password) => {
      if (!USE_MOCKS) return { status: 'error', message: 'Use the sign-in button instead.' };
      const result = await api.login(email, password);
      if (result.status === 'error') return result;
      if (result.status === 'mfa') {
        setPending(result.personId);
        return { status: 'mfa' };
      }
      const me = await loadMe(result.personId).catch(() => null);
      if (!me) return { status: 'error', message: NOT_LOADED };
      start(me);
      return { status: 'ok' };
    },
    [start],
  );

  const verify = useCallback<Auth['verify']>(
    async (code) => {
      const result = await api.verifyMfa(code);
      if (result.ok && pending) {
        const me = await loadMe(pending).catch(() => null);
        if (!me) return { ok: false, message: NOT_LOADED };
        start(me);
        setPending(null);
      }
      return result;
    },
    [pending, start],
  );

  const previewOpen = useCallback<Auth['previewOpen']>(
    async (personId) => {
      if (!USE_MOCKS) return false;
      const me = await loadMe(personId).catch(() => null);
      if (!me) return false;
      start(me);
      return true;
    },
    [start],
  );

  const startSignIn = useCallback<Auth['startSignIn']>(
    async (kind, returnTo) => {
      await oidcSession()?.signIn(kind, { returnTo });
    },
    [oidcSession],
  );

  const finishSignIn = useCallback<Auth['finishSignIn']>(
    async (kind, url) => {
      const oidc = oidcSession();
      if (!oidc) throw new Error('Sign-in is not configured.');
      const returnTo = await oidc.completeSignIn(kind, url);
      // Any failure after the code exchange drops the tokens, so a tab that says "we could not
      // sign you in" holds nothing usable.
      let me: Me | null = null;
      try {
        me = await loadMe();
      } finally {
        if (!me) oidc.forget();
      }
      if (!me) throw new Error('The account answer was not readable.');
      setUser(me);
      return returnTo;
    },
    [oidcSession],
  );

  const signOut = useCallback(() => {
    end();
    void oidcSession()?.signOut();
  }, [end, oidcSession]);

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
    () => ({
      user,
      ready,
      canUseKeycloak,
      signIn,
      verify,
      previewOpen,
      startSignIn,
      finishSignIn,
      signOut,
      tenantFor,
      chooseTenant,
    }),
    [
      user,
      ready,
      canUseKeycloak,
      signIn,
      verify,
      previewOpen,
      startSignIn,
      finishSignIn,
      signOut,
      tenantFor,
      chooseTenant,
    ],
  );
  return <AuthCtx.Provider value={value}>{children}</AuthCtx.Provider>;
}

/** The current session. Must be used inside `AuthProvider`. */
export function useAuth(): Auth {
  const ctx = useContext(AuthCtx);
  if (!ctx) throw new Error('useAuth must be used inside AuthProvider');
  return ctx;
}
