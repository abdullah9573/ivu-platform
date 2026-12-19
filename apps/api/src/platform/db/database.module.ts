import {
  Inject,
  Injectable,
  Module,
  type DynamicModule,
  type OnApplicationShutdown,
} from '@nestjs/common';
import type { DatabaseClients } from './clients.js';

/** Injection token for the API's `app_api` database clients (D17, D21). */
export const API_DATABASE = Symbol('API_DATABASE');
/**
 * Injection token for the API's `app_api_hq` clients (D3, D17): only routes
 * whose permission is marked requires_global_scope use them, with the
 * policy guard's global-scope authorization (task 14).
 */
export const API_HQ_DATABASE = Symbol('API_HQ_DATABASE');

@Injectable()
class DatabaseShutdown implements OnApplicationShutdown {
  constructor(
    @Inject(API_DATABASE) private readonly clients: DatabaseClients,
    @Inject(API_HQ_DATABASE) private readonly hqClients: DatabaseClients,
  ) {}

  async onApplicationShutdown(): Promise<void> {
    await Promise.all([this.clients.close(), this.hqClients.close()]);
  }
}

/**
 * Makes the API's `app_api` and `app_api_hq` clients injectable and closes
 * their pools on shutdown. The clients are created by the app shell from the validated
 * config (createDatabaseClients), so the pools exist once per process.
 */
@Module({})
export class DatabaseModule {
  static forRoot(clients: DatabaseClients, hqClients: DatabaseClients): DynamicModule {
    if (clients.role !== 'app_api' || hqClients.role !== 'app_api_hq') {
      throw new Error('the API uses one app_api and one app_api_hq client pair (D17)');
    }
    return {
      module: DatabaseModule,
      global: true,
      providers: [
        { provide: API_DATABASE, useValue: clients },
        { provide: API_HQ_DATABASE, useValue: hqClients },
        DatabaseShutdown,
      ],
      exports: [API_DATABASE, API_HQ_DATABASE],
    };
  }
}
