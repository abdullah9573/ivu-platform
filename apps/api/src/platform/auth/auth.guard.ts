import {
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  ServiceUnavailableException,
  UnauthorizedException,
  type CanActivate,
  type ExecutionContext,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import {
  AccessTokenVerifier,
  AuthUnavailableError,
  InvalidTokenError,
  type VerifiedAccessToken,
} from './access-token-verifier.js';
import {
  FirstSignInMetadata,
  RouteAudienceMetadata,
  StepUpMetadata,
  type AuthenticatedRequest,
} from './auth.decorators.js';
import {
  ACR_MFA,
  authenticationLevelOf,
  insufficientAuthentication,
} from './authentication-level.js';
import { IDENTITY_STORE, type IdentityStore } from './identity-store.js';
import type {
  AuthenticationLevel,
  PersonPrincipal,
  Registrant,
  ServicePrincipal,
} from './principal.js';

export const ACCESS_TOKEN_VERIFIER = Symbol('ACCESS_TOKEN_VERIFIER');
export const AUTH_POLICY = Symbol('AUTH_POLICY');

export interface AuthPolicy {
  readonly stepUpMaxAgeSeconds: number;
  readonly clockToleranceSeconds: number;
  readonly now: () => Date;
  /**
   * Clients whose person tokens may call the registration route (the
   * applicant client; Milestone 1 task 2, IDN-3). Staff tokens never may.
   */
  readonly registrationClientIds: readonly string[];
}

interface HttpRequest extends AuthenticatedRequest {
  readonly headers: Record<string, string | string[] | undefined>;
}

interface HttpReply {
  header(name: string, value: string): unknown;
}

const REALM = 'ivu';
// RFC 6750: "Bearer" (any case), one space, a token68 value.
const BEARER = /^Bearer ([A-Za-z0-9\-._~+/]+=*)$/i;

type DenialReason =
  | 'no_token'
  | 'misconfigured_step_up_route'
  | 'wrong_principal_kind'
  | 'unknown_account'
  | 'account_not_active'
  | 'session_revoked'
  | 'unknown_service'
  | 'service_not_active'
  | 'insufficient_level'
  | 'stale_authentication'
  | 'registration_client'
  | 'misconfigured_first_sign_in_route'
  | `token_${InvalidTokenError['reason']}`;

/**
 * Global sign-in guard (SEC-01, threat model IDN-2, IDN-4, IDN-9, IDN-10):
 * verifies the bearer token, keeps person and service tokens on their own
 * routes, reads the account or service status and the session revocation on
 * every request, and checks MFA and step-up. Any failure is a 401 with a
 * WWW-Authenticate header; the reason is logged, the token never is.
 */
@Injectable()
export class AuthGuard implements CanActivate {
  private readonly logger = new Logger('Auth');

  constructor(
    private readonly reflector: Reflector,
    @Inject(ACCESS_TOKEN_VERIFIER) private readonly verifier: AccessTokenVerifier,
    @Inject(IDENTITY_STORE) private readonly identities: IdentityStore,
    @Inject(AUTH_POLICY) private readonly policy: AuthPolicy,
  ) {}

  /**
   * The refusal reason of a route whose decorators cannot be honoured, logged
   * once; undefined for a well-formed route.
   */
  private misconfiguredRoute(
    audience: string,
    stepUp: boolean,
    firstSignIn: boolean,
  ): DenialReason | undefined {
    // Step-up is a person's fresh sign-in. On a public or service route it
    // could never be checked, so the route is refused (fail closed) instead
    // of silently ignoring the decorator.
    if (stepUp && audience !== 'person') {
      this.logger.error('Route combines @RequireStepUp() with a public or service route');
      return 'misconfigured_step_up_route';
    }
    // A first sign-in has no person to step up, and only a person route can
    // admit one (task 37b (f)): any other combination is refused.
    if (firstSignIn && (stepUp || audience !== 'person')) {
      this.logger.error('Route combines @FirstSignInRoute() with step-up or a non-person route');
      return 'misconfigured_first_sign_in_route';
    }
    return undefined;
  }

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const targets = [context.getHandler(), context.getClass()];
    const audience = this.reflector.getAllAndOverride(RouteAudienceMetadata, targets) ?? 'person';
    const stepUpRule = this.reflector.getAllAndOverride(StepUpMetadata, targets);
    const stepUp = stepUpRule === true || stepUpRule === 'phishing_resistant';
    const firstSignIn = this.reflector.getAllAndOverride(FirstSignInMetadata, targets) === true;
    const http = context.switchToHttp();

    const misconfigured = this.misconfiguredRoute(audience, stepUp, firstSignIn);
    if (misconfigured !== undefined) return this.deny(http.getResponse<HttpReply>(), misconfigured);
    if (audience === 'public') return true;

    const request = http.getRequest<HttpRequest>();
    const reply = http.getResponse<HttpReply>();

    const header = request.headers.authorization;
    const match = typeof header === 'string' ? BEARER.exec(header) : null;
    if (match?.[1] === undefined) {
      return this.deny(reply, 'no_token', `Bearer realm="${REALM}"`);
    }

    let token: VerifiedAccessToken;
    try {
      token = await this.verifier.verify(match[1]);
    } catch (error) {
      if (error instanceof InvalidTokenError) {
        return this.deny(reply, `token_${error.reason}`);
      }
      if (error instanceof AuthUnavailableError) {
        this.logger.error('Sign-in keys unavailable; request refused with 503');
        throw new ServiceUnavailableException();
      }
      throw error;
    }

    if (audience === 'registration') {
      if (token.kind !== 'person') return this.deny(reply, 'wrong_principal_kind');
      request.registrant = await this.loadRegistrant(reply, token);
      return true;
    }
    if (token.kind !== audience) return this.deny(reply, 'wrong_principal_kind');

    // The first sign-in of an applicant (Milestone 1 task 37b (f), Decisions
    // 49): a registration client's identity without an account becomes a
    // Registrant, with the registration route's checks; the route decides
    // what happens next. Any other client, or an identity that has an
    // account, goes through the full person checks below.
    if (
      firstSignIn &&
      token.kind === 'person' &&
      this.policy.registrationClientIds.includes(token.clientId)
    ) {
      const account = await this.identities.findPersonAccount({
        issuer: token.issuer,
        subject: token.subject,
      });
      if (account === undefined) {
        request.registrant = await this.loadRegistrant(reply, token);
        return true;
      }
    }

    const principal =
      token.kind === 'service'
        ? await this.loadService(reply, token)
        : await this.loadPerson(reply, token, stepUp, stepUpRule === 'phishing_resistant');
    request.principal = principal;
    return true;
  }

  private async loadService(
    reply: HttpReply,
    token: VerifiedAccessToken,
  ): Promise<ServicePrincipal> {
    const service = await this.identities.findServicePrincipal({
      issuer: token.issuer,
      clientId: token.clientId,
    });
    if (service === undefined) return this.deny(reply, 'unknown_service');
    if (service.status !== 'active') return this.deny(reply, 'service_not_active');
    return {
      kind: 'service',
      servicePrincipalId: service.servicePrincipalId,
      issuer: token.issuer,
      subject: token.subject,
      clientId: token.clientId,
    };
  }

  /**
   * The registration route (Milestone 1 task 2; IDN-3): only a registration
   * client's token, whose account may not exist yet. A known account must
   * still be active, on a live session and signed in strongly enough, so
   * this route never answers for a locked or signed-out person.
   */
  private async loadRegistrant(reply: HttpReply, token: VerifiedAccessToken): Promise<Registrant> {
    if (!this.policy.registrationClientIds.includes(token.clientId)) {
      // A valid sign-in through another client (the staff portal): not a
      // token problem, so 403 and no sign-in challenge.
      this.logger.warn({ reason: 'registration_client' }, 'Request refused by the sign-in guard');
      throw new ForbiddenException({ code: 'auth.registration_client_refused' });
    }
    const ref = { issuer: token.issuer, subject: token.subject };
    const account = await this.identities.findPersonAccount(ref);
    if (account !== undefined && account.status !== 'active') {
      return this.deny(reply, 'account_not_active');
    }
    const sessionId = token.sessionId ?? '';
    // A known account: the full check (denylist and token cut-off). No
    // account yet: only the denylist applies (a logout before registering).
    const revoked =
      account === undefined
        ? await this.identities.isSessionDenylisted({ issuer: token.issuer, sessionId })
        : await this.identities.isSessionRevoked({
            ...ref,
            sessionId,
            issuedAt: token.issuedAt,
            // The cut-off is compared with the last sign-in, as on person routes (task 3 B1).
            authenticatedAt: token.authenticatedAt,
          });
    if (revoked) return this.deny(reply, 'session_revoked');
    if (account !== undefined) {
      const problem = insufficientAuthentication({
        level: authenticationLevelOf(token.acr, token.amr),
        required: account.requiredAuthenticationLevel,
        authenticatedAt: token.authenticatedAt,
        stepUp: false,
        stepUpMaxAgeSeconds: this.policy.stepUpMaxAgeSeconds,
        clockToleranceSeconds: this.policy.clockToleranceSeconds,
        now: this.policy.now(),
      });
      if (problem !== undefined) return this.deny(reply, 'insufficient_level');
    }
    return {
      issuer: token.issuer,
      subject: token.subject,
      sessionId,
      clientId: token.clientId,
      email: token.email,
      emailVerified: token.emailVerified,
      existingPersonId: account?.personId,
      givenName: token.givenName,
      familyName: token.familyName,
    };
  }

  private async loadPerson(
    reply: HttpReply,
    token: VerifiedAccessToken,
    stepUp: boolean,
    phishingResistantStepUp = false,
  ): Promise<PersonPrincipal> {
    const ref = { issuer: token.issuer, subject: token.subject };
    // Read on every request, never from a cache (03-data-model 4.2, IDN-4).
    const account = await this.identities.findPersonAccount(ref);
    if (account === undefined) return this.deny(reply, 'unknown_account');
    if (account.status !== 'active') return this.deny(reply, 'account_not_active');
    const sessionId = token.sessionId ?? '';
    if (
      await this.identities.isSessionRevoked({
        ...ref,
        sessionId,
        issuedAt: token.issuedAt,
        authenticatedAt: token.authenticatedAt,
      })
    ) {
      return this.deny(reply, 'session_revoked');
    }

    const level = authenticationLevelOf(token.acr, token.amr);
    // A phishing-resistant step-up asks for a security key or passkey even
    // when the person's grants need less (Milestone 1 task 4).
    const required: AuthenticationLevel = phishingResistantStepUp
      ? 'phishing_resistant'
      : account.requiredAuthenticationLevel;
    const problem = insufficientAuthentication({
      level,
      required,
      authenticatedAt: token.authenticatedAt,
      stepUp,
      stepUpMaxAgeSeconds: this.policy.stepUpMaxAgeSeconds,
      clockToleranceSeconds: this.policy.clockToleranceSeconds,
      now: this.policy.now(),
    });
    if (problem !== undefined) {
      // RFC 9470 step-up challenge: the client signs in again with acr mfa
      // (and, for a step-up, a fresh sign-in within max_age seconds).
      const maxAge = stepUp ? `, max_age=${this.policy.stepUpMaxAgeSeconds}` : '';
      return this.deny(
        reply,
        problem === 'level' ? 'insufficient_level' : 'stale_authentication',
        `Bearer realm="${REALM}", error="insufficient_user_authentication", ` +
          `error_description="A stronger or more recent sign-in is required", ` +
          `acr_values="${ACR_MFA}"${maxAge}`,
      );
    }

    return {
      kind: 'person',
      accountId: account.accountId,
      personId: account.personId,
      issuer: token.issuer,
      subject: token.subject,
      sessionId,
      clientId: token.clientId,
      authenticationLevel: level,
      authenticatedAt: token.authenticatedAt,
    };
  }

  private deny(
    reply: HttpReply,
    reason: DenialReason,
    challenge = `Bearer realm="${REALM}", error="invalid_token"`,
  ): never {
    this.logger.warn({ reason }, 'Request refused by the sign-in guard');
    reply.header('WWW-Authenticate', challenge);
    throw new UnauthorizedException();
  }
}
