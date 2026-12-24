import { Module, type DynamicModule } from '@nestjs/common';
import {
  PERSONAL_DATA_KEY_STORE,
  UnconfiguredKeyStore,
  type PersonalDataKeyStore,
} from '../../platform/index.js';
import { LifecycleChangesController } from './lifecycle/api/lifecycle-changes.controller.js';
import { OffboardingExportController } from './offboarding/api/offboarding-export.controller.js';
import { OffboardingController } from './offboarding/api/offboarding.controller.js';
import { TenantsController } from './tenants/api/tenants.controller.js';
import {
  FORGET_CALLER_CONTEXT,
  TENANCY_CLOCK,
  type ForgetCallerContext,
} from './tenants/api/tenants-tokens.js';

/** Options of the tenancy module. */
export interface TenancyModuleOptions {
  /** The policy guard's clock (AuthzModule `now`); defaults to the system clock. */
  readonly now?: () => Date;
  /** Drops the creator's cached auth context after a create; defaults to doing nothing. */
  readonly forgetCallerContext?: ForgetCallerContext;
  /**
   * The key store whose data keys the offboarding destroys (Milestone 1
   * task 52, D14); defaults to one that refuses every call.
   */
  readonly keyStore?: PersonalDataKeyStore;
}

/**
 * The tenancy module (Milestone 0 task 14): the tenant API over the tenant
 * tree that core owns (`core.tenants`, written only by core.create_tenant()),
 * and the offboarding of an exited franchise (Milestone 1 task 52, TEN-09).
 * It uses the API's database clients from DatabaseModule (global).
 */
@Module({})
export class TenancyModule {
  static forRoot(options: TenancyModuleOptions = {}): DynamicModule {
    return {
      module: TenancyModule,
      controllers: [
        TenantsController,
        OffboardingController,
        OffboardingExportController,
        LifecycleChangesController,
      ],
      providers: [
        {
          provide: PERSONAL_DATA_KEY_STORE,
          useValue: options.keyStore ?? new UnconfiguredKeyStore(),
        },
        { provide: TENANCY_CLOCK, useValue: options.now ?? (() => new Date()) },
        {
          provide: FORGET_CALLER_CONTEXT,
          useValue: options.forgetCallerContext ?? (async () => undefined),
        },
      ],
    };
  }
}
