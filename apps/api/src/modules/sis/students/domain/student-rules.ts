import type { DeliveryMode, EnrollmentGateRequest } from '../../../compliance/index.js';

// The student record's rules that need no database (Milestone 1 task 28;
// SRS CMS-ADM-05, CMS-SIS-01, HEF-01; data model 2.7). The record itself is
// made by sis.enroll_accepted_application() (migration 20261225000300).

/**
 * A student number as the server makes it: `S` and nine random digits
 * (sis.students_number_format). Opaque: no year and no sequence, so it
 * says nothing about when or where the person first enrolled (task 25).
 */
export const STUDENT_NUMBER_PATTERN = /^S[0-9]{9}$/;

/**
 * Why an accepted application is not a student yet (the definer's waiting
 * codes). `duplicate_person_review` is HQ-only knowledge (task 25: the
 * franchise and the applicant never learn a match exists): it is never
 * returned to a caller outside HQ or logged with the person.
 */
export const ENROLLMENT_WAITING_CODES = [
  'not_accepted',
  'conditions_not_met',
  'checks_not_passed',
  'duplicate_person_review',
] as const;

/** A waiting code. */
export type EnrollmentWaitingCode = (typeof ENROLLMENT_WAITING_CODES)[number];

/** What one enrollment step did. */
export type EnrollmentOutcome =
  | {
      readonly kind: 'enrolled';
      readonly studentId: string;
      readonly programEnrollmentId: string;
      /** False when the enrollment already existed (a retried acceptance). */
      readonly created: boolean;
      /** True when this step also created the person's student record. */
      readonly studentCreated: boolean;
    }
  | { readonly kind: 'waiting'; readonly code: EnrollmentWaitingCode }
  | { readonly kind: 'refused'; readonly code: string };

/** Whether a definer answer is a known waiting code. */
export function isWaitingCode(code: string): code is EnrollmentWaitingCode {
  return (ENROLLMENT_WAITING_CODES as readonly string[]).includes(code);
}

/** The facts of an application the gate needs at enrollment, all from the server side. */
export interface EnrollmentGateFacts {
  /** The handling tenant: the franchise that recruited the student. */
  readonly tenantId: string;
  readonly programVersionId: string;
  /** The market of the catalog entry the application was started from. */
  readonly countryCode: string;
  readonly deliveryMode: DeliveryMode;
}

/**
 * The gate request of an enrollment (task 16; milestone rule "Enrollment
 * only through the gate"): activity `enrol`, so a suspended or ended
 * franchise, an unfunded teach-out plan or a lapsed authorization stops it
 * (FMS-08: new enrollment only; existing students keep their access).
 * Online delivery is located `online` / `*`; delivery at a centre or hybrid
 * delivery is checked country-wide, as at the sale: an application names no
 * centre, and the centre is chosen with course placement (decision log
 * 2026-12-25).
 */
export function enrollmentGateRequest(facts: EnrollmentGateFacts): EnrollmentGateRequest {
  return {
    activity: 'enrol',
    tenantId: facts.tenantId,
    programVersionId: facts.programVersionId,
    deliveryCountryCode: facts.countryCode,
    deliveryMode: facts.deliveryMode,
    location:
      facts.deliveryMode === 'online'
        ? { type: 'online', ref: '*' }
        : { type: 'country', ref: '*' },
  };
}
