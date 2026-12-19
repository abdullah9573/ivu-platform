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

@Injectable()
class DatabaseShutdown implements OnApplicationShutdown {
  constructor(@Inject(API_DATABASE) private readonly clients: DatabaseClients) {}

  async onApplicationShutdown(): Promise<void> {
    await this.clients.close();
  }
}

/**
 * Makes the API's `app_api` clients injectable and closes their pools on
 * shutdown. The clients are created by the app shell from the validated
 * config (createDatabaseClients), so the pools exist once per process.
 */
@Module({})
export class DatabaseModule {
  static forRoot(clients: DatabaseClients): DynamicModule {
    return {
      module: DatabaseModule,
      global: true,
      providers: [{ provide: API_DATABASE, useValue: clients }, DatabaseShutdown],
      exports: [API_DATABASE],
    };
  }
}
