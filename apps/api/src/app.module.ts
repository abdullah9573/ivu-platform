import { Module, type DynamicModule } from '@nestjs/common';
import { HealthModule } from './modules/health/index.js';
import {
  AuthModule,
  FailClosedIdentityStore,
  PlatformModule,
  type AppConfig,
} from './platform/index.js';

@Module({})
export class AppModule {
  static forRoot(config: AppConfig): DynamicModule {
    return {
      module: AppModule,
      imports: [
        PlatformModule.forRoot(config),
        // Every route needs a valid token unless marked @PublicRoute(). Until
        // Milestone 0 task 12 provides the database-backed identity store, no
        // account or service is known, so authenticated routes refuse all
        // callers (fail closed).
        AuthModule.forRoot(config, { identityStore: new FailClosedIdentityStore() }),
        HealthModule,
      ],
    };
  }
}
