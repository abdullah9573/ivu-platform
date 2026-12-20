import type { PersonPrincipal } from '../../platform/index.js';

// Injection tokens of the identity module's own settings (Milestone 1 task 2).

/** Whether POST /v1/registrations is open (config SELF_REGISTRATION_ENABLED). */
export const SELF_REGISTRATION_ENABLED = Symbol('SELF_REGISTRATION_ENABLED');

/** Drops a person's cached auth context, so a new membership shows at once. */
export const IDENTITY_FORGET_CALLER_CONTEXT = Symbol('IDENTITY_FORGET_CALLER_CONTEXT');

/** Drops the cached auth context of a person's session (AuthContextCache.forget in the app). */
export type ForgetIdentityCallerContext = (principal: PersonPrincipal) => Promise<void>;
