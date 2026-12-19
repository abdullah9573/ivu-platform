// Public entry point of the identity module (persons, staff memberships and
// role grants in the `core` schema; Milestone 0 task 12). Other code
// imports it only through this file (ADR-009). HTTP endpoints come with
// task 14.
export {
  createStaffPerson,
  findPersonsByEmail,
  readPersonName,
  registerPerson,
  UnverifiedEmailError,
} from './persons/application/persons.js';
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
export {
  approveRoleGrant,
  rejectRoleGrant,
  requestRoleGrant,
  revokeRoleGrant,
  scheduleFollowUp,
} from './role-grants/application/role-grants.js';
export type {
  GrantLevelChange,
  RequestRoleGrantInput,
} from './role-grants/application/role-grants.js';
