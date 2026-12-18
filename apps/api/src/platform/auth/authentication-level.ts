import { levelAtLeast, type AuthenticationLevel } from './principal.js';

/**
 * ACR values of the realm (`acr.loa.map` in docker/keycloak/realm-ivu.json):
 * `pwd` = level 1, `mfa` = level 2. AMR values are set per authenticator in
 * the realm: `pwd` password, `otp` one-time code, `hwk` security key or
 * passkey (RFC 8176). Decision log 2026-12-17.
 */
export const ACR_PASSWORD = 'pwd';
export const ACR_MFA = 'mfa';
const SECOND_FACTORS = ['otp', 'hwk'];
const PHISHING_RESISTANT = 'hwk';

/** The strength of the sign-in behind a token, from its acr and amr. */
export function authenticationLevelOf(
  acr: string | undefined,
  amr: readonly string[],
): AuthenticationLevel {
  if (acr === ACR_MFA && amr.includes(PHISHING_RESISTANT)) return 'phishing_resistant';
  if (acr === ACR_MFA && amr.some((method) => SECOND_FACTORS.includes(method))) return 'mfa';
  return 'password';
}

export interface StepUpCheck {
  readonly level: AuthenticationLevel;
  readonly required: AuthenticationLevel;
  readonly authenticatedAt: Date | undefined;
  readonly stepUp: boolean;
  readonly stepUpMaxAgeSeconds: number;
  readonly clockToleranceSeconds: number;
  readonly now: Date;
}

/**
 * Why the sign-in is not strong or fresh enough, or undefined when it is.
 * A step-up always needs at least MFA and an `auth_time` within the max age.
 */
export function insufficientAuthentication(check: StepUpCheck): 'level' | 'stale' | undefined {
  const required: AuthenticationLevel =
    check.stepUp && !levelAtLeast(check.required, 'mfa') ? 'mfa' : check.required;
  if (!levelAtLeast(check.level, required)) return 'level';
  if (!check.stepUp) return undefined;
  if (check.authenticatedAt === undefined) return 'stale';
  const ageSeconds = (check.now.getTime() - check.authenticatedAt.getTime()) / 1000;
  if (ageSeconds > check.stepUpMaxAgeSeconds + check.clockToleranceSeconds) return 'stale';
  // A sign-in time in the future (beyond the skew) is not trusted either.
  if (ageSeconds < -check.clockToleranceSeconds) return 'stale';
  return undefined;
}
