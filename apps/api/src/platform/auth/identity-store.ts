import type { AuthenticationLevel } from './principal.js';

/**
 * Server-side facts about a caller that are read on EVERY request, never from
 * a cache (03-data-model 4.2, threat model IDN-4, TOP-5). The API uses
 * DatabaseIdentityStore (database-identity-store.ts) over `core.accounts`,
 * `core.session_revocations`, `core.role_grants` and
 * `core.service_principals` (task 12); unit tests use InMemoryIdentityStore.
 */
export interface IdentityStore {
  /** The account for `(idp_issuer, idp_subject)`, or undefined if none. */
  findPersonAccount(ref: IdentityRef): Promise<PersonAccount | undefined>;

  /**
   * True when the session was ended (logout, "end all sessions", password
   * reset, offboarding) or the account's tokens issued before a cut-off time
   * were revoked. Keyed by Keycloak `sid` (decision log 2026-12-17).
   */
  isSessionRevoked(ref: SessionRef): Promise<boolean>;

  /**
   * True when the Keycloak session is on the back-channel logout denylist,
   * for an identity that has no account yet (the registration route,
   * Milestone 1 task 2): there is no token cut-off to compare, so this is the
   * whole session check. Fails closed (an empty session id counts as ended).
   */
  isSessionDenylisted(ref: {
    readonly issuer: string;
    readonly sessionId: string;
  }): Promise<boolean>;

  /** The service principal registered for this Keycloak client, if any. */
  findServicePrincipal(ref: ServiceRef): Promise<ServiceAccount | undefined>;
}

export interface IdentityRef {
  readonly issuer: string;
  readonly subject: string;
}

export interface SessionRef extends IdentityRef {
  readonly sessionId: string;
  readonly issuedAt: Date;
  /**
   * The last sign-in (`auth_time`), which a refreshed token keeps:
   * the per-account cut-off is compared with it (task 3 review B1), so a
   * token refreshed from a session started before a sign-out is refused.
   */
  readonly authenticatedAt?: Date | undefined;
}

export interface ServiceRef {
  readonly issuer: string;
  readonly clientId: string;
}

/** `core.accounts.status`. Only `active` may act. */
export type AccountStatus = 'active' | 'locked' | 'closed';

export interface PersonAccount {
  readonly accountId: string;
  /** `core.persons` id: the person behind the account, for self scope (D4). */
  readonly personId: string;
  readonly status: AccountStatus;
  /**
   * The strongest sign-in any of the person's current grants needs, from
   * `roles.requires_mfa` and the HQ privileged roles (decision log
   * 2026-12-17: phishing-resistant MFA for HQ privileged roles).
   */
  readonly requiredAuthenticationLevel: AuthenticationLevel;
}

export interface ServiceAccount {
  readonly servicePrincipalId: string;
  readonly status: 'active' | 'disabled';
}

/** Injection token for the IdentityStore. */
export const IDENTITY_STORE = Symbol('IDENTITY_STORE');

/**
 * Knows no account and no service, so every authenticated request is
 * refused (fail closed); public routes still work. For processes that serve
 * only public routes and for tests; the API uses DatabaseIdentityStore.
 */
export class FailClosedIdentityStore implements IdentityStore {
  findPersonAccount(): Promise<undefined> {
    return Promise.resolve(undefined);
  }

  isSessionRevoked(): Promise<boolean> {
    return Promise.resolve(true);
  }

  isSessionDenylisted(): Promise<boolean> {
    return Promise.resolve(true);
  }

  findServicePrincipal(): Promise<undefined> {
    return Promise.resolve(undefined);
  }
}
