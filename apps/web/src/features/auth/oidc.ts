import {
  Log,
  OidcClient,
  type RefreshState,
  WebStorageStateStore,
  type OidcMetadata,
  type SigninResponse,
} from 'oidc-client-ts';

/**
 * Keycloak sign-in for the browser (milestone 1 task 37; CONTRIBUTING.md section 4):
 *
 * - Authorization code flow with PKCE (S256) through the public clients `ivu-staff` and
 *   `ivu-applicant`; the answer comes back in the URL fragment, so the code never reaches a server
 *   log, and the callback page removes it from the address bar.
 * - Tokens live only in this module's memory: never in Web Storage, cookies, URLs or logs. Only
 *   the short-lived sign-in request (state, nonce, PKCE verifier and the page to return to) waits
 *   in `sessionStorage` across the redirect, as the protocol needs, and is removed on return.
 * - Refresh tokens rotate (the realm sets `revokeRefreshToken`, reuse 0): each refresh keeps only
 *   the new one.
 * - Sign-out revokes the refresh token and ends the Keycloak session with a form POST, so the ID
 *   token hint travels in a request body, not in a URL.
 * - Step-up (RFC 9470): signing in again with the `acr_values` and `max_age` the API asked for.
 */

/** The two browser clients of the realm (`docker/keycloak/realm-ivu.json`). */
export type ClientKind = 'staff' | 'applicant';

/** The client IDs, fixed by the realm. */
export const CLIENT_IDS: Record<ClientKind, string> = {
  staff: 'ivu-staff',
  applicant: 'ivu-applicant',
};

/** What the API asked for in a step-up challenge (RFC 9470). */
export interface StepUpRequest {
  acrValues: string;
  maxAge?: number;
}

/** Tokens held in memory for one signed-in session. */
interface Held {
  kind: ClientKind;
  accessToken: string;
  refreshToken: string | undefined;
  idToken: string | undefined;
  /** Seconds since the epoch. */
  expiresAt: number;
  scope: string | undefined;
  sessionState: string | null;
  profile: SigninResponse['profile'];
}

/** What the sign-in module needs from the outside, so tests can stand in for the browser. */
export interface OidcDeps {
  /** The issuer, for example `http://localhost:8180/realms/ivu`. */
  authority: string;
  /** The web app's origin, for example `http://localhost:3100`. */
  origin: string;
  /** Moves the browser to the sign-in page. */
  navigate: (url: string) => void;
  /** Sends a form POST that leaves the app (the Keycloak sign-out). */
  postForm: (action: string, fields: Record<string, string>) => void;
  /** Seconds since the epoch. */
  now: () => number;
  /** Where the sign-in request waits across the redirect. */
  stateStorage: Storage;
  /** Known provider endpoints; read from discovery when left out. */
  metadata?: Partial<OidcMetadata>;
}

/** Refresh this many seconds before the access token ends. */
const REFRESH_MARGIN_SECONDS = 30;

/** The kind of client a callback path belongs to, or undefined for any other path. */
export function clientOfCallback(pathname: string): ClientKind | undefined {
  const match = /^\/(staff|applicant)\/auth\/callback\/?$/.exec(pathname);
  return match ? (match[1] as ClientKind) : undefined;
}

/** A page inside the app to return to after sign-in: a path, never another site. */
export function safeReturnTo(value: unknown): string {
  return typeof value === 'string' && value.startsWith('/') && !value.startsWith('//')
    ? value
    : '/';
}

/** A random value for the OIDC nonce. */
function randomNonce(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

/** The sign-in session of one browser tab. */
export interface OidcSession {
  /** Sends the browser to Keycloak; the promise never settles because the page leaves. */
  signIn: (
    kind: ClientKind,
    options: { returnTo: string; stepUp?: StepUpRequest },
  ) => Promise<void>;
  /** Finishes the sign-in on the callback page and answers the page to return to. */
  completeSignIn: (kind: ClientKind, url: string) => Promise<string>;
  /** The current access token, refreshed when it is about to end; undefined when signed out. */
  accessToken: () => Promise<string | undefined>;
  /** Which client the person signed in with, or undefined. */
  signedInWith: () => ClientKind | undefined;
  /** Signs in again with the level the API asked for, and comes back to the same page. */
  stepUp: (request: StepUpRequest, returnTo: string) => Promise<void>;
  /** Forgets the tokens, revokes the refresh token and ends the Keycloak session. */
  signOut: () => Promise<void>;
  /** Forgets the tokens in this tab and revokes the refresh token, without leaving the page. */
  forget: () => void;
}

/** Creates the sign-in session. Call once per tab. */
export function createOidcSession(deps: OidcDeps): OidcSession {
  // oidc-client-ts logs nothing unless asked; say so, so no token can reach a log (task 37).
  Log.setLevel(Log.NONE);

  const clients: Record<ClientKind, OidcClient> = {
    staff: makeClient('staff'),
    applicant: makeClient('applicant'),
  };
  let held: Held | undefined;
  let refreshing: Promise<string | undefined> | undefined;

  function makeClient(kind: ClientKind): OidcClient {
    return new OidcClient({
      authority: deps.authority,
      client_id: CLIENT_IDS[kind],
      redirect_uri: `${deps.origin}/${kind}/auth/callback`,
      post_logout_redirect_uri: `${deps.origin}/${kind}/auth/signed-out`,
      response_type: 'code',
      response_mode: 'fragment',
      scope: 'openid',
      loadUserInfo: false,
      stateStore: new WebStorageStateStore({ prefix: 'ivu-oidc.', store: deps.stateStorage }),
      ...(deps.metadata ? { metadata: deps.metadata } : {}),
    });
  }

  const hold = (kind: ClientKind, response: SigninResponse, previous?: Held) => {
    held = {
      kind,
      accessToken: response.access_token,
      // Rotation: the new refresh token replaces the old one, which Keycloak has revoked.
      refreshToken: response.refresh_token ?? undefined,
      idToken: response.id_token ?? previous?.idToken,
      // From the lifetime, on the injected clock, so a test or a skewed device clock agrees.
      expiresAt: deps.now() + Math.max(0, response.expires_in ?? 0),
      scope: response.scope ?? previous?.scope,
      sessionState: response.session_state ?? previous?.sessionState ?? null,
      profile: response.profile ?? previous?.profile,
    };
  };

  const signIn: OidcSession['signIn'] = async (kind, { returnTo, stepUp }) => {
    const request = await clients[kind].createSigninRequest({
      state: { returnTo: safeReturnTo(returnTo) },
      nonce: randomNonce(),
      ...(stepUp ? { acr_values: stepUp.acrValues } : {}),
      ...(stepUp?.maxAge !== undefined ? { max_age: stepUp.maxAge } : {}),
    });
    deps.navigate(request.url);
  };

  const completeSignIn: OidcSession['completeSignIn'] = async (kind, url) => {
    const response = await clients[kind].processSigninResponse(url);
    hold(kind, response);
    const state = response.userState as { returnTo?: unknown } | undefined;
    return safeReturnTo(state?.returnTo);
  };

  const refresh = async (current: Held): Promise<string | undefined> => {
    if (!current.refreshToken) {
      held = undefined;
      return undefined;
    }
    try {
      const response = await clients[current.kind].useRefreshToken({
        // The library exports RefreshState as a type only; this object has the same fields.
        state: {
          refresh_token: current.refreshToken,
          id_token: current.idToken,
          session_state: current.sessionState,
          scope: current.scope,
          profile: current.profile,
        } as RefreshState,
      });
      hold(current.kind, response, current);
      return held?.accessToken;
    } catch {
      // An ended or revoked session: the person signs in again.
      held = undefined;
      return undefined;
    }
  };

  const accessToken: OidcSession['accessToken'] = async () => {
    const current = held;
    if (!current) return undefined;
    if (current.expiresAt - deps.now() > REFRESH_MARGIN_SECONDS) return current.accessToken;
    // One refresh at a time: a second call waits for the first, so a rotated token is used once.
    refreshing ??= refresh(current).finally(() => {
      refreshing = undefined;
    });
    return refreshing;
  };

  const signOut: OidcSession['signOut'] = async () => {
    const current = held;
    held = undefined;
    if (!current) return;
    const client = clients[current.kind];
    if (current.refreshToken) {
      // Best effort: the end-session request below ends the session in any case.
      await client.revokeToken(current.refreshToken, 'refresh_token').catch(() => undefined);
    }
    const endSession = await client.metadataService.getEndSessionEndpoint();
    if (!endSession) return;
    deps.postForm(endSession, {
      client_id: CLIENT_IDS[current.kind],
      post_logout_redirect_uri: `${deps.origin}/${current.kind}/auth/signed-out`,
      ...(current.idToken ? { id_token_hint: current.idToken } : {}),
    });
  };

  return {
    signIn,
    completeSignIn,
    accessToken,
    signedInWith: () => held?.kind,
    stepUp: (request, returnTo) => signIn(held?.kind ?? 'staff', { returnTo, stepUp: request }),
    signOut,
    forget: () => {
      const current = held;
      held = undefined;
      // Best effort: a refresh token that is no longer wanted should not stay usable at Keycloak.
      if (current?.refreshToken)
        void clients[current.kind]
          .revokeToken(current.refreshToken, 'refresh_token')
          .catch(() => undefined);
    },
  };
}

/** Sends a hidden form POST, used to end the Keycloak session without a token in the URL. */
export function postFormInBrowser(action: string, fields: Record<string, string>): void {
  const form = document.createElement('form');
  form.method = 'POST';
  form.action = action;
  form.hidden = true;
  for (const [name, value] of Object.entries(fields)) {
    const input = document.createElement('input');
    input.type = 'hidden';
    input.name = name;
    input.value = value;
    form.append(input);
  }
  document.body.append(form);
  form.submit();
}

/**
 * The Keycloak issuer from the build, or undefined when sign-in is not configured. Only https, or
 * plain http on this machine (localhost) for local work: tokens never cross a network unencrypted.
 */
export function configuredAuthority(
  value: string | undefined = process.env.NEXT_PUBLIC_KEYCLOAK_ISSUER,
): string | undefined {
  if (!value || !/^https?:\/\/[^/]+\/realms\/[a-z0-9-]+$/.test(value)) return undefined;
  return isSecureOrLocal(value) ? value : undefined;
}

/** True for an https URL, or an http URL whose host is this machine. */
export function isSecureOrLocal(value: string): boolean {
  try {
    const url = new URL(value);
    if (url.protocol === 'https:') return true;
    return url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  } catch {
    return false;
  }
}
