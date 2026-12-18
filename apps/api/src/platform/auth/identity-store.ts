import type { AuthenticationLevel } from './principal.js';

/**
 * Server-side facts about a caller that are read on EVERY request, never from
 * a cache (03-data-model 4.2, threat model IDN-4, TOP-5). Milestone 0 task 12
 * implements it over `core.accounts`, `core.role_grants` and
 * `core.service_principals`; until then the API runs with
 * FailClosedIdentityStore, and tests use InMemoryIdentityStore.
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
}

export interface ServiceRef {
  readonly issuer: string;
  readonly clientId: string;
}

/** `core.accounts.status`. Only `active` may act. */
export type AccountStatus = 'active' | 'locked' | 'closed';

export interface PersonAccount {
  readonly accountId: string;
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
 * Used by the app until task 12 provides the database store: knows no
 * account and no service, so every authenticated request is refused (fail
 * closed). Public routes still work.
 */
export class FailClosedIdentityStore implements IdentityStore {
  findPersonAccount(): Promise<undefined> {
    return Promise.resolve(undefined);
  }

  isSessionRevoked(): Promise<boolean> {
    return Promise.resolve(true);
  }

  findServicePrincipal(): Promise<undefined> {
    return Promise.resolve(undefined);
  }
}
