/**
 * Permission codes in the `<module>.<object>.<action>` format (data model section 4.5).
 *
 * The web app checks only codes that exist in the backend role catalog
 * (`apps/api/refdata/role-catalog.json`), or that wait for the role-catalog task that adds them
 * (milestone 1 tasks 64 and 65; Decisions 17 and 22). A test keeps both lists in step with the
 * catalog: when a pending code is approved there, the test fails until it moves to `CATALOG_CODES`.
 *
 * Deny by default: a code that is in neither list is never granted by the screens. Screens never
 * look at role names. Hiding a page is a convenience: the API enforces every permission.
 */

/** Every code of the role catalog today, word for word (a test compares them). */
export const CATALOG_CODES = [
  'classroom.session.join',
  'assessment.attempt.submit',
  'sis.record.read_own',
  'admissions.application.write_own',
  'admissions.lead.manage',
  'admissions.application.review',
  'franchise.room.manage',
  'franchise.booking.manage',
  'assessment.session.open',
  'assessment.incident.record',
  'core.role_grant.manage',
  'franchise.dashboard.read',
  'finance.invoice.issue',
  'finance.refund.approve',
  'sis.record.manage',
  'assessment.grade.release',
  'credentials.credential.issue',
  'curriculum.version.review',
  'assessment.moderation.resolve',
  'assessment.grade.propose',
  'curriculum.version.approve',
  'credentials.award.approve',
  'privacy.dsr.manage',
  'privacy.legal_hold.manage',
  'audit.event.read',
  'core.access_review.read',
  'core.membership.manage',
  'core.person.offboard',
  'core.session.revoke',
  'core.tenant.create',
  'core.tenant.read',
  'franchise.application.read',
  'franchise.due_diligence.record',
  'franchise.application.decide',
  'franchise.agreement.approve',
  'franchise.lifecycle.activate',
  'franchise.lifecycle.suspend',
  'franchise.lifecycle.reinstate',
  'franchise.lifecycle.terminate',
  'admissions.eligibility_exception.decide',
  'admissions.appeal.decide',
  'admissions.duplicate_person.review',
  'cms.content.edit',
  'cms.content.publish',
  'finance.ledger.read',
  'core.file.upload',
  'core.file.read',
  'core.privileged_removal.approve',
  'core.privileged_removal.read',
  'finance.refund.request',
  'finance.refund_rules.manage',
  'finance.report.read',
  'finance.report.export',
  'sis.accommodation.read',
  'sis.letter.request',
  'sis.letter.approve',
  'safeguarding.report.create',
  'safeguarding.case.handle',
  'safeguarding.case.assign',
  'franchise.renewal.manage',
  'franchise.exit.approve',
  'core.tenant.offboard',
  'core.offboarding.review',
  'core.data_export.approve',
  'core.data_export.download',
  'core.break_glass.review',
  'services.ticket.create',
  'services.ticket.manage',
  'services.sensitive_case.handle',
  'admissions.equivalence.decide',
  'finance.fee.read',
  'finance.fee.manage',
  'finance.fee.approve',
  'finance.award.request',
  'finance.award.approve',
  'finance.invoice.read',
  'finance.credit_note.approve',
  'admissions.lead_dispute.decide',
  // Publishing and withdrawing catalog entries, franchise_admin only (task 22, PR #76).
  'admissions.catalog_entry.publish',
] as const;

/**
 * Codes the screens use that the catalog does not hold yet, with the task that must add, rename or
 * reject them: task 64 for the codes the web app proposed (later-phase codes and the rest of
 * docs/screen-data.md), and the backend task whose endpoints the headquarters operations screens
 * call (task 43: the codes the web app proposes to tasks 18, 22 and 32); task 65's go-live codes are
 * in the catalog now. No role holds them until then, so their menus and actions stay closed outside
 * mock mode.
 */
// TODO(M1-64): move each code task 64 accepts into CATALOG_CODES under its approved name, and
// rename or remove the ones it renames or rejects; PENDING_CODES must hold no M1-64 entry after.
// TODO(M1-43): the same for the codes of tasks 18, 22 and 32 when each lands.
export const PENDING_CODES = {
  'sis.enrolment.change_own': 'M1-64',
  'assessment.appeal.submit_own': 'M1-64',
  'assessment.appeal.decide': 'M1-64',
  'classroom.discussion.post_own': 'M1-64',
  'finance.settlement.read': 'M1-64',
  'finance.settlement.approve': 'M1-64',
  'sis.transfer.accept': 'M1-64',
  'franchise.audit.respond': 'M1-64',
  'franchise.audit.close': 'M1-64',
  'franchise.network.read': 'M1-64',
  'franchise.territory.read': 'M1-64',
  'franchise.contract.read': 'M1-64',
  'curriculum.authorization.manage': 'M1-64',
  'sis.intake.manage': 'M1-22',
  'admissions.catalog_entry.manage': 'M1-22',
  'finance.fee_schedule.approve': 'M1-18',
  'finance.reconciliation.manage': 'M1-32',
  'support.case.read': 'M1-64',
} as const;

/**
 * Codes held by franchise-level or centre-level roles of the catalog (`scopeLevel` franchise or
 * centre; a test compares them), plus the pending codes meant for franchise roles. While
 * `GET /v1/me` has no tenant type, they decide which portal a tenant of unknown type belongs to,
 * so a franchise role never lands in a headquarters portal.
 */
export const FRANCHISE_LEVEL_CODES = {
  catalog: [
    'admissions.application.review',
    'admissions.lead.manage',
    'assessment.incident.record',
    'assessment.session.open',
    'core.file.read',
    'core.file.upload',
    'core.membership.manage',
    'core.person.offboard',
    'core.role_grant.manage',
    'core.session.revoke',
    'core.tenant.read',
    'finance.invoice.issue',
    'finance.ledger.read',
    'finance.refund.approve',
    'finance.refund.request',
    'finance.report.read',
    'franchise.booking.manage',
    'franchise.dashboard.read',
    'franchise.room.manage',
    'safeguarding.report.create',
    'services.ticket.create',
    'services.ticket.manage',
    'finance.award.approve',
    'finance.award.request',
    'finance.credit_note.approve',
    'finance.fee.manage',
    'finance.fee.read',
    'finance.invoice.read',
    'admissions.catalog_entry.publish',
  ],
  pending: [
    'finance.settlement.read',
    'sis.transfer.accept',
    'franchise.audit.respond',
    'support.case.read',
  ],
} as const;

const FRANCHISE_LEVEL: ReadonlySet<string> = new Set<string>([
  ...FRANCHISE_LEVEL_CODES.catalog,
  ...FRANCHISE_LEVEL_CODES.pending,
]);

/** True when a franchise-level or centre-level role holds the code. */
export const isFranchiseLevel = (code: string): boolean => FRANCHISE_LEVEL.has(code);

/** A code of the role catalog. */
export type CatalogCode = (typeof CATALOG_CODES)[number];
/** A code that waits for task 64 or 65. */
export type PendingCode = keyof typeof PENDING_CODES;
/** A permission code the web app knows. Any other code is never granted by the screens. */
export type Permission = CatalogCode | PendingCode;

const KNOWN: ReadonlySet<string> = new Set<string>([
  ...CATALOG_CODES,
  ...Object.keys(PENDING_CODES),
]);

/** True for a code of the catalog or one waiting for task 64 or 65. */
export const isKnownPermission = (code: string): code is Permission => KNOWN.has(code);

/**
 * The codes each portal's screens check, for preview accounts and tests. Which portal a person sees
 * comes from these codes in `GET /v1/me`, never from a role name.
 */
export const PERMISSIONS = {
  student: [
    'sis.record.read_own',
    'sis.enrolment.change_own',
    'assessment.appeal.submit_own',
    'services.ticket.create',
    'sis.letter.request',
    'classroom.discussion.post_own',
  ],
  staff: [
    'assessment.moderation.resolve',
    'assessment.grade.release',
    'sis.record.manage',
    'assessment.appeal.decide',
    'finance.refund.request',
    'finance.refund.approve',
    'services.ticket.manage',
  ],
  franchise: [
    'franchise.dashboard.read',
    'admissions.lead.manage',
    'franchise.room.manage',
    'core.membership.manage',
    'finance.settlement.read',
    'sis.transfer.accept',
    'franchise.audit.respond',
    // Role catalog: the counsellor reviews applications, verifies documents and issues offers to
    // rule-eligible applicants (Milestone 1 Q-16).
    'admissions.application.review',
    // Menu of the centre portal screen designs (07): exam sessions use the catalog code of the
    // `invigilator` role; support cases use a read code proposed for task 64.
    'assessment.session.open',
    'support.case.read',
  ],
  hq: [
    'franchise.network.read',
    'franchise.application.read',
    'franchise.due_diligence.record',
    'franchise.application.decide',
    'franchise.agreement.approve',
    'franchise.territory.read',
    'franchise.contract.read',
    'franchise.renewal.manage',
    'franchise.exit.approve',
    'core.tenant.offboard',
    'core.offboarding.review',
    'safeguarding.case.handle',
    'safeguarding.case.assign',
    'finance.settlement.approve',
    'curriculum.authorization.manage',
    'franchise.audit.close',
  ],
} as const satisfies Record<string, readonly Permission[]>;

/**
 * The codes of the headquarters operations screens (task 43): staff and grant approvals, HQ
 * privileged removal, eligibility exceptions, duplicate persons, intakes and catalog, fee approval
 * and reconciliation. Kept apart from `PERMISSIONS.hq`, which opens the network overview, so a
 * person who only holds one of these lands on their own queue, never on network figures.
 */
export const HQ_OPERATIONS = [
  'core.membership.manage',
  'core.role_grant.manage',
  'core.person.offboard',
  'core.privileged_removal.read',
  'core.privileged_removal.approve',
  'admissions.eligibility_exception.decide',
  'admissions.duplicate_person.review',
  'sis.intake.manage',
  'admissions.catalog_entry.manage',
  'finance.fee_schedule.approve',
  'finance.invoice.issue',
  'finance.reconciliation.manage',
] as const satisfies readonly Permission[];

/** Needed to apply, follow an application and answer an offer. */
export const APPLY_PERMISSION = 'admissions.application.write_own' satisfies Permission;

/** The four signed-in areas of the app. */
export type PortalId = keyof typeof PERMISSIONS;

/** Every permission of one portal, for preview accounts and tests. */
export const permissionsFor = (portal: PortalId): Permission[] => [...PERMISSIONS[portal]];
