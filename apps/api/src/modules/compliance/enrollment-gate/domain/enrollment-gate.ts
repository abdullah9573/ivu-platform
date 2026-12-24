// The enrollment gate's rules that need no database (Milestone 1 task 16;
// REG-01, REG-02, HEF-01). The decision itself is made from the reviewed
// reference data in the database (compliance.enrollment_refusal(),
// migration 20261222100000) and the tenant lifecycle (task 15); this file
// holds the request shape, its validation and the fixed refusal codes.

/** What the caller wants to do: sell (leads, applications, offers) or enrol. */
export type EnrollmentActivity = 'recruit' | 'enrol';

/** How the program is delivered (compliance.program_authorizations.delivery_mode). */
export const DELIVERY_MODES = ['online', 'support_centre', 'hybrid'] as const;

/** A delivery mode. */
export type DeliveryMode = (typeof DELIVERY_MODES)[number];

/** Where the program is delivered (compliance.program_authorization_locations.location_type). */
export const LOCATION_TYPES = ['online', 'country', 'territory', 'centre'] as const;

/** A location type. */
export type LocationType = (typeof LOCATION_TYPES)[number];

/**
 * Every reason the gate refuses, as a fixed code. The `core.` codes come
 * from the tenant lifecycle (task 15); the `franchise.` codes from the
 * franchise's agreement (task 20) and its teach-out funding (task 21); the
 * `compliance.` codes from the
 * program facts and the reference data. Codes are for staff and logs; a
 * public caller is shown one generic message (task 15 review N3).
 */
export const ENROLLMENT_REFUSAL_CODES = [
  'compliance.request_invalid',
  'core.tenant_not_found',
  'core.tenant_not_live',
  'core.tenant_suspended',
  'core.tenant_ended',
  'compliance.program_version_not_found',
  'compliance.program_version_retired',
  'compliance.country_not_approved',
  'compliance.country_review_incomplete',
  'compliance.country_signoffs_incomplete',
  'compliance.program_not_authorized',
  'compliance.authorization_expired',
  'compliance.authorization_not_yet_valid',
  'compliance.authorization_signoffs_incomplete',
  'compliance.authorization_level_mismatch',
  'compliance.authorization_awarding_body_mismatch',
  'compliance.location_not_authorized',
  'compliance.location_country_mismatch',
  // The franchise's agreement (Milestone 1 task 20; FMS-02, FMS-03, FMS-06).
  'franchise.agreement_missing',
  'franchise.agreement_expired',
  'franchise.program_not_in_agreement',
  'franchise.delivery_mode_not_permitted',
  'franchise.territory_not_granted',
  'franchise.online_recruitment_not_permitted',
  // The franchise's teach-out funding, for new enrolments only (Milestone 1
  // task 21; HEF-12, Decisions 44).
  'franchise.teach_out_unfunded',
  'franchise.teach_out_recheck_overdue',
  // A further course of an existing student needs a current, active program
  // enrollment of their own (Milestone 1 task 29, continuing study).
  'compliance.not_continuing_student',
] as const;

/** Why the gate refused. */
export type EnrollmentRefusalCode = (typeof ENROLLMENT_REFUSAL_CODES)[number];

/** The place and program a sale or enrollment is for; all of it from the server side. */
export interface EnrollmentGateRequest {
  readonly activity: EnrollmentActivity;
  /** The franchise (or other tenant) that sells or enrols. */
  readonly tenantId: string;
  readonly programVersionId: string;
  /**
   * The country the program is delivered in: the student's country for
   * online delivery, the centre's for delivery at a centre (ISO 3166-1
   * alpha-2). The tenant's own country is read from the tenant and checked
   * too (REG-01).
   */
  readonly deliveryCountryCode: string;
  readonly deliveryMode: DeliveryMode;
  /** `online` / `*` for online delivery; a territory area code or a centre id otherwise. */
  readonly location: { readonly type: LocationType; readonly ref: string };
}

/** The gate's answer: allowed with the authorization that allows it, or refused with a code. */
export type EnrollmentGateDecision =
  | { readonly allowed: true; readonly programAuthorizationId: string }
  | { readonly allowed: false; readonly reasonCode: EnrollmentRefusalCode };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const COUNTRY = /^[A-Z]{2}$/;
/** The database's location reference shape (program_authorization_locations_ref_shape). */
const LOCATION_REF = /^[A-Za-z0-9*][A-Za-z0-9_.:-]{0,63}$/;

/**
 * Whether the request is well formed, fail closed: an unknown value or a
 * location that does not fit the delivery mode is refused before any read.
 * Online delivery is located `online` / `*`; delivery at a centre or hybrid
 * delivery names a country, territory or centre (data model 2.13).
 */
export function isWellFormedRequest(request: EnrollmentGateRequest): boolean {
  const { location } = request;
  if (request.activity !== 'recruit' && request.activity !== 'enrol') return false;
  if (!UUID.test(request.tenantId) || !UUID.test(request.programVersionId)) return false;
  if (!COUNTRY.test(request.deliveryCountryCode)) return false;
  if (!(DELIVERY_MODES as readonly string[]).includes(request.deliveryMode)) return false;
  if (!(LOCATION_TYPES as readonly string[]).includes(location.type)) return false;
  if (typeof location.ref !== 'string' || !LOCATION_REF.test(location.ref)) return false;
  if (request.deliveryMode === 'online') return location.type === 'online' && location.ref === '*';
  // A country-wide place is the delivery country itself.
  if (location.type === 'country') {
    return location.ref === '*' || location.ref === request.deliveryCountryCode;
  }
  return location.type !== 'online';
}

/** Whether a string is one of the gate's refusal codes (database answers are checked). */
export function isEnrollmentRefusalCode(value: unknown): value is EnrollmentRefusalCode {
  return (
    typeof value === 'string' && (ENROLLMENT_REFUSAL_CODES as readonly string[]).includes(value)
  );
}

/**
 * Thrown by assertEnrollmentAllowed() when the gate refuses; `code` is the
 * fixed code for staff and logs. Public callers map it to one generic
 * answer (task 15 review N3).
 */
export class EnrollmentRefusedError extends Error {
  override readonly name = 'EnrollmentRefusedError';

  constructor(
    readonly code: EnrollmentRefusalCode,
    readonly activity: EnrollmentActivity,
  ) {
    // The message stays generic: a public route must never show the code,
    // which reveals a franchise's state (task 15 review N3); it is on `code`.
    super(`the enrollment gate refused to ${activity}`);
  }
}
