import { Module, type DynamicModule } from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { HealthModule } from './modules/health/index.js';
import {
  AuthContextCache,
  AuthModule,
  AuthzAuditWriter,
  AuthzModule,
  DatabaseIdentityStore,
  DatabaseModule,
  IdempotencyInterceptor,
  OpenFgaChecker,
  PlatformModule,
  ValkeyCacheStore,
  apiAuthzSettings,
  apiCacheSettings,
  apiDatabaseSettings,
  createDatabaseClients,
  loadCallerAccess,
  type AppConfig,
} from './platform/index.js';

@Module({})
export class AppModule {
  static forRoot(config: AppConfig): DynamicModule {
    // One app_api pool pair per process (D17, D21). The sign-in guard reads
    // account status, the session denylist and the token cut-off through it
    // on every request (03-data-model 4.2, threat model IDN-4).
    const database = createDatabaseClients({
      role: 'app_api',
      writer: apiDatabaseSettings(config),
    });
    // The policy guard (task 13, SEC-02): OpenFGA with the API's own key and
    // the pinned model, and the caller context from the signed Valkey cache.
    const authz = apiAuthzSettings(config);
    const checker = new OpenFgaChecker(
      {
        apiUrl: authz.apiUrl,
        storeId: authz.storeId,
        authorizationModelId: authz.authorizationModelId,
        apiKey: authz.apiKey,
        timeoutMs: authz.timeoutMs,
      },
      authz.listObjectsMaxResults,
    );
    const cache = new ValkeyCacheStore(apiCacheSettings(config));
    return {
      module: AppModule,
      imports: [
        PlatformModule.forRoot(config),
        DatabaseModule.forRoot(database),
        // Every route needs a valid token unless marked @PublicRoute().
        AuthModule.forRoot(config, { identityStore: new DatabaseIdentityStore(database.writer) }),
        // After AuthModule: the policy guard runs on the verified principal,
        // and every route needs an explicit permission rule.
        AuthzModule.forRoot({
          checker,
          contexts: new AuthContextCache({
            cache,
            load: (personId) => loadCallerAccess(database.writer, personId),
            signingKey: authz.contextSigningKey,
          }),
          audit: new AuthzAuditWriter(database.writer),
          verifyOnStartup: () => checker.verifyPinnedModel(),
          onShutdown: () => cache.close(),
        }),
        HealthModule,
      ],
      // Idempotency keys on routes marked @Idempotent() (SRS §19, D13).
      providers: [{ provide: APP_INTERCEPTOR, useClass: IdempotencyInterceptor }],
    };
  }
}
