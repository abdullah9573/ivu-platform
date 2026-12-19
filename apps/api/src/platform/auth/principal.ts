/**
 * Who is calling (03-data-model 4.1). Tokens carry identity only (user,
 * session, sign-in strength); roles, memberships and tenants are loaded on
 * the server, never read from the token (03-data-model 4.2).
 */
export type PrincipalKind = 'person' | 'service';

/**
 * Strength of a sign-in, weakest first. `password`: password only (acr
 * `pwd`). `mfa`: password and a second factor (acr `mfa`, amr `otp` or
 * `hwk`). `phishing_resistant`: the second factor was a security key or
 * passkey (acr `mfa`, amr `hwk`).
 */
export const AUTHENTICATION_LEVELS = ['password', 'mfa', 'phishing_resistant'] as const;
export type AuthenticationLevel = (typeof AUTHENTICATION_LEVELS)[number];

export function levelAtLeast(actual: AuthenticationLevel, required: AuthenticationLevel): boolean {
  return AUTHENTICATION_LEVELS.indexOf(actual) >= AUTHENTICATION_LEVELS.indexOf(required);
}

export interface PersonPrincipal {
  readonly kind: 'person';
  /** `core.accounts` id of the signed-in account. */
  readonly accountId: string;
  /** `core.persons` id of the signed-in person, from the server (never the token). */
  readonly personId: string;
  readonly issuer: string;
  /** Keycloak user ID (`sub`); unique only per issuer. */
  readonly subject: string;
  /** Keycloak session ID (`sid`). */
  readonly sessionId: string;
  /** The web client the person signed in through (`azp`). */
  readonly clientId: string;
  readonly authenticationLevel: AuthenticationLevel;
  /** When the person last actively signed in (`auth_time`), if known. */
  readonly authenticatedAt: Date | undefined;
}

export interface ServicePrincipal {
  readonly kind: 'service';
  /** `core.service_principals` id. */
  readonly servicePrincipalId: string;
  readonly issuer: string;
  readonly subject: string;
  /** The Keycloak client of the service (`azp`). */
  readonly clientId: string;
}

export type Principal = PersonPrincipal | ServicePrincipal;
