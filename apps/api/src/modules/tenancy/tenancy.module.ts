import { Module, type DynamicModule } from '@nestjs/common';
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
}

/**
 * The tenancy module (Milestone 0 task 14): the tenant API over the tenant
 * tree that core owns (`core.tenants`, written only by core.create_tenant()).
 * It uses the API's database clients from DatabaseModule (global).
 */
@Module({})
export class TenancyModule {
  static forRoot(options: TenancyModuleOptions = {}): DynamicModule {
    return {
      module: TenancyModule,
      controllers: [TenantsController],
      providers: [
        { provide: TENANCY_CLOCK, useValue: options.now ?? (() => new Date()) },
        {
          provide: FORGET_CALLER_CONTEXT,
          useValue: options.forgetCallerContext ?? (async () => undefined),
        },
      ],
    };
  }
}
