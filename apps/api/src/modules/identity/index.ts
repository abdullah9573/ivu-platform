// Public entry point of the identity module (persons, staff memberships and
// role grants in the `core` schema; Milestone 0 task 12). Other code
// imports it only through this file (ADR-009). Task 14 adds its first HTTP
// routes (GET /v1/me, the Keycloak back-channel logout) and the offboarding
// request that feeds the worker's offboarding job; Milestone 1 task 3 the
// staff administration routes under /v1/tenants/{tenantId}, Milestone 1
// task 2 self-registration and invitation acceptance, and Milestone 1 task 4
// the two-person removal of HQ privileged holders.
export { IdentityModule } from './identity.module.js';
export type { IdentityModuleOptions } from './identity.module.js';
export { describeMe } from './me/application/me.js';
export {
  OffboardingRequestError,
  requestOffboarding,
} from './offboarding/application/offboarding.js';
export {
  createStaffPerson,
  findPersonsByEmail,
  readPersonName,
  registerPerson,
  UnverifiedEmailError,
} from './persons/application/persons.js';
// The person's own emergency contact (Milestone 1 task 28, CMS-SIS-01).
export {
  readOwnEmergencyContact,
  setOwnEmergencyContact,
} from './profile/application/emergency-contact.js';
export type { OwnProfileWrite } from './profile/application/emergency-contact.js';
export type {
  CreateStaffPersonInput,
  PersonalData,
  RegisterPersonInput,
  VerifiedEmailClaims,
} from './persons/application/persons.js';
export {
  acceptInvitation,
  endMembership,
  InvitationError,
  inviteMember,
  revokeInvitation,
} from './memberships/application/memberships.js';
export type {
  CreatedInvitation,
  InviteMemberInput,
} from './memberships/application/memberships.js';
// What admissions reads (Milestone 1 task 23): the counsellor's membership.
export {
  currentStaffMembershipIds,
  findActiveMembershipId,
  isCurrentMember,
  membershipBelongsTo,
} from './memberships/application/membership-reads.js';
// Ending an ended franchise's access at exit (Milestone 1 task 51).
export { endFranchiseAccess } from './memberships/application/franchise-exit-access.js';
export type { FranchiseAccessEnded } from './memberships/application/franchise-exit-access.js';
export {
  approveRoleGrant,
  rejectRoleGrant,
  requestRoleGrant,
  revokeRoleGrant,
} from './role-grants/application/role-grants.js';
export type {
  GrantLevelChange,
  RequestRoleGrantInput,
} from './role-grants/application/role-grants.js';
// What the notifications module reads (Milestone 1 task 7): the worker's
// tenant-scoped reads of a grant and of a person's email address.
export {
  readPersonEmail,
  readPrivilegedRemovalAlert,
  readPrivilegedRemovalAlertAddress,
  readRoleGrantNotice,
} from './notices/application/notification-reads.js';
export type {
  PrivilegedRemovalAlertNotice,
  RoleGrantNotice,
} from './notices/application/notification-reads.js';
// What other modules read of the signed-in person's own record (Milestone 1
// task 24): the person's data key id and verified email, self scope only.
// Task 25: the applicant's identity HMAC, set at submission and cleared
// once every application is withdrawn.
export {
  indexOwnIdentity,
  readOwnDataKeyId,
  readOwnVerifiedEmail,
  unindexOwnIdentity,
} from './persons/application/own-person-facts.js';
// HQ emergency access review and bulk-export limits (Milestone 1 task 57):
// the worker's sweep, the export request and release that tasks 52 and 66
// call in their own transactions, and the alert reads of the notifications
// module.
export { hqAccessJobSet, HQ_ACCESS_QUEUE } from './hq-access/hq-access-jobs.js';
export {
  readDataExport,
  releaseDataExport,
  requestDataExport,
} from './hq-access/application/data-exports.js';
export type {
  ReleaseDataExportInput,
  RequestDataExportInput,
} from './hq-access/application/data-exports.js';
export {
  readHqAccessAlert,
  readHqAccessAlertAddress,
  readSafeguardingOfficerAddress,
} from './notices/application/notification-reads.js';
export type { HqAccessAlertNotice } from './notices/application/notification-reads.js';
// The staff invitation email (Milestone 2 task 3): the notification job's
// reads and its one-time token, and the daily clearing of ended addresses.
export {
  decryptInvitationAddress,
  INVITATION_EMAIL_KEY_SWEEP,
  issueInvitationToken,
  readInvitationEmailFacts,
} from './memberships/application/invitation-email.js';
export type { InvitationEmailFacts } from './memberships/application/invitation-email.js';
