import {
  Inject,
  Injectable,
  Module,
  type DynamicModule,
  type OnApplicationShutdown,
  type OnModuleInit,
} from '@nestjs/common';
import { APP_GUARD, DiscoveryModule } from '@nestjs/core';
import type { AuthzAuditSink } from './guard/authz-audit.js';
import {
  AUTH_CONTEXT_LOADER,
  AUTHORIZATION_CHECKER,
  AUTHZ_AUDIT,
  AUTHZ_CLOCK,
  PolicyGuard,
  type AuthContextLoader,
} from './guard/policy.guard.js';
import type { AuthorizationChecker } from './openfga/openfga-clients.js';

/** What the policy guard is built from. */
export interface AuthzModuleOptions {
  /** OpenFGA Check and ListObjects with the pinned model (OpenFgaChecker in the app). */
  readonly checker: AuthorizationChecker;
  /** The caller's context: AuthContextCache over loadCallerAccess() in the app. */
  readonly contexts: AuthContextLoader;
  /** Denied checks and global-scope use: AuthzAuditWriter on the app_api writer. */
  readonly audit: AuthzAuditSink;
  /** Clock; defaults to the system clock. Tests pass a fixed one. */
  readonly now?: () => Date;
  /**
   * Run before the app serves: the API passes OpenFgaChecker.verifyPinnedModel
   * and verifyMethodLimits, so it never starts on an unreviewed model (FGA-2)
   * or against an OpenFGA without per-method limits (FGA-1).
   */
  readonly verifyOnStartup?: () => Promise<void>;
  /** Run on shutdown (closing the cache connection). */
  readonly onShutdown?: () => Promise<void>;
}

const AUTHZ_OPTIONS = Symbol('AUTHZ_OPTIONS');

@Injectable()
class AuthzLifecycle implements OnModuleInit, OnApplicationShutdown {
  constructor(@Inject(AUTHZ_OPTIONS) private readonly options: AuthzModuleOptions) {}

  async onModuleInit(): Promise<void> {
    await this.options.verifyOnStartup?.();
  }

  async onApplicationShutdown(): Promise<void> {
    await this.options.onShutdown?.();
  }
}

/**
 * Registers the deny-by-default policy guard for every route (APP_GUARD,
 * SEC-02). Import it after AuthModule, so the sign-in guard runs first and
 * the policy guard finds the verified principal.
 */
@Module({})
export class AuthzModule {
  static forRoot(options: AuthzModuleOptions): DynamicModule {
    return {
      module: AuthzModule,
      // DiscoveryService for the CI route check (route-rules.ts).
      imports: [DiscoveryModule],
      providers: [
        { provide: AUTHORIZATION_CHECKER, useValue: options.checker },
        { provide: AUTH_CONTEXT_LOADER, useValue: options.contexts },
        { provide: AUTHZ_AUDIT, useValue: options.audit },
        { provide: AUTHZ_CLOCK, useValue: options.now ?? (() => new Date()) },
        { provide: APP_GUARD, useClass: PolicyGuard },
        { provide: AUTHZ_OPTIONS, useValue: options },
        AuthzLifecycle,
      ],
      exports: [AUTHORIZATION_CHECKER, AUTH_CONTEXT_LOADER],
    };
  }
}
