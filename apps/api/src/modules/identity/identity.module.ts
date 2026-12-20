import { Module, type DynamicModule } from '@nestjs/common';
import { PERSONAL_DATA_KEY_STORE, type PersonalDataKeyStore } from '../../platform/index.js';
import { MeController } from './me/api/me.controller.js';
import { StaffMembershipsController } from './memberships/api/staff-memberships.controller.js';
import { StaffOffboardingController } from './offboarding/api/staff-offboarding.controller.js';
import { StaffRoleGrantsController } from './role-grants/api/staff-role-grants.controller.js';
import { BackchannelLogoutController } from './sessions/api/backchannel-logout.controller.js';

/** Options of the identity module. */
export interface IdentityModuleOptions {
  /**
   * The personal-data key store (createPersonalDataKeyStore in the app
   * shell): invitations hash the email with it and staff creation encrypts
   * the person's data before it reaches the database (D14).
   */
  readonly keyStore: PersonalDataKeyStore;
}

/**
 * The identity module's HTTP routes: GET /v1/me and the Keycloak
 * back-channel logout (Milestone 0 task 14), and the staff administration
 * routes under /v1/tenants/{tenantId} (Milestone 1 task 3). It uses the
 * API's database clients (DatabaseModule, global) and the logout token
 * verifier (AuthModule).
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
      ],
      providers: [{ provide: PERSONAL_DATA_KEY_STORE, useValue: options.keyStore }],
    };
  }
}
