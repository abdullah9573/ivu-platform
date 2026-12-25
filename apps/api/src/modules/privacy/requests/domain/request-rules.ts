import type {
  ErasureTarget,
  PrivacyRequestAction,
  PrivacyRequestKind,
  PrivacyRequestStatus,
} from '@ivu/contracts';

// Data-subject request rules on the API side (Milestone 1 task 46; SRS
// SEC-08; data model 2.3). The database guard
// privacy.guard_dsr_request_change_v2() is the wall for every step and four-eyes rule; this mirror decides what an
// answer offers, builds the erasure plan from the retention rules and checks
// a deadline extension before any database work.

/** Days to answer a request (one month; per-country periods pending legal review). */
export const ANSWER_DAYS = 30;
/** The latest a deadline may move: three months after receipt in all. */
export const MAX_ANSWER_DAYS = 90;

/** The facts of a request that decide what may happen next. */
export interface RequestFacts {
  readonly kind: PrivacyRequestKind;
  readonly status: PrivacyRequestStatus;
  readonly receivedVia: string;
  readonly intakeApproved: boolean;
  readonly extended: boolean;
  /** Whether an active legal hold covers the subject. */
  readonly held: boolean;
}

/**
 * What an officer may do next on a request (the officer's screen). The
 * database still checks who acts: approvals by a second person only.
 */
export function allowedRequestActions(request: RequestFacts): PrivacyRequestAction[] {
  const actions: PrivacyRequestAction[] = [];
  const open = request.status !== 'completed' && request.status !== 'rejected';
  if (request.status === 'received') {
    if (request.receivedVia !== 'self_service' && !request.intakeApproved) {
      actions.push('accept_intake');
    } else {
      actions.push('verify_identity');
    }
  }
  if (request.status === 'in_progress') {
    if (request.kind === 'access') actions.push('prepare_export');
    if (request.kind === 'erase') actions.push('plan_erasure');
    if (request.kind === 'rectify') actions.push('complete_rectification');
  }
  if (request.status === 'awaiting_approval') {
    actions.push(request.kind === 'access' ? 'approve_export' : 'approve_erasure');
    if (request.kind === 'access') actions.push('prepare_export');
  }
  if (request.status === 'approved') actions.push('resume_erasure');
  // A later hold stopped the erasure: it may be closed as refused (task 67c
  // follow-ups; the database requires a hold another officer placed).
  if (request.status === 'approved' && request.kind === 'erase' && request.held) {
    actions.push('close_held_erasure');
  }
  if (open && !request.extended && request.status !== 'approved') actions.push('extend');
  if (request.status === 'received' || request.status === 'in_progress') actions.push('reject');
  if (request.status === 'awaiting_approval') actions.push('reject');
  return actions;
}

/** Thrown for an extension the database would refuse; the code is the API code. */
export class RequestRuleError extends Error {
  override readonly name = 'RequestRuleError';

  constructor(readonly code: string) {
    super(code);
  }
}

/**
 * The new deadline after an extension by `days`: once, later than the
 * current one, at most three months after receipt in all.
 */
export function extendedDueAt(receivedAt: Date, dueAt: Date, days: number): Date {
  if (!Number.isInteger(days) || days < 1) throw new RequestRuleError('privacy.extension_invalid');
  const next = new Date(dueAt.getTime() + days * 86_400_000);
  const limit = receivedAt.getTime() + MAX_ANSWER_DAYS * 86_400_000;
  if (next.getTime() > limit) throw new RequestRuleError('privacy.extension_invalid');
  return next;
}

/** A retention rule as the erasure plan needs it. */
export interface RetentionRuleFacts {
  readonly id: string;
  readonly dataCategory: string;
  readonly legalBasis: string;
  readonly keepForMonths: number | null;
}

/** One planned erasure step. */
export interface PlannedTask {
  readonly target: ErasureTarget;
  readonly action: 'erase' | 'shred' | 'keep';
  readonly manual: boolean;
  readonly retentionRuleId: string | null;
  readonly exemptionCode: string | null;
}

/**
 * The places that hold a person's data in the pilot and what erasure does
 * with each (D14). Erased: the identity record and its keyed hashes, then
 * the person's data key (crypto-shredding the encrypted record and the
 * audit details), and the identity provider account (a manual step until an
 * identity job does it). Kept under a lawful retention exception, by the
 * retention rule of their category: financial records, the audit log (the
 * legal record) and the academic record HQ owns.
 */
export const ERASURE_TARGETS: readonly {
  readonly target: ErasureTarget;
  readonly action: 'erase' | 'shred' | 'keep';
  readonly manual?: boolean;
  /** The retention category whose rule keeps this target's data. */
  readonly retentionCategory?: string;
}[] = [
  { target: 'core_identity', action: 'erase' },
  // A manual step in the pilot: an officer removes the identity-provider
  // account and confirms it (decision log 2026-12-22; an identity job may
  // take it over later).
  { target: 'keycloak', action: 'erase', manual: true },
  { target: 'key_store', action: 'shred' },
  // Data no automatic step reaches yet (decision log 2026-12-22, review of
  // task 46): a franchise applicant's application and owner names (under
  // the application's own key) and the person's uploaded files. An officer
  // has them erased by the owning team, then confirms, so the request never
  // completes with them forgotten. Confirming always means erased: keeping
  // them needs a retention rule of their own (pending legal review).
  // The database plan check counts all nine targets.
  { target: 'franchise_application', action: 'erase', manual: true },
  { target: 'files', action: 'erase', manual: true },
  // Invitations sent to the person's address (commit reviews of PR #91):
  // core matches them itself only for a verified address no other living
  // person holds, and then reports it, so this step is done with the
  // identity step; otherwise it stays for the officer, who checks them by
  // hand. Decided at erasure time, so a plan made days before is never
  // trusted.
  { target: 'invitations', action: 'erase', manual: true },
  { target: 'finance', action: 'keep', retentionCategory: 'financial_records' },
  { target: 'audit', action: 'keep', retentionCategory: 'audit_log' },
  { target: 'academic_record', action: 'keep', retentionCategory: 'academic_record' },
];

/**
 * The erasure plan (SEC-08 "deletion request with lawful retention
 * exception"): every target is erased except those a retention rule keeps;
 * a kept target names its rule and its legal basis as the exemption. A
 * category without a rule refuses the plan: nothing is kept or erased on a
 * guess.
 */
export function planErasure(rules: readonly RetentionRuleFacts[]): PlannedTask[] {
  // One rule per category: a published country rule cannot be resolved for
  // the subject yet, so the plan refuses rather than apply the default.
  const categories = rules.map((rule) => rule.dataCategory);
  if (new Set(categories).size !== categories.length) {
    throw new RequestRuleError('privacy.retention_rule_ambiguous');
  }
  const tasks = ERASURE_TARGETS.map((entry): PlannedTask => {
    if (entry.action !== 'keep') {
      return {
        target: entry.target,
        action: entry.action,
        manual: entry.manual === true,
        retentionRuleId: null,
        exemptionCode: null,
      };
    }
    const rule = rules.find((candidate) => candidate.dataCategory === entry.retentionCategory);
    if (rule === undefined) throw new RequestRuleError('privacy.retention_rule_missing');
    return {
      target: entry.target,
      action: 'keep',
      manual: false,
      retentionRuleId: rule.id,
      exemptionCode: rule.legalBasis,
    };
  });
  return tasks;
}

/** The retention categories the erasure plan reads. */
export const ERASURE_RETENTION_CATEGORIES: readonly string[] = ERASURE_TARGETS.flatMap((entry) =>
  entry.retentionCategory === undefined ? [] : [entry.retentionCategory],
);
