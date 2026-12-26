/**
 * Permission codes in the `<module>.<object>.<action>` format (data model section 4.5).
 *
 * The web app checks only codes that exist in the backend role catalog
 * (`apps/api/refdata/role-catalog.json`), or that wait for the backend task that adds them
 * (Decisions 17 and 22). A test keeps both lists in step with the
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
  // Identity confirmation by the HQ admissions officer (task 26, Decisions 51).
  'admissions.identity.confirm',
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
  // Provider statement reconciliation (task 32, PR #95).
  'finance.reconciliation.manage',
  'finance.reconciliation.approve',
  'admissions.lead_dispute.decide',
  // Publishing and withdrawing catalog entries, franchise_admin only (task 22, PR #76).
  'admissions.catalog_entry.publish',
  // Later-phase codes (task 64, Decisions 22 and 25): read codes open a page with sample data
  // only; action codes are held by no role, so every action stays locked until it is built.
  'assessment.appeal.read',
  'assessment.appeal.decide',
  'assessment.appeal.submit_own',
  'assessment.item_bank.read',
  'assessment.item_bank.manage',
  'assessment.exam_schedule.read',
  'assessment.exam_schedule.manage',
  'ai.agent.read',
  'ai.agent.approve',
  'classroom.discussion.post_own',
  'quality.report.read',
  'finance.settlement.read',
  'finance.settlement.approve',
  'franchise.network.read',
  'franchise.audit.read',
  'franchise.audit.respond',
  'franchise.audit.close',
  'franchise.centre_request.read',
  'franchise.centre_request.submit',
  'franchise.centre_request.decide',
  'franchise.agreement.read',
  'compliance.authorization.read',
  'services.ticket.read',
  'people.staff_record.read',
  'finance.procurement.read',
  'finance.procurement.submit',
  'finance.procurement.approve',
  'sis.enrolment.change_own',
  'sis.transfer.accept',
  // Checking teach-out funding evidence, HQ finance only (owner decision 2026-12-23).
  'franchise.funding.check',
  // Evidence for the franchise's own remediation items (owner decision 2026-12-24, PR #140).
  'franchise.remediation_evidence.submit',
  // Milestone 2 role catalog (task 12, pending the owner's approval).
  'curriculum.draft.manage',
  'curriculum.release.manage',
  'classroom.content.read_own',
  'classroom.section.teach',
  'classroom.recording.manage',
  'classroom.attendance.read',
  'classroom.discussion.read',
  'library.resource.read',
  'ai.agent.manage',
  'ai.kill_switch.manage',
  'ai.tool_call.approve',
  'ai.tutor.use_own',
  'ai.adviser.use_own',
  'ai.lesson.request',
  'ai.lesson.review',
  'admissions.ai_summary.request',
  'ai.governance.manage',
  'ai.monitoring.read',
  'finance.royalty_rule.manage',
  'finance.royalty_rule.approve',
  'finance.settlement.prepare',
  'finance.dispute.manage',
  'finance.payout_account.request',
  'finance.payout_account.approve',
  'finance.payout.manage',
  'finance.statement.read',
  'finance.statement_dispute.submit',
  'finance.statement_dispute.decide',
  'finance.arrears.manage',
  'franchise.sales_block.set',
  'finance.aid.apply_own',
  'finance.aid.review',
  'finance.aid.decide',
  'people.staff_record.manage',
  'quality.survey.manage',
  'quality.survey.respond_own',
  'quality.corrective_action.manage',
  'quality.review_case.manage',
] as const;

/**
 * Codes the screens use that the catalog does not hold yet, with the backend task whose endpoints
 * the headquarters operations screens call (task 43: the codes the web app proposes to tasks 18, 22
 * and 32). Task 64 accepted, renamed or rejected the web app's other proposals (decision log
 * 2026-12-23), and task 65's go-live codes are in the catalog. No role holds a pending code, so its
 * menus and actions stay closed outside mock mode.
 */
// TODO(M1-43): move each code of tasks 18 and 22 into CATALOG_CODES under its approved name, or
// rename or remove it, when each lands.
export const PENDING_CODES = {
  'sis.intake.manage': 'M1-22',
  'admissions.catalog_entry.manage': 'M1-22',
  'finance.fee_schedule.approve': 'M1-18',
} as const;

/**
 * Codes held by franchise-level or centre-level roles of the catalog (`scopeLevel` franchise or
 * centre; a test compares them), plus any pending code meant for franchise roles. While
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
    'finance.settlement.read',
    'franchise.agreement.read',
    'franchise.audit.read',
    'franchise.centre_request.read',
    'services.ticket.read',
    // Granted to franchise_admin by task 30 (owner approval on PR #132).
    'sis.transfer.accept',
    // Granted to franchise_admin by the owner decision of 2026-12-24 (PR #140).
    'franchise.remediation_evidence.submit',
    // Milestone 2 role catalog (task 12).
    'admissions.ai_summary.request',
    'classroom.attendance.read',
    'classroom.discussion.read',
    'finance.payout_account.request',
    'finance.statement.read',
    'finance.statement_dispute.submit',
    'people.staff_record.manage',
    'people.staff_record.read',
    'quality.corrective_action.manage',
    'quality.report.read',
  ],
  pending: [],
} as const;

const FRANCHISE_LEVEL: ReadonlySet<string> = new Set<string>([
  ...FRANCHISE_LEVEL_CODES.catalog,
  ...FRANCHISE_LEVEL_CODES.pending,
]);

/** True when a franchise-level or centre-level role holds the code. */
export const isFranchiseLevel = (code: string): boolean => FRANCHISE_LEVEL.has(code);

/** A code of the role catalog. */
export type CatalogCode = (typeof CATALOG_CODES)[number];
/** A code that waits for the backend task that adds it. */
export type PendingCode = keyof typeof PENDING_CODES;
/** A permission code the web app knows. Any other code is never granted by the screens. */
export type Permission = CatalogCode | PendingCode;

const KNOWN: ReadonlySet<string> = new Set<string>([
  ...CATALOG_CODES,
  ...Object.keys(PENDING_CODES),
]);

/** True for a code of the catalog or one waiting for its backend task. */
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
    'assessment.appeal.read',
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
    // Role catalog: franchise_admin reports safeguarding concerns (task 45).
    'safeguarding.report.create',
    // Role catalog: franchise_admin uploads staff-check certificates (task 6 purposes).
    'core.file.upload',
    'franchise.audit.read',
    'franchise.audit.respond',
    // Role catalog: the counsellor reviews applications, verifies documents and issues offers to
    // rule-eligible applicants (Milestone 1 Q-16).
    'admissions.application.review',
    // Menu of the centre portal screen designs (07): exam sessions use the catalog code of the
    // `invigilator` role; support cases use the later-phase read code of task 64.
    'assessment.session.open',
    'services.ticket.read',
    // Fees and invoices: the finance officer's real invoice list (live-test fix 2026-12-26).
    'finance.invoice.read',
  ],
  hq: [
    'franchise.network.read',
    'franchise.application.read',
    'franchise.due_diligence.record',
    'franchise.application.decide',
    // Territories and contracts: the agreement routes of task 20 check this code (task 64).
    'franchise.agreement.approve',
    'finance.settlement.approve',
    'compliance.authorization.read',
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
