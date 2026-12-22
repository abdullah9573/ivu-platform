import {
  Inject,
  Injectable,
  Module,
  type DynamicModule,
  type OnApplicationShutdown,
} from '@nestjs/common';
import type { DatabaseClients } from '../../platform/index.js';
import { IncidentsController } from './incidents/api/incidents.controller.js';
import { AUDIT_READER_DATABASE, SECURITY_CLOCK } from './incidents/api/incidents-tokens.js';

/** Options of the security module. */
export interface SecurityModuleOptions {
  /**
   * The API's app_audit_reader clients (D12, D17), or undefined when the
   * API has no audit reader login: the incident route then answers 503.
   */
  readonly auditReader: DatabaseClients | undefined;
  /** The clock; defaults to the system clock. */
  readonly now?: () => Date;
}

@Injectable()
class AuditReaderShutdown implements OnApplicationShutdown {
  constructor(@Inject(AUDIT_READER_DATABASE) private readonly clients: DatabaseClients | null) {}

  async onApplicationShutdown(): Promise<void> {
    await this.clients?.close();
  }
}

/**
 * The security module (Milestone 1 task 48): incident response support.
 * Its one route, the affected-tenant query, reads the audit log through
 * its own app_audit_reader pool, the only role that may read audit events.
 */
@Module({})
export class SecurityModule {
  static forRoot(options: SecurityModuleOptions): DynamicModule {
    if (options.auditReader !== undefined && options.auditReader.role !== 'app_audit_reader') {
      throw new Error('the security module reads the audit log only as app_audit_reader (D17)');
    }
    return {
      module: SecurityModule,
      controllers: [IncidentsController],
      providers: [
        // null, not undefined: Nest treats an undefined useValue as no value.
        { provide: AUDIT_READER_DATABASE, useValue: options.auditReader ?? null },
        { provide: SECURITY_CLOCK, useValue: options.now ?? (() => new Date()) },
        AuditReaderShutdown,
      ],
    };
  }
}
