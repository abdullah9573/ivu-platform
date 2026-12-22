import { Module, type DynamicModule } from '@nestjs/common';
import {
  loggingAlertSink,
  type AlertSink,
  type PersonalDataKeyStore,
} from '../../platform/index.js';
import { ADMISSIONS_ALERT_SINK, ADMISSIONS_KEY_STORE } from './leads/api/admissions-tokens.js';
import { LeadDisputesController } from './leads/api/lead-disputes.controller.js';
import { LeadsController } from './leads/api/leads.controller.js';

/** Options of the admissions module. */
export interface AdmissionsModuleOptions {
  /** The process's personal-data key store (never the local fake in production). */
  readonly keyStore: PersonalDataKeyStore;
  /** Where the create-then-check alert goes; defaults to the logging sink. */
  readonly alert?: AlertSink;
}

/**
 * The admissions module (Milestone 1 task 23): franchise leads with their
 * consent, the duplicate-lead check and the HQ dispute queue (OPS-02). It
 * uses the API's database clients from DatabaseModule (global).
 */
@Module({})
export class AdmissionsModule {
  static forRoot(options: AdmissionsModuleOptions): DynamicModule {
    return {
      module: AdmissionsModule,
      controllers: [LeadsController, LeadDisputesController],
      providers: [
        { provide: ADMISSIONS_KEY_STORE, useValue: options.keyStore },
        { provide: ADMISSIONS_ALERT_SINK, useValue: options.alert ?? loggingAlertSink() },
      ],
    };
  }
}
