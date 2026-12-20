import { Module, type DynamicModule } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { createRemoteJWKSet, type JWTVerifyGetKey } from 'jose';
import type { AppConfig } from '../config/config.js';
import { AccessTokenVerifier } from './access-token-verifier.js';
import { ACCESS_TOKEN_VERIFIER, AUTH_POLICY, AuthGuard, type AuthPolicy } from './auth.guard.js';
import { LOGOUT_TOKEN_VERIFIER, LogoutTokenVerifier } from './backchannel-logout.js';
import { IDENTITY_STORE, type IdentityStore } from './identity-store.js';

export interface AuthModuleOptions {
  /** Account, session and service lookups (the API uses DatabaseIdentityStore). */
  readonly identityStore: IdentityStore;
  /** Signing keys; defaults to the realm key set at AUTH_JWKS_URI. */
  readonly keySet?: JWTVerifyGetKey;
  /** Clock; defaults to the system clock. Tests pass a fixed one. */
  readonly now?: () => Date;
}

/**
 * Registers the sign-in guard for every route (APP_GUARD). Routes opt out
 * only with @PublicRoute(); see auth.decorators.ts.
 */
@Module({})
export class AuthModule {
  static forRoot(config: AppConfig, options: AuthModuleOptions): DynamicModule {
    const now = options.now ?? (() => new Date());
    const keySet =
      options.keySet ??
      createRemoteJWKSet(new URL(config.AUTH_JWKS_URI), {
        timeoutDuration: 5_000,
        // At most one refetch every 30 s for unknown key IDs (key rotation).
        cooldownDuration: 30_000,
        cacheMaxAge: 10 * 60_000,
      });
    const verifier = new AccessTokenVerifier({
      issuer: config.AUTH_ISSUER,
      personAudience: config.AUTH_PERSON_AUDIENCE,
      serviceAudience: config.AUTH_SERVICE_AUDIENCE,
      personClientIds: config.AUTH_PERSON_CLIENT_IDS,
      serviceClientIds: config.AUTH_SERVICE_CLIENT_IDS,
      algorithms: config.AUTH_ALGORITHMS,
      clockToleranceSeconds: config.AUTH_CLOCK_TOLERANCE_SECONDS,
      maxTokenAgeSeconds: config.AUTH_MAX_TOKEN_AGE_SECONDS,
      keySet,
      now,
    });
    // Keycloak back-channel logout tokens are signed with the same realm keys
    // and addressed to the web clients (task 14, IDN-4).
    const logoutVerifier = new LogoutTokenVerifier({
      issuer: config.AUTH_ISSUER,
      clientIds: config.AUTH_PERSON_CLIENT_IDS,
      algorithms: config.AUTH_ALGORITHMS,
      clockToleranceSeconds: config.AUTH_CLOCK_TOLERANCE_SECONDS,
      keySet,
      now,
    });
    const policy: AuthPolicy = {
      stepUpMaxAgeSeconds: config.AUTH_STEP_UP_MAX_AGE_SECONDS,
      clockToleranceSeconds: config.AUTH_CLOCK_TOLERANCE_SECONDS,
      now,
      registrationClientIds: config.AUTH_REGISTRATION_CLIENT_IDS,
    };
    return {
      module: AuthModule,
      // Global: modules inject the logout token verifier (task 14).
      global: true,
      providers: [
        { provide: ACCESS_TOKEN_VERIFIER, useValue: verifier },
        { provide: LOGOUT_TOKEN_VERIFIER, useValue: logoutVerifier },
        { provide: IDENTITY_STORE, useValue: options.identityStore },
        { provide: AUTH_POLICY, useValue: policy },
        { provide: APP_GUARD, useClass: AuthGuard },
      ],
      exports: [IDENTITY_STORE, LOGOUT_TOKEN_VERIFIER],
    };
  }
}
