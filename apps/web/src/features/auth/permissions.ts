/**
 * Permission codes in the `<module>.<object>.<action>` format (data model section 4.5). Codes from
 * the role catalog are reused; the others are proposals listed in docs/screen-data.md.
 * Screens never look at role names. Hiding a page is a convenience: the API enforces every permission.
 */
export const PERMISSIONS = {
  student: [
    'sis.record.read_own',
    'sis.enrolment.change_own',
    'assessment.appeal.submit_own',
    'support.ticket.create_own',
    'sis.document.request_own',
    'classroom.discussion.post_own',
  ],
  staff: [
    'assessment.moderation.resolve',
    'assessment.grade.release',
    'sis.record.read',
    'assessment.appeal.decide',
    'finance.refund.read',
    'finance.refund.approve',
    'support.ticket.manage',
  ],
  franchise: [
    'franchise.dashboard.read',
    'admissions.lead.manage',
    'franchise.room.manage',
    'core.membership.manage',
    'finance.settlement.read',
    'sis.transfer.accept',
    'franchise.audit.respond',
  ],
  hq: [
    'franchise.network.read',
    'franchise.application.decide',
    'franchise.territory.read',
    'franchise.contract.read',
    'finance.settlement.approve',
    'curriculum.authorization.manage',
    'franchise.audit.close',
  ],
} as const;

/** Needed to apply, follow an application and answer an offer. */
export const APPLY_PERMISSION = 'admissions.application.write_own';

/** The four signed-in areas of the app. */
export type PortalId = keyof typeof PERMISSIONS;
/** A permission code the web app knows. */
export type Permission = (typeof PERMISSIONS)[PortalId][number] | typeof APPLY_PERMISSION;

/** Every permission of one portal, for preview accounts and tests. */
export const permissionsFor = (portal: PortalId): Permission[] => [...PERMISSIONS[portal]];
