import type { Database, PersonPrincipal } from '../../platform/index.js';

// Injection tokens of the identity module's own settings (Milestone 1 task 2).

/** Whether POST /v1/registrations is open (config SELF_REGISTRATION_ENABLED). */
export const SELF_REGISTRATION_ENABLED = Symbol('SELF_REGISTRATION_ENABLED');

/**
 * The registration clients (config AUTH_REGISTRATION_CLIENT_IDS): a person
 * signed in through one holds the `applicant` self-scope role in GET /v1/me
 * (Milestone 1 task 37b (c)).
 */
export const APPLICANT_CLIENT_IDS = Symbol('APPLICANT_CLIENT_IDS');

/** Drops a person's cached auth context, so a new membership shows at once. */
export const IDENTITY_FORGET_CALLER_CONTEXT = Symbol('IDENTITY_FORGET_CALLER_CONTEXT');

/** Drops the cached auth context of a person's session (AuthContextCache.forget in the app). */
export type ForgetIdentityCallerContext = (principal: PersonPrincipal) => Promise<void>;

/**
 * Whether a person has a student record (the `student` self-scope role of
 * GET /v1/me, Milestone 1 task 28). The app shell passes the sis module's
 * check, so identity never imports sis (no import cycle).
 */
export const STUDENT_RECORD_CHECK = Symbol('STUDENT_RECORD_CHECK');

/** The student-record check: reads in the person's own self scope only. */
export type StudentRecordCheck = (db: Database, personId: string) => Promise<boolean>;
