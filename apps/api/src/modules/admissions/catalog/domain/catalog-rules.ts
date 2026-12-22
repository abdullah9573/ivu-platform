import type { CatalogClosedReason, CatalogDeliveryMode } from '@ivu/contracts';
import type {
  EnrollmentGateDecision,
  EnrollmentGateRequest,
  EnrollmentRefusalCode,
} from '../../../compliance/index.js';

// The catalog's rules that need no database (Milestone 1 task 22;
// CMS-ADM-01, HEF-03, REG-01, REG-02; milestone Decisions 16). The database
// holds the entry's status steps (admissions.check_catalog_entry_change(),
// migration 20261222130300).

/** Every reason a catalog write is refused, with its HTTP status. */
export const CATALOG_ERROR_STATUS = {
  'admissions.permission_denied': 403,
  'admissions.catalog_entry_self_publish': 403,
  'admissions.intake_unknown': 422,
  'admissions.intake_closed': 422,
  'admissions.market_country_mismatch': 422,
  'admissions.catalog_entry_exists': 409,
  'admissions.catalog_entry_start': 422,
  'admissions.catalog_entry_fixed': 409,
  'admissions.catalog_entry_final': 409,
  'admissions.catalog_entry_not_editable': 409,
  'admissions.catalog_entry_transition_invalid': 409,
  'admissions.catalog_entry_not_allowed': 422,
  'admissions.catalog_entry_expired': 422,
  'admissions.catalog_entry_reason_required': 422,
  'admissions.version_conflict': 409,
} as const;

/** A catalog refusal code. */
export type CatalogErrorCode = keyof typeof CATALOG_ERROR_STATUS;

/** A refused catalog write; `code` is fixed and safe to return to the caller. */
export class CatalogError extends Error {
  override readonly name = 'CatalogError';

  constructor(readonly code: CatalogErrorCode) {
    super(code);
  }
}

/** True for a known catalog refusal code. */
export function isCatalogErrorCode(value: string): value is CatalogErrorCode {
  return Object.hasOwn(CATALOG_ERROR_STATUS, value);
}

/**
 * The catalog refusal behind a database error, if any: the fixed code that
 * starts the message of an admissions trigger. Never the database message
 * itself (threat model PG-8, API-5).
 */
export function catalogErrorOf(error: unknown): CatalogError | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current instanceof Error; depth += 1) {
    if (current instanceof CatalogError) return current;
    const code = /^(admissions\.[a-z_]+):/.exec(current.message)?.[1];
    if (code !== undefined && isCatalogErrorCode(code)) return new CatalogError(code);
    current = current.cause;
  }
  return undefined;
}

/**
 * Where an entry's market is delivered, for the enrollment gate: online
 * delivery is located `online` / `*`; delivery at a centre or hybrid
 * delivery is checked country-wide (the entry names no centre; the
 * applicant's centre is checked again at enrollment, task 28).
 */
export function gateLocationFor(mode: CatalogDeliveryMode): EnrollmentGateRequest['location'] {
  return mode === 'online' ? { type: 'online', ref: '*' } : { type: 'country', ref: '*' };
}

/** The gate request of a catalog entry: selling it is recruitment. */
export function catalogGateRequest(entry: {
  readonly tenantId: string;
  readonly programVersionId: string;
  readonly countryCode: string;
  readonly deliveryMode: CatalogDeliveryMode;
}): EnrollmentGateRequest {
  return {
    activity: 'recruit',
    tenantId: entry.tenantId,
    programVersionId: entry.programVersionId,
    deliveryCountryCode: entry.countryCode,
    deliveryMode: entry.deliveryMode,
    location: gateLocationFor(entry.deliveryMode),
  };
}

/**
 * Gate refusals that leave an entry visible but closed: the program is
 * authorized for the market, but not right now (an authorization that
 * expired, is not yet valid or is not fully signed) or the version takes no
 * new students. Decisions 16: a program without an approved authorization
 * is marked not open for applications.
 */
const CLOSED_REFUSALS: Readonly<Partial<Record<EnrollmentRefusalCode, CatalogClosedReason>>> = {
  'compliance.authorization_expired': 'authorization_not_current',
  'compliance.authorization_not_yet_valid': 'authorization_not_current',
  'compliance.authorization_signoffs_incomplete': 'authorization_not_current',
  'compliance.program_version_retired': 'program_version_retired',
};

/** How the public catalog shows an entry. */
export type CatalogVisibility =
  | { readonly shown: false }
  | {
      readonly shown: true;
      readonly open: boolean;
      readonly closedReason: CatalogClosedReason | null;
      /** The authorization whose recognition text is shown; null when closed. */
      readonly programAuthorizationId: string | null;
    };

/**
 * How the public catalog shows an entry, from the gate's decision now, the
 * authorization the entry was published under and the intake's deadline.
 * Fail closed: every refusal that is not listed as "closed for now" hides
 * the entry, so a program not authorized for the market's country, an
 * unapproved country, a franchise that may not recruit and any unknown
 * refusal never appear (REG-01, REG-02, FMS-08). When the gate now allows
 * the sale under another authorization than the published one, the entry
 * is shown closed without recognition text until staff publish it again:
 * the public sees only the text the entry was published with (HEF-03). An
 * open entry past its application deadline stays shown, closed.
 */
export function catalogVisibility(
  decision: EnrollmentGateDecision,
  publishedAuthorizationId: string | null,
  applicationDeadline: Date,
  now: Date,
): CatalogVisibility {
  if (!decision.allowed) {
    const closedReason = CLOSED_REFUSALS[decision.reasonCode];
    if (closedReason === undefined) return { shown: false };
    return { shown: true, open: false, closedReason, programAuthorizationId: null };
  }
  if (decision.programAuthorizationId !== publishedAuthorizationId) {
    return {
      shown: true,
      open: false,
      closedReason: 'authorization_not_current',
      programAuthorizationId: null,
    };
  }
  const deadlinePassed = applicationDeadline.getTime() <= now.getTime();
  return {
    shown: true,
    open: !deadlinePassed,
    closedReason: deadlinePassed ? 'deadline_passed' : null,
    programAuthorizationId: decision.programAuthorizationId,
  };
}

/**
 * Maker-checker (four eyes; OPS-10, owner direction on PR #76): the person
 * who drafted an entry never publishes it. The database holds the same rule
 * (admissions.check_catalog_entry_change()).
 */
export function mayPublish(drafterPersonId: string, publisherPersonId: string): boolean {
  return drafterPersonId !== publisherPersonId;
}

/**
 * Whether a tenant may market in a country (REG-01): only a tenant with a
 * country (a franchise) markets, and only there. HQ and regions have no
 * country and draft no entries in the pilot; territory rights come with
 * agreements (task 20).
 */
export function marketCountryAllowed(tenantCountry: string | null, market: string): boolean {
  return tenantCountry !== null && tenantCountry === market;
}
