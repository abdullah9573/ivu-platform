import 'reflect-metadata';
import { Test } from '@nestjs/testing';
import { AppModule } from './app.module.js';
import {
  API_PREFIX,
  API_PREFIX_EXCLUDE,
  buildOpenApiDocument,
  parseConfig,
} from './platform/index.js';

// The OpenAPI document of the API (Milestone 0 task 14; architecture:
// "Zod schemas -> OpenAPI"). Built from the whole application, as main.ts
// builds it, without connecting to anything, and kept as a reviewed file:
// a route or schema change shows up as a diff of apps/api/openapi/openapi.json.
// After an intended change run
//   pnpm --filter @ivu/api exec vitest run src/openapi.spec.ts -u
// and review the diff (CI never writes snapshots). Building fails on a route
// without a contract or with an input that has no Zod DTO.

describe('OpenAPI document (task 14)', () => {
  it('matches the reviewed openapi.json', async () => {
    const config = parseConfig({
      NODE_ENV: 'test',
      DATABASE_API_PASSWORD: 'test-only-not-used',
      DATABASE_API_HQ_PASSWORD: 'test-only-not-used',
      OPENFGA_STORE_ID: '01JF0000000000000000000STA',
      OPENFGA_AUTHORIZATION_MODEL_ID: '01JF0000000000000000000MDA',
      OPENFGA_API_CLIENT_SECRET: 'test-only-openfga-api-secret-1',
      AUTHZ_CONTEXT_SIGNING_KEY: 'test-only-context-signing-key-of-32-chars',
      VALKEY_API_PASSWORD: 'test-only-not-used',
    });
    const app = await Test.createTestingModule({ imports: [AppModule.forRoot(config)] }).compile();

    const document = buildOpenApiDocument(app, {
      prefix: API_PREFIX,
      excludeFromPrefix: API_PREFIX_EXCLUDE,
    });

    await expect(`${JSON.stringify(document, null, 2)}\n`).toMatchFileSnapshot(
      '../openapi/openapi.json',
    );
    expect(Object.keys(document.paths as object)).toEqual([
      '/health',
      // Academic structure (Milestone 1 task 22).
      '/v1/academic-calendars',
      '/v1/academic-calendars/{calendarId}/sessions',
      '/v1/academic-sessions/{sessionId}',
      '/v1/academic-sessions/{sessionId}/course-offerings',
      '/v1/academic-sessions/{sessionId}/dates/{kind}',
      // An accommodation from an agreed accessibility case (Milestone 1 task 67).
      '/v1/accessibility-cases/{ticketId}/accommodations',
      // Ending and correcting one (Milestone 1 task 67c).
      '/v1/accessibility-cases/{ticketId}/accommodations/{accommodationId}/end',
      '/v1/accessibility-cases/{ticketId}/accommodations/{accommodationId}/replace',
      // Eligibility for the HQ admissions officer (Milestone 1 task 26).
      '/v1/applications/{applicationId}/documents/{documentId}/download',
      '/v1/applications/{applicationId}/eligibility',
      '/v1/applications/{applicationId}/eligibility/exception-decision',
      '/v1/applications/{applicationId}/identity-confirmations',
      '/v1/applications/{applicationId}/identity-documents/{documentId}/download',
      // An application's offers for the HQ admissions officer (Milestone 1 task 27).
      '/v1/applications/{applicationId}/offers',
      // Applications: HQ reassignment (Milestone 1 task 24).
      '/v1/applications/{applicationId}/reassign',
      '/v1/auth/backchannel-logout',
      // HQ emergency access review and export approvals (Milestone 1 task 57).
      '/v1/break-glass-reviews',
      '/v1/break-glass-reviews/{reviewId}',
      '/v1/break-glass-reviews/{reviewId}/record',
      // Offer condition waivers (Milestone 1 task 27b).
      '/v1/condition-waivers',
      '/v1/condition-waivers/{waiverId}/decision',
      '/v1/course-offerings/{offeringId}',
      '/v1/course-offerings/{offeringId}/sections',
      // The HQ equivalence approver's queue and decisions (Milestone 1 task 56).
      '/v1/credit-transfer-requests',
      '/v1/credit-transfer-requests/{requestId}',
      '/v1/credit-transfer-requests/{requestId}/decision',
      '/v1/credit-transfer-requests/{requestId}/document/download',
      '/v1/data-exports',
      '/v1/data-exports/{exportId}',
      '/v1/data-exports/{exportId}/approve',
      '/v1/data-exports/{exportId}/reject',
      // Appeals of rejections for HQ (Milestone 1 task 27).
      '/v1/decision-appeals',
      '/v1/decision-appeals/{appealId}/decision',
      // The HQ duplicate-person queue (Milestone 1 task 25).
      '/v1/duplicate-persons',
      '/v1/duplicate-persons/{flagId}',
      '/v1/duplicate-persons/{flagId}/keep-separate',
      '/v1/duplicate-persons/{flagId}/link',
      '/v1/duplicate-persons/{flagId}/link-approval',
      '/v1/duplicate-persons/{flagId}/link-rejection',
      // Two-officer release of a linked flag (Milestone 1 task 28c).
      '/v1/duplicate-persons/{flagId}/link-releases',
      '/v1/duplicate-persons/{flagId}/link-releases/{releaseId}/completion',
      '/v1/duplicate-persons/{flagId}/link-releases/{releaseId}/withdrawal',
      '/v1/duplicate-persons/{flagId}/reopen',
      // The HQ queue of eligibility exception requests (Milestone 1 task 26).
      '/v1/eligibility-exceptions',
      // Enrolment letters (Milestone 1 task 58): the public check and the registrar.
      '/v1/enrolment-letter-verifications',
      '/v1/enrolment-letters',
      '/v1/enrolment-letters/{letterId}',
      '/v1/enrolment-letters/{letterId}/approve',
      '/v1/enrolment-letters/{letterId}/reject',
      '/v1/enrolment-letters/{letterId}/revoke',
      // Self-service identity routes (Milestone 1 task 2).
      '/v1/franchise-applications',
      '/v1/franchise-applications/{applicationId}',
      '/v1/franchise-applications/{applicationId}/approve',
      '/v1/franchise-applications/{applicationId}/checks/{checkType}',
      '/v1/franchise-applications/{applicationId}/due-diligence',
      '/v1/franchise-applications/{applicationId}/evidence-files/{fileId}/download',
      '/v1/franchise-applications/{applicationId}/reject',
      // Pending franchise lifecycle changes for HQ approvers (Milestone 1 task 15b).
      '/v1/franchise-lifecycle-changes',
      // The franchise lifecycle and onboarding (Milestone 1 task 21).
      '/v1/franchises/{tenantId}/activate',
      '/v1/franchises/{tenantId}/activate/{changeId}',
      '/v1/franchises/{tenantId}/activate/{changeId}/approve',
      '/v1/franchises/{tenantId}/activate/{changeId}/reject',
      '/v1/franchises/{tenantId}/activation-readiness',
      '/v1/franchises/{tenantId}/contract',
      // The franchise dashboard (Milestone 1 task 34, SRS §27).
      '/v1/franchises/{tenantId}/dashboard',
      // The exit of an ended franchise (Milestone 1 task 51).
      '/v1/franchises/{tenantId}/exit',
      '/v1/franchises/{tenantId}/exit-case',
      '/v1/franchises/{tenantId}/exit-case/move-students',
      '/v1/franchises/{tenantId}/exit-case/remove-access',
      '/v1/franchises/{tenantId}/exit/{changeId}/approve',
      '/v1/franchises/{tenantId}/exit/{changeId}/reject',
      // Franchise expiry and renewal (Milestone 1 task 50).
      '/v1/franchises/{tenantId}/expire',
      '/v1/franchises/{tenantId}/expire/{changeId}/approve',
      '/v1/franchises/{tenantId}/expire/{changeId}/reject',
      '/v1/franchises/{tenantId}/reinstate',
      '/v1/franchises/{tenantId}/reinstate/{changeId}/approve',
      '/v1/franchises/{tenantId}/reinstate/{changeId}/reject',
      '/v1/franchises/{tenantId}/renewal',
      '/v1/franchises/{tenantId}/renewal/decision',
      // The franchise's own renewal case (owner decision 2026-12-24).
      '/v1/franchises/{tenantId}/renewal/own',
      '/v1/franchises/{tenantId}/renewal/own/remediation-items/{itemId}/evidence',
      '/v1/franchises/{tenantId}/renewal/remediation-items',
      '/v1/franchises/{tenantId}/renewal/remediation-items/{itemId}/decision',
      '/v1/franchises/{tenantId}/renewal/remediation-items/{itemId}/evidence',
      '/v1/franchises/{tenantId}/start-onboarding',
      '/v1/franchises/{tenantId}/suspend',
      '/v1/franchises/{tenantId}/suspend/{changeId}/review',
      '/v1/franchises/{tenantId}/terminate',
      '/v1/franchises/{tenantId}/terminate/{changeId}/approve',
      '/v1/franchises/{tenantId}/terminate/{changeId}/reject',
      // The public website inquiry (Milestone 1 task 33).
      '/v1/inquiries',
      '/v1/intakes',
      '/v1/intakes/{intakeId}',
      '/v1/invitations/accept',
      // The HQ queue of lead disputes (Milestone 1 task 23).
      '/v1/lead-disputes',
      '/v1/lead-disputes/{disputeId}/decision',
      // Legal holds (Milestone 1 task 46).
      '/v1/legal-holds',
      '/v1/legal-holds/{holdId}',
      '/v1/legal-holds/{holdId}/release',
      '/v1/legal-holds/{holdId}/release-request',
      '/v1/legal-holds/{holdId}/release-request/cancel',
      '/v1/me',
      // The applicant's own applications (Milestone 1 task 24).
      '/v1/me/applications',
      '/v1/me/applications/{applicationId}',
      // The applicant's appeal (Milestone 1 task 27).
      '/v1/me/applications/{applicationId}/appeals',
      '/v1/me/applications/{applicationId}/documents',
      '/v1/me/applications/{applicationId}/documents/{documentId}',
      // The applicant's offers (Milestone 1 task 27).
      '/v1/me/applications/{applicationId}/offers',
      '/v1/me/applications/{applicationId}/offers/{offerId}/response',
      '/v1/me/applications/{applicationId}/privacy-notice',
      '/v1/me/applications/{applicationId}/submit',
      '/v1/me/applications/{applicationId}/withdraw',
      // The person's own emergency contact (Milestone 1 task 28).
      '/v1/me/emergency-contact',
      // Self uploads and franchise applications (Milestone 1 task 19).
      '/v1/me/files',
      '/v1/me/files/{fileId}',
      '/v1/me/files/{fileId}/complete',
      '/v1/me/franchise-applications',
      '/v1/me/franchise-applications/{applicationId}',
      '/v1/me/franchise-applications/{applicationId}/documents',
      '/v1/me/franchise-applications/{applicationId}/documents/{documentId}',
      '/v1/me/franchise-applications/{applicationId}/submit',
      '/v1/me/franchise-applications/{applicationId}/withdraw',
      '/v1/me/notification-preferences',
      '/v1/me/notifications',
      '/v1/me/notifications/read-all',
      '/v1/me/notifications/unread-count',
      '/v1/me/notifications/{notificationId}/read',
      // The person's own privacy requests (Milestone 1 task 46).
      '/v1/me/privacy-requests',
      '/v1/me/privacy-requests/{requestId}',
      '/v1/me/privacy-requests/{requestId}/export',
      '/v1/me/privacy-requests/{requestId}/export-link',
      // An applicant's own safeguarding reports (Milestone 1 task 45).
      '/v1/me/safeguarding-reports',
      '/v1/me/safeguarding-reports/{reportId}',
      // The requester's own helpdesk tickets (Milestone 1 task 55).
      '/v1/me/tickets',
      '/v1/me/tickets/{ticketId}',
      '/v1/me/tickets/{ticketId}/messages',
      '/v1/me/tickets/{ticketId}/withdrawal',
      // The recipient of an offboarding export (Milestone 1 task 52).
      '/v1/offboarding-exports/{exportId}',
      '/v1/offboarding-exports/{exportId}/file',
      '/v1/offboarding-exports/{exportId}/links',
      '/v1/payment-webhooks/{provider}',
      // The privacy officer's request queue (Milestone 1 task 46).
      '/v1/privacy-requests',
      '/v1/privacy-requests/{requestId}',
      '/v1/privacy-requests/{requestId}/approve-erasure',
      '/v1/privacy-requests/{requestId}/approve-export',
      '/v1/privacy-requests/{requestId}/complete-rectification',
      '/v1/privacy-requests/{requestId}/erasure-plan',
      '/v1/privacy-requests/{requestId}/erasure/close-held',
      '/v1/privacy-requests/{requestId}/erasure/resume',
      '/v1/privacy-requests/{requestId}/export',
      '/v1/privacy-requests/{requestId}/export-review',
      '/v1/privacy-requests/{requestId}/export/reopen',
      '/v1/privacy-requests/{requestId}/extend',
      '/v1/privacy-requests/{requestId}/intake-approval',
      '/v1/privacy-requests/{requestId}/invitation-candidates',
      '/v1/privacy-requests/{requestId}/invitation-candidates/{tenantId}/{invitationId}/resolve',
      '/v1/privacy-requests/{requestId}/reject',
      '/v1/privacy-requests/{requestId}/tasks/{target}/confirm',
      '/v1/privacy-requests/{requestId}/verify-identity',
      // Two-person removal of HQ privileged holders (Milestone 1 task 4).
      '/v1/privileged-removals',
      '/v1/privileged-removals/{requestId}',
      '/v1/privileged-removals/{requestId}/approve',
      '/v1/privileged-removals/{requestId}/confirm-suspension',
      '/v1/privileged-removals/{requestId}/reject',
      // The public program catalog (Milestone 1 task 22).
      '/v1/public/catalog',
      '/v1/public/catalog/filters',
      '/v1/public/catalog/{entryId}',
      // The published privacy notice text (click-through pass 2026-12-26).
      '/v1/public/privacy-notices/{noticeVersionId}',
      // The franchise refund rules (Milestone 1 task 54).
      '/v1/refund-rule-versions/{versionId}',
      '/v1/refund-rule-versions/{versionId}/decision',
      '/v1/refund-rules/{rulesTenantId}/versions',
      '/v1/registrations',
      '/v1/retention-rules',
      // The royalty rules of a franchise (Milestone 2 task 20).
      '/v1/royalty-rule-versions/{ruleId}',
      '/v1/royalty-rule-versions/{ruleId}/decision',
      '/v1/royalty-rules/{franchiseTenantId}/versions',
      // The safeguarding route for HQ officers and leads (Milestone 1 task 45).
      '/v1/safeguarding-case-assignments',
      '/v1/safeguarding-case-assignments/{caseId}/eligible-officers',
      '/v1/safeguarding-case-assignments/{caseId}/grants',
      '/v1/safeguarding-cases',
      '/v1/safeguarding-cases/{caseId}',
      '/v1/safeguarding-cases/{caseId}/closure',
      '/v1/safeguarding-cases/{caseId}/notes',
      '/v1/safeguarding-designations',
      '/v1/safeguarding-designations/current',
      '/v1/sections/{sectionId}',
      '/v1/security/incidents/affected-tenants',
      // The support specialist's sensitive cases (Milestone 1 task 55).
      '/v1/sensitive-cases',
      '/v1/sensitive-cases/{ticketId}',
      '/v1/sensitive-cases/{ticketId}/closure',
      '/v1/sensitive-cases/{ticketId}/hand-over',
      '/v1/sensitive-cases/{ticketId}/messages',
      // The student's own record (Milestone 1 task 28).
      '/v1/students/me',
      // The student record (Milestone 1 task 67).
      '/v1/students/me/academic-history',
      '/v1/students/me/accommodations',
      '/v1/students/me/checkout-sessions/{sessionId}',
      // A student's own course changes (Milestone 1 task 29b).
      '/v1/students/me/course-enrollments',
      '/v1/students/me/course-enrollments/{courseEnrollmentId}/drop',
      '/v1/students/me/course-enrollments/{courseEnrollmentId}/withdrawal',
      // A student's own enrolment letters (Milestone 1 task 58).
      '/v1/students/me/enrolment-letters',
      '/v1/students/me/enrolment-letters/{letterId}/download',
      // A student's own fee reads (follow-up of tasks 18 and 31).
      '/v1/students/me/invoices',
      '/v1/students/me/invoices/{invoiceId}',
      '/v1/students/me/invoices/{invoiceId}/checkout-disclosure',
      '/v1/students/me/invoices/{invoiceId}/checkout-sessions',
      '/v1/students/me/payment-plan',
      '/v1/students/me/payments',
      // Course registration (Milestone 1 task 29).
      '/v1/students/me/registration',
      // Student transfers (Milestone 1 task 30).
      '/v1/students/me/transfers',
      '/v1/students/me/waitlist-entries',
      '/v1/students/me/waitlist-entries/{waitlistEntryId}/withdrawal',
      // The student record for the HQ registrar (Milestone 1 task 67).
      '/v1/students/{studentId}/academic-history',
      '/v1/students/{studentId}/accommodations',
      '/v1/students/{studentId}/accommodations/{accommodationId}/end',
      '/v1/students/{studentId}/accommodations/{accommodationId}/replace',
      '/v1/students/{studentId}/course-enrollments',
      '/v1/students/{studentId}/course-enrollments/{courseEnrollmentId}/deferral',
      '/v1/students/{studentId}/course-enrollments/{courseEnrollmentId}/drop',
      '/v1/students/{studentId}/course-enrollments/{courseEnrollmentId}/withdrawal',
      '/v1/students/{studentId}/enrollment-overrides',
      '/v1/students/{studentId}/holds',
      '/v1/students/{studentId}/holds/{holdId}/release',
      '/v1/students/{studentId}/registration',
      '/v1/students/{studentId}/transfers',
      '/v1/students/{studentId}/waitlist-entries',
      '/v1/students/{studentId}/waitlist-entries/{waitlistEntryId}/withdrawal',
      '/v1/tenants',
      '/v1/tenants/{id}',
      // The handling tenant's applications (Milestone 1 task 24).
      '/v1/tenants/{tenantId}/applications',
      '/v1/tenants/{tenantId}/applications/{applicationId}',
      // The counsellor's transfer-credit requests (Milestone 1 task 56).
      '/v1/tenants/{tenantId}/applications/{applicationId}/credit-transfer-requests',
      // The counsellor's decisions (Milestone 1 task 27).
      '/v1/tenants/{tenantId}/applications/{applicationId}/decisions',
      // The counsellor's eligibility routes (Milestone 1 task 26).
      '/v1/tenants/{tenantId}/applications/{applicationId}/documents/{documentId}/download',
      '/v1/tenants/{tenantId}/applications/{applicationId}/eligibility',
      '/v1/tenants/{tenantId}/applications/{applicationId}/eligibility/checks',
      '/v1/tenants/{tenantId}/applications/{applicationId}/eligibility/evaluate',
      '/v1/tenants/{tenantId}/applications/{applicationId}/eligibility/exception-request',
      // The counsellor's offers (Milestone 1 task 27).
      '/v1/tenants/{tenantId}/applications/{applicationId}/offers',
      '/v1/tenants/{tenantId}/applications/{applicationId}/offers/{offerId}/conditions/{conditionId}/decision',
      '/v1/tenants/{tenantId}/applications/{applicationId}/offers/{offerId}/conditions/{conditionId}/waiver-requests',
      '/v1/tenants/{tenantId}/applications/{applicationId}/offers/{offerId}/withdrawal',
      // Catalog entries (Milestone 1 task 22).
      '/v1/tenants/{tenantId}/catalog-entries',
      '/v1/tenants/{tenantId}/catalog-entries/{entryId}',
      '/v1/tenants/{tenantId}/catalog-entries/{entryId}/publish',
      '/v1/tenants/{tenantId}/catalog-entries/{entryId}/withdraw',
      '/v1/tenants/{tenantId}/catalog-intakes',
      '/v1/tenants/{tenantId}/catalog-review',
      // Fees, awards, invoices and credit notes (Milestone 1 task 18).
      '/v1/tenants/{tenantId}/credit-notes/{creditNoteId}',
      '/v1/tenants/{tenantId}/credit-notes/{creditNoteId}/approve',
      '/v1/tenants/{tenantId}/credit-notes/{creditNoteId}/reject',
      '/v1/tenants/{tenantId}/fee-schedule-versions/{versionId}',
      '/v1/tenants/{tenantId}/fee-schedule-versions/{versionId}/approve',
      '/v1/tenants/{tenantId}/fee-schedule-versions/{versionId}/reject',
      '/v1/tenants/{tenantId}/fee-schedule-versions/{versionId}/submit',
      '/v1/tenants/{tenantId}/fee-schedules',
      '/v1/tenants/{tenantId}/fee-schedules/{scheduleId}/versions',
      '/v1/tenants/{tenantId}/files',
      '/v1/tenants/{tenantId}/files/{fileId}',
      '/v1/tenants/{tenantId}/files/{fileId}/complete',
      '/v1/tenants/{tenantId}/files/{fileId}/download',
      // Pilot financial reports and their exports (Milestone 1 task 66).
      '/v1/tenants/{tenantId}/finance-report-exports',
      '/v1/tenants/{tenantId}/finance-report-exports/{exportId}',
      '/v1/tenants/{tenantId}/finance-report-exports/{exportId}/file',
      '/v1/tenants/{tenantId}/finance-report-exports/{exportId}/links',
      '/v1/tenants/{tenantId}/finance-report-exports/{exportId}/package',
      '/v1/tenants/{tenantId}/finance-reports/{reportCode}',
      // A franchise's view of the HQ book (Milestone 2 task 8b).
      '/v1/tenants/{tenantId}/finance-reports/{reportCode}/hq-book',
      // Franchise agreements and territory rights (Milestone 1 task 20).
      '/v1/tenants/{tenantId}/franchise-agreement',
      '/v1/tenants/{tenantId}/franchise-agreement/versions',
      '/v1/tenants/{tenantId}/franchise-agreement/versions/{versionId}',
      '/v1/tenants/{tenantId}/franchise-agreement/versions/{versionId}/approve',
      '/v1/tenants/{tenantId}/franchise-agreement/versions/{versionId}/evidence-files/{fileId}/download',
      '/v1/tenants/{tenantId}/franchise-agreement/versions/{versionId}/signed-evidence',
      '/v1/tenants/{tenantId}/franchise-agreement/versions/{versionId}/territory-rights',
      '/v1/tenants/{tenantId}/franchise-agreement/versions/{versionId}/territory-rights/{rightId}',
      '/v1/tenants/{tenantId}/franchise-agreement/versions/{versionId}/withdraw',
      // Staff administration (Milestone 1 task 3).
      '/v1/tenants/{tenantId}/invitations',
      '/v1/tenants/{tenantId}/invitations/{invitationId}/revoke',
      '/v1/tenants/{tenantId}/invoices',
      '/v1/tenants/{tenantId}/invoices/{invoiceId}',
      '/v1/tenants/{tenantId}/invoices/{invoiceId}/cancel',
      '/v1/tenants/{tenantId}/invoices/{invoiceId}/credit-notes',
      '/v1/tenants/{tenantId}/invoices/{invoiceId}/issue',
      '/v1/tenants/{tenantId}/invoices/{invoiceId}/withdrawal-credit-note',
      // HQ's daily lead limit of a franchise (Milestone 1 task 23b).
      '/v1/tenants/{tenantId}/lead-daily-cap',
      // Franchise leads and the duplicate check (Milestone 1 task 23).
      '/v1/tenants/{tenantId}/leads',
      '/v1/tenants/{tenantId}/leads/form',
      '/v1/tenants/{tenantId}/leads/{leadId}',
      '/v1/tenants/{tenantId}/leads/{leadId}/check-duplicate',
      '/v1/tenants/{tenantId}/leads/{leadId}/consent-withdrawal',
      '/v1/tenants/{tenantId}/leads/{leadId}/contacted',
      '/v1/tenants/{tenantId}/leads/{leadId}/lost',
      '/v1/tenants/{tenantId}/leads/{leadId}/qualified',
      // Ledger reads (Milestone 1 task 17).
      '/v1/tenants/{tenantId}/ledger/accounts',
      '/v1/tenants/{tenantId}/ledger/accounts/{accountId}',
      '/v1/tenants/{tenantId}/ledger/journal-entries',
      '/v1/tenants/{tenantId}/ledger/journal-entries/{entryId}',
      '/v1/tenants/{tenantId}/ledger/periods',
      '/v1/tenants/{tenantId}/memberships',
      '/v1/tenants/{tenantId}/memberships/{membershipId}',
      '/v1/tenants/{tenantId}/memberships/{membershipId}/end',
      '/v1/tenants/{tenantId}/memberships/{membershipId}/setup-link',
      // Tenant offboarding of an exited franchise (Milestone 1 task 52).
      '/v1/tenants/{tenantId}/offboarding',
      '/v1/tenants/{tenantId}/offboarding/domains',
      '/v1/tenants/{tenantId}/offboarding/export',
      '/v1/tenants/{tenantId}/offboarding/export/release',
      '/v1/tenants/{tenantId}/offboarding/identities',
      '/v1/tenants/{tenantId}/offboarding/integrations',
      '/v1/tenants/{tenantId}/offboarding/local-copies',
      '/v1/tenants/{tenantId}/offboarding/review',
      '/v1/tenants/{tenantId}/offboarding/submit',
      // Onboarding and staff checks (Milestone 1 task 21).
      '/v1/tenants/{tenantId}/onboarding',
      '/v1/tenants/{tenantId}/onboarding/domains',
      '/v1/tenants/{tenantId}/onboarding/domains/{domainId}/revoke',
      '/v1/tenants/{tenantId}/onboarding/domains/{domainId}/verify',
      '/v1/tenants/{tenantId}/onboarding/evidence-files/{fileId}/download',
      '/v1/tenants/{tenantId}/onboarding/funding-review',
      '/v1/tenants/{tenantId}/onboarding/tasks/{code}',
      '/v1/tenants/{tenantId}/onboarding/teach-out-plans',
      '/v1/tenants/{tenantId}/onboarding/teach-out-plans/{planId}/approve',
      '/v1/tenants/{tenantId}/onboarding/teach-out-plans/{planId}/evidence-files/{fileId}/download',
      '/v1/tenants/{tenantId}/onboarding/teach-out-plans/{planId}/funding-checks',
      '/v1/tenants/{tenantId}/onboarding/teach-out-plans/{planId}/funding-checks/{checkId}/decide',
      '/v1/tenants/{tenantId}/onboarding/teach-out-plans/{planId}/funding-checks/{checkId}/evidence-files/{fileId}/download',
      // Refunds (Milestone 1 task 54).
      '/v1/tenants/{tenantId}/payments/{paymentId}/refunds',
      '/v1/tenants/{tenantId}/persons/{personId}/offboarding',
      '/v1/tenants/{tenantId}/persons/{personId}/sign-out',
      // Provider statement reconciliation (Milestone 1 task 32).
      '/v1/tenants/{tenantId}/provider-accounts/{providerAccountId}/reconciliation-openings',
      '/v1/tenants/{tenantId}/provider-statement-files',
      '/v1/tenants/{tenantId}/provider-statement-files/{fileId}',
      '/v1/tenants/{tenantId}/provider-statement-files/{fileId}/complete',
      '/v1/tenants/{tenantId}/provider-statements',
      '/v1/tenants/{tenantId}/provider-statements/{statementId}',
      '/v1/tenants/{tenantId}/provider-statements/{statementId}/reconciliation-runs',
      '/v1/tenants/{tenantId}/provider-statements/{statementId}/voids',
      '/v1/tenants/{tenantId}/reconciliation-adjustments/{adjustmentId}',
      '/v1/tenants/{tenantId}/reconciliation-adjustments/{adjustmentId}/decision',
      '/v1/tenants/{tenantId}/reconciliation-items',
      '/v1/tenants/{tenantId}/reconciliation-openings/{openingId}/decision',
      '/v1/tenants/{tenantId}/reconciliation-runs/{runId}',
      '/v1/tenants/{tenantId}/reconciliation-runs/{runId}/adjustments',
      '/v1/tenants/{tenantId}/reconciliation-runs/{runId}/close',
      '/v1/tenants/{tenantId}/reconciliation-runs/{runId}/post',
      '/v1/tenants/{tenantId}/refunds',
      '/v1/tenants/{tenantId}/refunds/{refundId}',
      '/v1/tenants/{tenantId}/refunds/{refundId}/decision',
      '/v1/tenants/{tenantId}/refunds/{refundId}/send',
      '/v1/tenants/{tenantId}/role-grants',
      '/v1/tenants/{tenantId}/role-grants/{grantId}',
      '/v1/tenants/{tenantId}/role-grants/{grantId}/approve',
      '/v1/tenants/{tenantId}/role-grants/{grantId}/reject',
      '/v1/tenants/{tenantId}/role-grants/{grantId}/revoke',
      // Safeguarding reports of franchise staff (Milestone 1 task 45).
      '/v1/tenants/{tenantId}/safeguarding-reports',
      '/v1/tenants/{tenantId}/safeguarding-reports/{reportId}',
      '/v1/tenants/{tenantId}/staff',
      '/v1/tenants/{tenantId}/staff-checks',
      '/v1/tenants/{tenantId}/statement-voids/{voidId}/decision',
      '/v1/tenants/{tenantId}/student-awards',
      '/v1/tenants/{tenantId}/student-awards/{awardId}',
      '/v1/tenants/{tenantId}/student-awards/{awardId}/approve',
      '/v1/tenants/{tenantId}/student-awards/{awardId}/reject',
      // A tenant's support queue (Milestone 1 task 55).
      '/v1/tenants/{tenantId}/support-tickets',
      '/v1/tenants/{tenantId}/support-tickets/{ticketId}',
      '/v1/tenants/{tenantId}/support-tickets/{ticketId}/assignment',
      '/v1/tenants/{tenantId}/support-tickets/{ticketId}/closure',
      '/v1/tenants/{tenantId}/support-tickets/{ticketId}/messages',
      '/v1/tenants/{tenantId}/support-tickets/{ticketId}/referral',
      // Franchise staff open a helpdesk ticket (Milestone 1 task 55).
      '/v1/tenants/{tenantId}/tickets',
      // A franchise's student transfers (Milestone 1 task 30).
      '/v1/tenants/{tenantId}/transfers',
      '/v1/tenants/{tenantId}/transfers/{transferId}/acceptance',
      '/v1/tenants/{tenantId}/transfers/{transferId}/comment',
      '/v1/tenants/{tenantId}/transfers/{transferId}/decline',
      // HQ's student transfer routes (Milestone 1 task 30).
      '/v1/transfers',
      '/v1/transfers/{transferId}/approval',
      '/v1/transfers/{transferId}/rejection',
    ]);
    await app.close();
  });
});
