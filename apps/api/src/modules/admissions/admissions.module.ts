import { Module, type DynamicModule } from '@nestjs/common';
import {
  loggingAlertSink,
  type AlertSink,
  type PersonalDataKeyStore,
} from '../../platform/index.js';
import { ApplicantApplicationsController } from './applications/api/applicant-applications.controller.js';
import {
  ApplicationReassignmentController,
  TenantApplicationsController,
} from './applications/api/staff-applications.controller.js';
import { CatalogEntriesController } from './catalog/api/catalog-entries.controller.js';
import { PublicCatalogController } from './catalog/api/public-catalog.controller.js';
import { DuplicatePersonsController } from './duplicate-persons/api/duplicate-persons.controller.js';
import {
  ADMISSIONS_ALERT_SINK,
  ADMISSIONS_APPLICANT_CLIENT_IDS,
  ADMISSIONS_KEY_STORE,
} from './leads/api/admissions-tokens.js';
import { LeadDisputesController } from './leads/api/lead-disputes.controller.js';
import { LeadsController } from './leads/api/leads.controller.js';

/** Options of the admissions module. */
export interface AdmissionsModuleOptions {
  /** The process's personal-data key store (never the local fake in production). */
  readonly keyStore: PersonalDataKeyStore;
  /** Where the create-then-check alert goes; defaults to the logging sink. */
  readonly alert?: AlertSink;
  /**
   * The client IDs applicants sign in through (AUTH_REGISTRATION_CLIENT_IDS):
   * only they may use the applicant's application routes (Decisions 13, task 24).
   */
  readonly applicantClientIds: readonly string[];
}

/**
 * The admissions module: franchise leads with their consent, the
 * duplicate-lead check and the HQ dispute queue (Milestone 1 task 23,
 * OPS-02), the tenants' catalog entries with the public program catalog
 * (Milestone 1 task 22, CMS-ADM-01), and applications with their documents
 * (Milestone 1 task 24, CMS-ADM-02), and the HQ queue of duplicate
 * persons found at submission (Milestone 1 task 25). It uses the API's database clients
 * from DatabaseModule (global).
 */
@Module({})
export class AdmissionsModule {
  static forRoot(options: AdmissionsModuleOptions): DynamicModule {
    return {
      module: AdmissionsModule,
      controllers: [
        LeadsController,
        LeadDisputesController,
        CatalogEntriesController,
        PublicCatalogController,
        ApplicantApplicationsController,
        TenantApplicationsController,
        ApplicationReassignmentController,
        DuplicatePersonsController,
      ],
      providers: [
        { provide: ADMISSIONS_KEY_STORE, useValue: options.keyStore },
        { provide: ADMISSIONS_ALERT_SINK, useValue: options.alert ?? loggingAlertSink() },
        { provide: ADMISSIONS_APPLICANT_CLIENT_IDS, useValue: options.applicantClientIds },
      ],
    };
  }
}
