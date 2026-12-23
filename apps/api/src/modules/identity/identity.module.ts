import { Module, type DynamicModule } from '@nestjs/common';
import { PERSONAL_DATA_KEY_STORE, type PersonalDataKeyStore } from '../../platform/index.js';
import {
  APPLICANT_CLIENT_IDS,
  IDENTITY_FORGET_CALLER_CONTEXT,
  SELF_REGISTRATION_ENABLED,
  STUDENT_RECORD_CHECK,
  type ForgetIdentityCallerContext,
  type StudentRecordCheck,
} from './identity-tokens.js';
import { MeController } from './me/api/me.controller.js';
import { InvitationAcceptanceController } from './memberships/api/invitation-acceptance.controller.js';
import { StaffMembershipsController } from './memberships/api/staff-memberships.controller.js';
import { StaffOffboardingController } from './offboarding/api/staff-offboarding.controller.js';
import { PrivilegedRemovalsController } from './privileged-removal/api/privileged-removals.controller.js';
import { BreakGlassReviewsController } from './hq-access/api/break-glass-reviews.controller.js';
import { DataExportsController } from './hq-access/api/data-exports.controller.js';
import { RegistrationController } from './persons/api/registration.controller.js';
import { EmergencyContactController } from './profile/api/emergency-contact.controller.js';
import { StaffRoleGrantsController } from './role-grants/api/staff-role-grants.controller.js';
import { BackchannelLogoutController } from './sessions/api/backchannel-logout.controller.js';

/** Options of the identity module. */
export interface IdentityModuleOptions {
  /**
   * The personal-data key store (createPersonalDataKeyStore in the app
   * shell): invitations hash the email with it, staff creation and
   * registration encrypt the person's data before it reaches the database,
   * and /v1/me decrypts the caller's own name (D14).
   */
  readonly keyStore: PersonalDataKeyStore;
  /** Config SELF_REGISTRATION_ENABLED; closed unless true (Milestone 1 task 12). */
  readonly selfRegistrationEnabled?: boolean;
  /**
   * The registration clients (config AUTH_REGISTRATION_CLIENT_IDS), for the
   * applicant self-scope role in GET /v1/me (task 37b (c)). None by default.
   */
  readonly applicantClientIds?: readonly string[];
  /** Drops a person's cached auth context after they accept an invitation. */
  readonly forgetCallerContext?: ForgetIdentityCallerContext;
  /**
   * Whether a person has a student record, for the `student` self-scope
   * role in GET /v1/me (Milestone 1 task 28; the sis module's isStudent).
   * Without it nobody holds the role.
   */
  readonly isStudent?: StudentRecordCheck;
}

/**
 * The identity module's HTTP routes: GET /v1/me and the Keycloak
 * back-channel logout (Milestone 0 task 14), the staff administration
 * routes under /v1/tenants/{tenantId} (Milestone 1 task 3),
 * self-registration and invitation acceptance (Milestone 1 task 2), and the
 * two-person removal of HQ privileged holders under /v1/privileged-removals
 * (Milestone 1 task 4), and the break-glass reviews and export approvals
 * under /v1/break-glass-reviews and /v1/data-exports (Milestone 1 task 57),
 * and the person's own emergency contact under /v1/me/emergency-contact
 * (Milestone 1 task 28).
 * It uses
 * the API's database clients (DatabaseModule, global), the logout token
 * verifier and the identity store (AuthModule, global).
 */
@Module({})
export class IdentityModule {
  static forRoot(options: IdentityModuleOptions): DynamicModule {
    return {
      module: IdentityModule,
      controllers: [
        MeController,
        BackchannelLogoutController,
        StaffMembershipsController,
        StaffRoleGrantsController,
        StaffOffboardingController,
        PrivilegedRemovalsController,
        BreakGlassReviewsController,
        DataExportsController,
        RegistrationController,
        InvitationAcceptanceController,
        EmergencyContactController,
      ],
      providers: [
        { provide: PERSONAL_DATA_KEY_STORE, useValue: options.keyStore },
        { provide: SELF_REGISTRATION_ENABLED, useValue: options.selfRegistrationEnabled === true },
        { provide: APPLICANT_CLIENT_IDS, useValue: options.applicantClientIds ?? [] },
        {
          provide: IDENTITY_FORGET_CALLER_CONTEXT,
          useValue: options.forgetCallerContext ?? (async () => undefined),
        },
        {
          provide: STUDENT_RECORD_CHECK,
          useValue: options.isStudent ?? (async () => false),
        },
      ],
    };
  }
}
