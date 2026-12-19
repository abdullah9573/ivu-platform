import type { PersonPrincipal } from '../../../../platform/index.js';

/**
 * Injection token of the clock the tenancy routes share with the policy
 * guard (TenancyModule.forRoot): the guard's all-tenant authorization is
 * valid for 30 s by that clock (D3), so the handler must judge it the same way.
 */
export const TENANCY_CLOCK = Symbol('TENANCY_CLOCK');

/**
 * Injection token of the hook that drops the caller's cached auth context
 * after they created a tenant (AuthContextCache.forget, given by the app
 * shell), so the new tenant is in their scope on their next request
 * instead of after up to 60 s (task 14 review, lead decision).
 */
export const FORGET_CALLER_CONTEXT = Symbol('FORGET_CALLER_CONTEXT');

/** Drops a person's cached auth context; never throws. */
export type ForgetCallerContext = (principal: PersonPrincipal) => Promise<void>;
