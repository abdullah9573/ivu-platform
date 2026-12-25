// Permission codes the API's routes may declare (data model 2.2
// `permissions`: "defined in code next to the endpoints"; D3 rule 1; SEC-02;
// Milestone 0 task 13). Each code here, except the self rules, must exist
// in core.permissions (an integration test compares them), because the
// OpenFGA tuples carry the role's permission codes from the catalog.
//
// `requiresGlobalScope` is D3 rule 1: only a route whose permission is
// marked here may run with all-tenant scope on the app_api_hq pool, and
// platform/authz reads the flag itself (task 8 review SEC-1).

/** How a permission is decided. */
export interface PermissionDefinition {
  /**
   * A self rule: every signed-in, active person passes it without a role
   * grant, and it never reaches another person's data (decision log
   * 2026-12-18, `core.self.read`).
   */
  readonly self: boolean;
  /** D3 rule 1: the route may run with all-tenant scope. */
  readonly requiresGlobalScope: boolean;
  /**
   * The self-registration rule (Milestone 1 task 2): declared only on the
   * @RegistrationRoute(), where the caller has no person record yet. It never
   * passes on any other route, and no other rule passes there.
   */
  readonly registration?: boolean;
}

const role = { self: false, requiresGlobalScope: false } as const;

/** Every permission a route may declare. */
export const PERMISSION_REGISTRY = {
  // GET /v1/me (task 14): the caller's own access only.
  'core.self.read': { self: true, requiresGlobalScope: false },
  // POST /v1/registrations (Milestone 1 task 2, IDN-3): the signed-in
  // identity creates its own person record; registration clients only.
  'core.self.register': { self: true, requiresGlobalScope: false, registration: true },
  // POST /v1/invitations/accept (Milestone 1 task 2, IDN-12): the signed-in
  // person accepts an invitation sent to their own verified email; the
  // database checks the token, the email and the inviter.
  'core.self.accept_invitation': { self: true, requiresGlobalScope: false },
  // The recipient of an offboarding export (Milestone 1 task 52, TEN-09):
  // any signed-in person may ask, and the database answers only the
  // export's own recipient while it is ready and within 7 days of its
  // release, so the access ends with the export; no role grant is made.
  'core.self.download_export': { self: true, requiresGlobalScope: false },
  // A person's own uploads of a self purpose (Milestone 1 task 19,
  // /v1/me/files): the rows name the caller as uploader and owner, and the
  // database's self policies admit nothing else. Applicant client only.
  'core.self.upload_file': { self: true, requiresGlobalScope: false },
  // A franchise applicant's own applications (Milestone 1 task 19, FMS-05,
  // POST /v1/franchise-applications and /v1/me/franchise-applications): the
  // rows name the caller as applicant; anyone else's answers 404.
  // Applicant client only (milestone Decisions 13).
  'franchise.self.apply': { self: true, requiresGlobalScope: false },
  // An applicant's own applications (Milestone 1 task 24, CMS-ADM-02,
  // /v1/me/applications): the database's self policies name the caller as
  // the applicant; anyone else's answers 404. Applicant client only
  // (milestone Decisions 13). A self rule, so no role grant is needed.
  'admissions.self.apply': { self: true, requiresGlobalScope: false },
  // The person's own in-app notifications and preferences under /v1/me
  // (Milestone 1 task 59, CMS-AWARD-05): read, and mark read or switch a
  // topic. Row-level security limits both to the caller's own rows.
  'notifications.self.read': { self: true, requiresGlobalScope: false },
  'notifications.self.manage': { self: true, requiresGlobalScope: false },
  // The person's own data-subject requests under /v1/me/privacy-requests
  // (Milestone 1 task 46, SEC-08): ask for an export, a correction or an
  // erasure of your own data, and download your own released export. The
  // database's self policies name the caller as subject; anyone else's
  // request answers 404.
  'privacy.self.request': { self: true, requiresGlobalScope: false },
  // A student's own hosted checkout (Milestone 1 task 31, CMS-FIN-02,
  // /v1/students/me/...): the database's definers open and show checkouts
  // only for invoices billed to the caller; anyone else's answers 404.
  'finance.self.pay': { self: true, requiresGlobalScope: false },
  // The starter catalog (db/migrations/core/20261219001200_role_catalog.pre.sql).
  'classroom.session.join': role,
  'assessment.attempt.submit': role,
  // The signed-in student's own record (GET /v1/students/me) and the own
  // emergency contact (GET and PUT /v1/me/emergency-contact; owner decision
  // 2026-12-21 on PR #55: no separate code): a self rule since Milestone 1
  // task 28 (CMS-SIS-01). It is also the catalog code of the `student` self
  // role, which GET /v1/me reports for menus. The routes name no person: the
  // academic policy answers self scope only (404 without a record), and the
  // contact definer writes the caller's own row only, never the email
  // (IDN-12).
  'sis.record.read_own': { self: true, requiresGlobalScope: false },
  // A student's own enrolment letters (Milestone 1 task 58, CMS-SIS-06,
  // /v1/students/me/enrolment-letters): the catalog code of the `student`
  // self role. A self rule, so the route needs no grant; the letter definers
  // accept only the caller's own active enrollment and check that the
  // catalog's student role holds the code (core.student_may_request_letter()).
  'sis.letter.request': { self: true, requiresGlobalScope: false },
  // A student's own course changes (Milestone 1 task 29b, CMS-SIS-03; owner
  // decision 2026-12-24): add, drop, withdraw and waitlist places. A self
  // rule, so the route needs no grant; the definers accept only the
  // caller's own program enrollment, course enrollment or place, never an
  // override, and check that the catalog's student role holds the code
  // (core.student_may_change_own_enrolment()).
  'sis.enrolment.change_own': { self: true, requiresGlobalScope: false },
  'admissions.application.write_own': role,
  'admissions.lead.manage': role,
  // Publishing and withdrawing catalog entries (Milestone 1 task 22, OPS-10):
  // franchise_admin only, never counsellors, who draft under
  // admissions.lead.manage (owner decision on PR #76, 2026-12-22).
  'admissions.catalog_entry.publish': role,
  'admissions.application.review': role,
  'franchise.room.manage': role,
  'franchise.booking.manage': role,
  'assessment.session.open': role,
  'assessment.incident.record': role,
  'core.role_grant.manage': role,
  // The franchise dashboard (Milestone 1 task 34, OPS-01): franchise_admin
  // on its own franchise, and the HQ franchise director on any franchise
  // below HQ (owner decision 2026-12-24); HQ reads are audited.
  'franchise.dashboard.read': role,
  // A franchise's own renewal case and remediation (Milestone 1 task 50,
  // FMS-10; owner decision 2026-12-24): franchise_admin reads its case and
  // submits evidence for the items HQ assigned to the franchise; the
  // database checks both codes again.
  'franchise.agreement.read': role,
  'franchise.remediation_evidence.submit': role,
  // The exit case of an ended franchise (Milestone 1 task 51, FMS-10):
  // franchise_director on the franchise (HQ, inherits down); the database
  // checks a standard HQ grant and the franchise's status again.
  'franchise.exit.approve': role,
  'finance.invoice.issue': role,
  'finance.refund.approve': role,
  'sis.record.manage': role,
  // Approving, rejecting and revoking enrolment letters (Milestone 1 task
  // 58): the HQ registrar on the HQ object; the database checks a standard
  // grant again and that the caller is not the letter's student.
  'sis.letter.approve': role,
  // Student transfers (Milestone 1 task 30, OPS-06): the receiving
  // franchise's admin accepts or declines, the sending franchise's admin
  // comments once within the limit; on the path's franchise tenant, checked
  // again in the database (owner decision 2026-12-19).
  'sis.transfer.accept': role,
  // Reading a student's accommodations (Milestone 1 task 67, Decisions 46):
  // the HQ registrar, the only holder, on the HQ object; the database checks
  // it again and audits every read (D15).
  'sis.accommodation.read': role,
  'assessment.grade.release': role,
  'credentials.credential.issue': role,
  'curriculum.version.review': role,
  'assessment.moderation.resolve': role,
  'assessment.grade.propose': role,
  'curriculum.version.approve': role,
  'credentials.award.approve': role,
  'privacy.dsr.manage': role,
  'privacy.legal_hold.manage': role,
  // The second approval of a data-subject export (Milestone 1 task 46;
  // role-catalog data since task 65: privacy_officer and security_auditor),
  // checked on the fixed HQ object; the database refuses the preparer, the
  // requester and the subject.
  'core.data_export.approve': role,
  // The independent review of ended break-glass grants (Milestone 1 task 57,
  // TEN-05; role-catalog data since task 65: security_auditor), checked on
  // the fixed HQ object; the database refuses the grantee, the requester and
  // the approvers of the grant.
  'core.break_glass.review': role,
  'audit.event.read': role,
  'core.access_review.read': role,
  'core.membership.manage': role,
  'core.person.offboard': role,
  'core.session.revoke': role,
  // The tenant API (task 14, db/migrations/core/20261219002700_tenant_api_catalog.pre.sql).
  // core.create_tenant() creates regions and countries only with all-tenant
  // scope on the HQ pool (task 8), so creating a tenant is D3 rule 1.
  'core.tenant.create': { self: false, requiresGlobalScope: true },
  'core.tenant.read': role,
  // Approving or refusing the removal of an HQ privileged holder (Milestone 1
  // task 4, db/migrations/core/20261221040000_privileged_removal.pre.sql):
  // privacy_officer and security_auditor (owner decision 2026-12-19). Both
  // codes are role-catalog data in apps/api/refdata/role-catalog.json.
  'core.privileged_removal.approve': role,
  // Reading those requests: approvers see all, HQ staff administrators only
  // the ones they filed (the database filters).
  'core.privileged_removal.read': role,
  // File uploads and downloads (Milestone 1 task 6; apps/api/refdata/
  // role-catalog.json, approval m1-6-file-permissions, approved by the owner
  // on 2026-12-21): checked on the path's tenant; the file must belong to that
  // tenant (404 otherwise), and each purpose adds its own upload rule.
  'core.file.upload': role,
  'core.file.read': role,
  // The ledger read routes (Milestone 1 task 17): finance roles read a book.
  'finance.ledger.read': role,
  // Franchise applications and due diligence (Milestone 1 task 19), checked
  // on the fixed HQ object; role-catalog data since Milestone 1 task 1
  // (franchise_director: read and decide; due_diligence_reviewer: read and
  // record).
  'franchise.application.read': role,
  'franchise.application.decide': role,
  'franchise.due_diligence.record': role,
  // Franchise agreements and territory rights (Milestone 1 task 20, FMS-06):
  // franchise_director, role-catalog data since Milestone 1 task 1, checked
  // on the franchise tenant in the path (inherited from the HQ grant).
  'franchise.agreement.approve': role,
  // The franchise lifecycle and onboarding routes (Milestone 1 task 21,
  // FMS-07, FMS-08): franchise_director, role-catalog data since Milestone 1
  // task 1, checked on the franchise tenant in the path; the database
  // checks the same code on HQ with the two-person rules.
  'franchise.lifecycle.activate': role,
  'franchise.lifecycle.suspend': role,
  'franchise.lifecycle.reinstate': role,
  'franchise.lifecycle.terminate': role,
  // Renewal reminders, remediation and the renewal decision (Milestone 1
  // task 50, FMS-10): franchise_director, role-catalog data since Milestone
  // 1 task 65, checked on the franchise tenant in the path (inherited from
  // the HQ grant); the database checks the same code again.
  'franchise.renewal.manage': role,
  // Checking teach-out funding evidence (owner decision 2026-12-23;
  // approval m1-21-funding-check-finance): hq_finance_approver, checked on
  // the franchise tenant in the path (inherited from the HQ grant); the
  // database checks the same code and keeps the checker apart from the
  // submitter (Decisions 37).
  'franchise.funding.check': role,
  // Fees, awards, invoices and credit notes (Milestone 1 task 18; apps/api/
  // refdata/role-catalog.json, approval m1-18-fees-invoices, owner approval
  // on the pull request): checked on the book in the path. The database
  // keeps the approver apart from the requester (D16).
  'finance.fee.read': role,
  'finance.fee.manage': role,
  'finance.fee.approve': role,
  'finance.award.request': role,
  'finance.award.approve': role,
  'finance.invoice.read': role,
  'finance.credit_note.approve': role,
  // The HQ queue of lead disputes (Milestone 1 task 23, OPS-02; role-catalog
  // approval m1-23-lead-disputes, pending the owner): checked on the HQ object.
  'admissions.lead_dispute.decide': role,
  // Provider statement reconciliation (Milestone 1 task 32, FINF-05;
  // role-catalog approval m1-32-reconciliation, pending the owner): checked
  // on the book in the path. hq_finance_officer imports, runs and requests
  // adjustments; hq_finance_approver posts, decides and closes. The database
  // keeps the second person apart from the requester (D16).
  'finance.reconciliation.manage': role,
  'finance.reconciliation.approve': role,
  // Refunds and the franchise refund rules (Milestone 1 task 54; CMS-FIN-03,
  // REG-06; codes of task 65). finance_officer and hq_finance_officer request
  // refunds on the book in the path (finance.refund.approve, above, approves
  // them); hq_finance_approver changes a franchise's refund rules on the HQ
  // object, each change approved by a second holder. The database checks
  // each code again (core.caller_holds_refund_permission()).
  'finance.refund.request': role,
  'finance.refund_rules.manage': role,
  // Pilot financial reports (Milestone 1 task 66, CMS-FIN-06; codes of task
  // 65): finance roles read a book's reports on the book in the path; the HQ
  // finance officer requests an export, which a second person approves
  // through core.data_exports (task 57).
  'finance.report.read': role,
  'finance.report.export': role,
  // Tenant offboarding of an exited franchise (Milestone 1 task 52, TEN-09;
  // codes of task 65): hq_network_admin works the checklist on the
  // franchise in the path; security_auditor reviews it independently; the
  // database checks both again (standard grants on HQ).
  'core.tenant.offboard': role,
  'core.offboarding.review': role,
  // The HQ duplicate-person queue (Milestone 1 task 25): admissions_officer,
  // role-catalog data since Milestone 1 task 1 (no catalog change), checked
  // on the HQ object; the database checks it again with the two-person rule.
  'admissions.duplicate_person.review': role,
  // Eligibility (Milestone 1 task 26; CMS-ADM-03, OPS-03, Q-16): the HQ
  // admissions officer decides exception requests (role-catalog data since
  // Milestone 1 task 1) and confirms identities (Decisions 51; role-catalog
  // approval m1-26-identity-confirmation, pending the owner), both checked
  // on the HQ object; the database checks each code again.
  'admissions.eligibility_exception.decide': role,
  'admissions.identity.confirm': role,
  // Equivalence and transfer credit (Milestone 1 task 56; CMS-ADM-06,
  // HEF-02): the HQ equivalence approver (role-catalog data since Milestone
  // 1 task 65, approved on PR #61; no catalog change) reads the queue and
  // decides, checked on the HQ object; the database checks it again.
  'admissions.equivalence.decide': role,
  // The safeguarding route (Milestone 1 task 45, OPS-09, REG-04; codes and
  // holders from the role catalog, task 65, approved on PR #61): franchise
  // staff report on their tenant; the HQ safeguarding officer handles the
  // cases assigned to them and the HQ safeguarding lead routes cases, both
  // on the HQ object. The database checks each code again.
  'safeguarding.report.create': role,
  // A signed-in applicant's own safeguarding reports under
  // /v1/me/safeguarding-reports (owner decision 2026-12-24): a self rule;
  // the database admits only a person with a live application, sends the
  // report to its handling tenant, and checks that the catalog's applicant
  // role holds safeguarding.report.create.
  'safeguarding.self.report': { self: true, requiresGlobalScope: false },
  'safeguarding.case.handle': role,
  'safeguarding.case.assign': role,
  // Milestone 1 task 27: HQ decides appeals of rejections (Q-16, Decisions 50).
  'admissions.appeal.decide': role,
  // The helpdesk (Milestone 1 task 55, CMS-SVC-02, REG-06; codes and holders
  // from the role catalog, task 65, approved on PR #61): franchise staff
  // open tickets on their tenant; support agents work their tenant's queue
  // (the franchise's or, on the HQ tenant, HQ's); support specialists work
  // the sensitive cases routed to them, on the HQ object. The database
  // checks each code again.
  'services.ticket.create': role,
  'services.ticket.manage': role,
  'services.sensitive_case.handle': role,
  // Everyone's own tickets under /v1/me/tickets: a self rule; the database
  // matches the signed-in person, and lets an applicant open one only while
  // the catalog's applicant role holds services.ticket.create.
  'services.self.ticket': { self: true, requiresGlobalScope: false },
  // Playback of a section video (Milestone 2 task 26): a self rule; the
  // section wall of classroom.videos lets only the section's members and
  // staff see the video (everyone else gets 404).
  'classroom.self.video': { self: true, requiresGlobalScope: false },
} as const satisfies Readonly<Record<string, PermissionDefinition>>;

/** A permission code a route may declare. */
export type PermissionCode = keyof typeof PERMISSION_REGISTRY;

/** The definition of a code, or undefined for an unknown one (deny). */
export function permissionDefinition(code: string): PermissionDefinition | undefined {
  return Object.hasOwn(PERMISSION_REGISTRY, code)
    ? PERMISSION_REGISTRY[code as PermissionCode]
    : undefined;
}

/**
 * Permissions of each service principal, by Keycloak client ID: "a fixed
 * permission list in code" (data model 4.1). Empty until a service route
 * exists.
 */
export const SERVICE_PERMISSIONS: Readonly<Record<string, readonly PermissionCode[]>> = {
  'ivu-worker': [],
};
