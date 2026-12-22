import { createParamDecorator, type ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Principal, Registrant } from './principal.js';

/**
 * Who may call a route (threat model IDN-9). A route without this decorator
 * is a person route: it needs a valid person token. Service routes refuse
 * person tokens, person routes refuse service tokens, and only routes marked
 * public need no token at all.
 */
export type RouteAudience = 'person' | 'service' | 'public' | 'registration';
export const RouteAudienceMetadata = Reflector.createDecorator<RouteAudience>();

/** No token needed (health checks, public pages). */
export const PublicRoute = (): MethodDecorator & ClassDecorator => RouteAudienceMetadata('public');
/** Person tokens only (the default, stated for clarity). */
export const PersonRoute = (): MethodDecorator & ClassDecorator => RouteAudienceMetadata('person');
/** Service tokens only (workers and other internal callers). */
export const ServiceRoute = (): MethodDecorator & ClassDecorator =>
  RouteAudienceMetadata('service');

/**
 * The self-registration route only (Milestone 1 task 2; IDN-3): a valid
 * person token from a registration client (`AUTH_REGISTRATION_CLIENT_IDS`,
 * the applicant client) whose account may not exist yet. The caller is a
 * Registrant, never a Principal, so no other route can be reached this way.
 */
export const RegistrationRoute = (): MethodDecorator & ClassDecorator =>
  RouteAudienceMetadata('registration');

/**
 * A person route that also admits the FIRST sign-in of a registration
 * client's identity that has no account yet (Milestone 1 task 37b (f),
 * Decisions 49): only GET /v1/me. For such an identity the sign-in guard
 * sets a Registrant instead of a Principal (the same checks as the
 * registration route: registration client only, live session), the
 * per-principal limit counts it by its verified identity, and the policy
 * guard admits it only to a self rule that is not the registration rule.
 * The route itself decides what happens next; every other identity is
 * treated exactly as on a plain person route.
 */
export const FirstSignInMetadata = Reflector.createDecorator<true>();

/** Marks the one route that admits a first sign-in (GET /v1/me); see FirstSignInMetadata. */
export const FirstSignInRoute = (): MethodDecorator & ClassDecorator => FirstSignInMetadata(true);

/**
 * The step-up rule of a route: `true` for a recent sign-in with a second
 * factor (or the person's stronger level), `phishing_resistant` for a
 * recent sign-in with a security key or passkey whatever the person's level.
 */
export const StepUpMetadata = Reflector.createDecorator<true | 'phishing_resistant'>();

/** Options of @RequireStepUp(). */
export interface StepUpOptions {
  /**
   * Require a phishing-resistant factor (`amr` `hwk`) for this step-up, even
   * when the person's grants would need less (Milestone 1 task 4: approving
   * the removal of an HQ privileged holder).
   */
  readonly phishingResistant?: boolean;
}

/**
 * Privileged approvals (grants, break-glass, role changes): the person must
 * have signed in again recently with a second factor (threat model IDN-10).
 */
export const RequireStepUp = (options: StepUpOptions = {}): MethodDecorator & ClassDecorator =>
  StepUpMetadata(options.phishingResistant === true ? 'phishing_resistant' : true);

/** Request field where the guard puts the verified caller. */
export interface AuthenticatedRequest {
  principal?: Principal;
  /**
   * Set only on a @RegistrationRoute(), or on a @FirstSignInRoute() for an
   * identity without an account, instead of `principal`.
   */
  registrant?: Registrant;
}

/** Injects the caller the guard verified into a handler parameter. */
export const CurrentPrincipal = createParamDecorator(
  (_data: unknown, context: ExecutionContext): Principal | undefined =>
    context.switchToHttp().getRequest<AuthenticatedRequest>().principal,
);

/** Injects the registrant the guard verified on a @RegistrationRoute() or a first sign-in. */
export const CurrentRegistrant = createParamDecorator(
  (_data: unknown, context: ExecutionContext): Registrant | undefined =>
    context.switchToHttp().getRequest<AuthenticatedRequest>().registrant,
);
