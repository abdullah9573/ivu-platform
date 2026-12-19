import { Module, type DynamicModule } from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { HealthModule } from './modules/health/index.js';
import {
  AuthModule,
  DatabaseIdentityStore,
  DatabaseModule,
  IdempotencyInterceptor,
  PlatformModule,
  apiDatabaseSettings,
  createDatabaseClients,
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
    return {
      module: AppModule,
      imports: [
        PlatformModule.forRoot(config),
        DatabaseModule.forRoot(database),
        // Every route needs a valid token unless marked @PublicRoute().
        AuthModule.forRoot(config, { identityStore: new DatabaseIdentityStore(database.writer) }),
        HealthModule,
      ],
      // Idempotency keys on routes marked @Idempotent() (SRS §19, D13).
      providers: [{ provide: APP_INTERCEPTOR, useClass: IdempotencyInterceptor }],
    };
  }
}
