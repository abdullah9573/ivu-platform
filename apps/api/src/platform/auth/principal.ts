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

/**
 * A signed-in identity on the registration route (Milestone 1 task 2; threat
 * model IDN-3): a valid person token from a registration client, whose
 * person record may not exist yet. It is never a Principal: no other route
 * accepts it, and it carries no tenant, role or permission.
 */
export interface Registrant {
  readonly issuer: string;
  /** Keycloak user ID (`sub`). */
  readonly subject: string;
  /** Keycloak session ID (`sid`). */
  readonly sessionId: string;
  /** The registration client (`azp`), for example `ivu-applicant`. */
  readonly clientId: string;
  /** The token's `email` claim, if the realm maps it. */
  readonly email: string | undefined;
  /** The token's `email_verified` claim. */
  readonly emailVerified: boolean | undefined;
  /** The person, when this identity has already registered (from the server). */
  readonly existingPersonId: string | undefined;
  /**
   * The token's `given_name` and `family_name` claims: what the person typed
   * on the Keycloak sign-up form (Milestone 1 task 37b (f)). Only the first
   * sign-in (GET /v1/me) uses them; POST /v1/registrations takes the names
   * from its body.
   */
  readonly givenName?: string | undefined;
  readonly familyName?: string | undefined;
}
