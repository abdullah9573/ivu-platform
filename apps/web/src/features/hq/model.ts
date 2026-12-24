/**
 * Shapes of the headquarters operations screens (Milestone 1 task 43).
 *
 * Staff memberships, role grants (task 3) and privileged removals (task 4) come from
 * `packages/contracts`. Every
 * other shape below is the web app's proposal, shaped by `docs/architecture/03-data-model.md`,
 * until its backend task publishes the contract; each carries a marker naming the task that switches it over.
 * Shared rules: answers carry IDs, codes and times, never a name or an email of another person
 * (data model 2.2; threat model TOP-8); money is minor units in a string with its currency, never
 * a JSON number (CMS-FIN-03, contracts `MoneySchema`); a list is a keyset page.
 */
import type {
  Membership,
  MembershipPage,
  PrivilegedRemoval,
  PrivilegedRemovalPage,
  PrivilegedRemovalStatus,
  RequestPrivilegedRemovalRequest,
  RoleGrant,
  RoleGrantPage,
} from '@ivu/contracts';

export type { Membership, MembershipPage, RoleGrant, RoleGrantPage };

/** One keyset page of `T`, as every list of the API answers (contracts `pageSchema`). */
export interface Page<T> {
  items: T[];
  nextCursor: string | null;
}

/** An amount of money: minor units in a string and an ISO 4217 code (contracts `MoneySchema`). */
export interface Money {
  amountMinor: string;
  currency: string;
}

// ---------------------------------------------------------------------------
// HQ privileged removal (task 4)
// ---------------------------------------------------------------------------

// The task 4 contract (`packages/contracts`, PR #41): IDs, codes and times only.
/** Body of `POST /v1/privileged-removals`: the person and a reason code, nothing else. */
export type RequestPrivilegedRemoval = RequestPrivilegedRemovalRequest;
export type { PrivilegedRemoval, PrivilegedRemovalPage, PrivilegedRemovalStatus };

/** The reason codes the request form offers (codes only, no free text: threat model AUD-5). */
export const REMOVAL_REASONS: readonly { code: string; label: string }[] = [
  { code: 'left_hq', label: 'Left headquarters' },
  { code: 'role_change', label: 'Changed role' },
  { code: 'suspected_takeover', label: 'Suspected account takeover' },
];

// ---------------------------------------------------------------------------
// Eligibility exceptions (task 26)
// ---------------------------------------------------------------------------

// TODO(M1-43): switch to the contract when task 26 lands.
/** An exception request on an applicant the eligibility rule did not pass (CMS-ADM-03, Q-16). */
export interface EligibilityException {
  id: string;
  /** The tenant handling the application; a decision is sent under it (data model 4.3). */
  tenantId: string;
  applicationId: string;
  applicationNumber: string;
  programTitle: string;
  /** The eligibility rule version that decided first (append-only `eligibility_decisions`). */
  ruleVersion: string;
  /** What the rule said: an exception exists only for a borderline or failed rule. */
  ruleOutcome: 'not_eligible' | 'borderline';
  /** The counsellor's reason for asking, as they wrote it. */
  reason: string;
  requestedBy: string;
  requestedAt: string;
  /**
   * The latest append-only decision (data model 2.6): a refusal is a person-decided
   * `not_eligible`, never an edit of the request.
   */
  status: 'exception_requested' | 'exception_approved' | 'not_eligible';
  decidedBy: string | null;
  decidedAt: string | null;
}

/** Body of an exception decision: every decision carries its reason (task 26). */
export interface EligibilityDecisionBody {
  reason: string;
}

// ---------------------------------------------------------------------------
// Duplicate persons (task 25)
// ---------------------------------------------------------------------------

// TODO(M1-43): switch to the contract when task 25 lands.
/** A possible duplicate flagged at submission: IDs only, never names (task 25). */
export interface DuplicatePersonFlag {
  id: string;
  /** The person created by the new application. */
  personId: string;
  /** The existing person the keyed HMAC matched. */
  matchedPersonId: string;
  applicationNumber: string;
  /** What matched: name and date of birth, or also the national ID. */
  matchedOn: 'name_and_birth_date' | 'name_birth_date_and_national_id';
  flaggedAt: string;
  status: 'open' | 'kept_separate' | 'linked';
  decidedBy: string | null;
  decidedAt: string | null;
}

/** The two outcomes of a duplicate review (task 25). */
export type DuplicateDecision = 'keep-separate' | 'link';

// ---------------------------------------------------------------------------
// Intakes and catalog (task 22)
// ---------------------------------------------------------------------------

// TODO(M1-43): switch to the contract when task 22 lands.
/** An intake of a program version (data model `sis.intakes`). */
export interface Intake {
  id: string;
  programTitle: string;
  programVersion: string;
  sessionName: string;
  applicationDeadline: string;
  capacity: number;
}

/** The choices the add-intake form offers: program versions and sessions, by ID. */
export interface IntakeForm {
  programVersions: { id: string; label: string }[];
  sessions: { id: string; label: string }[];
}

/** Body of `POST .../intakes`: IDs, a deadline and a capacity; the server checks the gate. */
export interface NewIntake {
  programVersionId: string;
  sessionId: string;
  /** A calendar date; the server ends it in the session's time zone. */
  applicationDeadline: string;
  capacity: number;
}

/** What a franchise markets, with effective dates (data model `admissions.catalog_entries`). */
export interface CatalogEntry {
  id: string;
  /** The franchise that owns the entry (kind T); commands are sent under it. */
  tenantId: string;
  franchiseName: string;
  programTitle: string;
  intakeLabel: string;
  publishedFrom: string;
  publishedTo: string | null;
  status: 'submitted' | 'published' | 'refused' | 'withdrawn';
  requestedBy: string;
  requestedAt: string;
}

/** The commands on a catalog entry. */
export type CatalogCommand = 'publish' | 'refuse' | 'withdraw';

// ---------------------------------------------------------------------------
// Fee approval (task 18)
// ---------------------------------------------------------------------------

// TODO(M1-43): switch to the contract when task 18 lands.
/** One priced item of a fee schedule version (data model `finance.fee_items`). */
export interface FeeItem {
  kind:
    | 'tuition'
    | 'application'
    | 'royalty'
    | 'marketing'
    | 'service'
    | 'initial'
    | 'renewal'
    | 'per_student';
  amountMinor: string;
  currency: string;
}

/** A fee schedule version waiting for HQ approval (FINF-01, DM-2: local tuition needs HQ). */
export interface FeeScheduleVersion {
  id: string;
  /** HQ for the default, the franchise for local tuition (DM-2); a decision is sent under it. */
  tenantId: string;
  scheduleName: string;
  /** The franchise that set local tuition, or headquarters for the default. */
  ownerName: string;
  programTitle: string;
  versionNo: number;
  /** A calendar date (`YYYY-MM-DD`). */
  effectiveFrom: string;
  items: FeeItem[];
  status: 'submitted' | 'approved' | 'rejected';
  requestedBy: string;
  requestedAt: string;
  decidedBy: string | null;
  decidedAt: string | null;
}

// ---------------------------------------------------------------------------
// Reconciliation (task 32)
// ---------------------------------------------------------------------------

// TODO(M1-43): switch to the contract when task 32 lands.
/** A provider statement line no rule matched (data model `finance.statement_lines`). */
export interface UnmatchedLine {
  id: string;
  statementRef: string;
  lineNo: number;
  kind: 'charge' | 'refund' | 'fee' | 'payout' | 'dispute' | 'adjustment';
  providerRef: string;
  amountMinor: string;
  currency: string;
  /** A calendar date (`YYYY-MM-DD`). */
  bookedOn: string;
  status: 'unmatched' | 'matched' | 'investigating';
}

/** The latest reconciliation run of one provider account and currency. */
export interface ReconciliationRun {
  id: string;
  providerAccount: string;
  currency: string;
  runAt: string;
  unmatchedCount: number;
  /** Minor units of the provider clearing account after the run. */
  clearingBalanceMinor: string;
  /** The server's alert: the clearing account did not net to zero after a payout (task 32). */
  alert: boolean;
}

/** The reconciliation queue: the latest runs and the lines waiting for a person. */
export interface ReconciliationQueue {
  runs: ReconciliationRun[];
  lines: Page<UnmatchedLine>;
}

/** Body of a manual match: what the line is, by type and ID. The server checks the amounts. */
export interface MatchBody {
  matchedType: 'payment' | 'refund' | 'dispute' | 'payout' | 'journal_entry';
  matchedId: string;
}

// ---------------------------------------------------------------------------
// Later-phase HQ pages (Phase 2 and 3; Decisions 22, 23, 48)
// ---------------------------------------------------------------------------

// Later-phase: these shapes are the web app's proposals for the milestone that builds each
// feature. Outside mock mode the pages read static sample content and call no API.

/** One centre's royalty line for a month (07-franchise-and-hq page 08; FINF-02, FINF-07). */
export interface RoyaltyLine {
  id: string;
  centre: string;
  currency: string;
  /** The contract's royalty rate in basis points. */
  rateBp: number;
  /** The contract clause the rate comes from. */
  clause: string;
  tuitionMinor: string;
  refundsMinor: string;
  /** The eligible base: tuition minus refunds (net receipts, data model 2.11). */
  eligibleMinor: string;
  royaltyMinor: string;
  status: 'due' | 'paid' | 'overdue' | 'not_trading';
  /** A calendar date (`YYYY-MM-DD`): due on, or paid on. */
  date: string | null;
  overdueDays: number;
  /** Calendar dates of the reminders sent. */
  reminders: string[];
}

/** The royalty settlements of one month across the network. */
export interface RoyaltyOverview {
  /** The month, such as "November 2026". */
  period: string;
  reportingCurrency: string;
  dueMinor: string;
  receivedMinor: string;
  receivedShareBp: number;
  receivedCentres: number;
  overdueMinor: string;
  overdueCentres: number;
  disputed: number;
  disputedNote: string;
  centres: number;
  lines: RoyaltyLine[];
}

/** One check of a country launch (07-franchise-and-hq page 05; REG-01, REG-02). */
export interface LaunchCheck {
  id: string;
  title: string;
  detail: string;
  state: 'done' | 'review' | 'todo';
}

/** A country launch: the checks, the programmes allowed and the five sign-offs (Decisions 20). */
export interface CountryLaunch {
  country: string;
  partner: string;
  /** Such as "Sept 2027". */
  targetOpening: string;
  groups: { title: string; checks: LaunchCheck[] }[];
  programmes: { title: string; status: 'Approved' | 'In review' | 'Not applied' }[];
  signOffs: { role: string; status: 'Approved' | 'Waiting' }[];
}

// ---------------------------------------------------------------------------
// Franchise onboarding, teach-out plan and lifecycle (task 21 / 42)
// ---------------------------------------------------------------------------

/** A lifecycle transition on a franchise tenant. */
export type LifecycleAction = 'activate' | 'suspend' | 'reinstate' | 'terminate';

/**
 * Onboarding checklist, teach-out plan (go-live gate (a)) and lifecycle state of a franchise.
 * TODO(M1-42): switch to contract when task 21 lands.
 */
export interface FranchiseLifecycle {
  tenantId: string;
  status: 'approved' | 'onboarding' | 'active' | 'suspended' | 'terminated';
  onboardingChecks: { id: string; title: string; done: boolean }[];
  teachOutPlan: {
    fileId: string;
    funded: boolean;
    submittedBy: string;
    approvedBy: string | null;
    approvedAt: string | null;
  } | null;
  allowedActions: LifecycleAction[];
}

// ---------------------------------------------------------------------------
// Privacy, safeguarding and security access review (tasks 47, 57 / 63)
// ---------------------------------------------------------------------------

/** A data subject request in the privacy-officer queue (task 45 / 47). */
export interface DsrRequest {
  id: string;
  kind: 'export' | 'erasure' | 'rectification';
  subjectRef: string;
  status: 'open' | 'approved' | 'rejected';
  requestedAt: string;
  decidedBy: string | null;
  decidedAt: string | null;
}

/** A legal hold blocking erasure (task 45 / 47). */
export interface LegalHold {
  id: string;
  subjectRef: string;
  reason: string;
  status: 'active' | 'released';
  placedBy: string;
  placedAt: string;
  releasedBy: string | null;
  releasedAt: string | null;
}

/** A break-glass or bulk-export review item (task 57 / 63). */
export interface AccessReviewItem {
  id: string;
  kind: 'break_glass' | 'bulk_export';
  actorId: string;
  scope: string;
  reason: string;
  status: 'pending' | 'approved' | 'rejected';
  requestedAt: string;
  reviewedBy: string | null;
  reviewedAt: string | null;
}

/** A safeguarding concern in the designated-officer queue (task 46 / 47). */
export interface SafeguardingCase {
  id: string;
  centreName: string;
  summary: string;
  severity: 'high' | 'medium';
  status: 'open' | 'assigned' | 'resolved';
  reportedAt: string;
  assignedTo: string | null;
}

// ---------------------------------------------------------------------------
// Franchise renewal, exit and offboarding (tasks 50-53 / 62)
// ---------------------------------------------------------------------------

/** A franchise renewal reminder or remediation item (task 50 / 62). */
export interface RenewalCase {
  id: string;
  tenantId: string;
  franchiseName: string;
  expiresOn: string;
  status: 'reminder_sent' | 'remediation_open' | 'renewed';
  remediationNote: string | null;
  updatedAt: string;
}

/** An exit, offboarding and drill case (tasks 51-53 / 62). */
export interface ExitCase {
  id: string;
  tenantId: string;
  franchiseName: string;
  reason: string;
  status: 'pending_approval' | 'approved' | 'offboarding' | 'closed';
  requestedBy: string;
  approvedBy: string | null;
  checklist: { id: string; title: string; done: boolean }[];
  independentReviewBy: string | null;
  drillRecordedAt: string | null;
}

// ---------------------------------------------------------------------------
// Equivalence and enrolment letters (tasks 56, 58 / 63)
// ---------------------------------------------------------------------------

/** A foreign credential equivalence case (task 56 / 63). */
export interface EquivalenceCase {
  id: string;
  applicationNumber: string;
  applicantName: string;
  countryCode: string;
  credentialTitle: string;
  status: 'pending' | 'approved' | 'refused';
  decidedBy: string | null;
  decidedAt: string | null;
}

/** An enrolment letter request (task 58 / 63). */
export interface LetterRequest {
  id: string;
  studentNumber: string;
  studentName: string;
  kind: 'Enrolment letter' | 'Confirmation of study';
  status: 'requested' | 'approved' | 'rejected';
  requestedAt: string;
  decidedBy: string | null;
}
