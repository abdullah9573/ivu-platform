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
import { InquiriesController } from './leads/api/inquiries.controller.js';
import type { ObjectStorage } from '../files/index.js';
import { DuplicatePersonsController } from './duplicate-persons/api/duplicate-persons.controller.js';
import { LinkReleasesController } from './duplicate-persons/api/link-releases.controller.js';
import {
  HqEligibilityController,
  TenantEligibilityController,
} from './eligibility/api/eligibility.controller.js';
import {
  HqCreditTransfersController,
  TenantCreditTransfersController,
} from './equivalence/api/equivalence.controller.js';
import {
  ADMISSIONS_ALERT_SINK,
  ADMISSIONS_APPLICANT_CLIENT_IDS,
  ADMISSIONS_FILE_STORAGE,
  ADMISSIONS_STAFF_DOWNLOADS,
  ADMISSIONS_PUBLIC_INQUIRIES,
  ADMISSIONS_KEY_STORE,
} from './leads/api/admissions-tokens.js';
import { LeadDailyCapController } from './leads/api/lead-daily-cap.controller.js';
import { LeadDisputesController } from './leads/api/lead-disputes.controller.js';
import { LeadsController } from './leads/api/leads.controller.js';
import {
  HqAppealsController,
  HqConditionWaiversController,
} from './offers/api/hq-offers.controller.js';
import {
  ApplicantOffersController,
  TenantOffersController,
} from './offers/api/offers.controller.js';

/** Options of the admissions module. */
export interface AdmissionsModuleOptions {
  /**
   * Whether the public website inquiry route is open (PUBLIC_INQUIRIES_ENABLED,
   * Milestone 1 task 33); closed unless true, refused in production until
   * task 12's edge CAPTCHA and rate rule (TODO(M1-12)).
   */
  readonly publicInquiries?: boolean;
  /** The process's personal-data key store (never the local fake in production). */
  readonly keyStore: PersonalDataKeyStore;
  /** Where the create-then-check alert goes; defaults to the logging sink. */
  readonly alert?: AlertSink;
  /**
   * The client IDs applicants sign in through (AUTH_REGISTRATION_CLIENT_IDS):
   * only they may use the applicant's application routes (Decisions 13, task 24).
   */
  readonly applicantClientIds: readonly string[];
  /**
   * The files storage (the files module's), from which staff downloads of
   * application documents are presigned (task 26).
   */
  readonly fileStorage: ObjectStorage;
  /**
   * Whether staff document downloads (task 26) are served: only where task
   * 12's nosniff header policy is in place (owner approval on PR #113,
   * TODO(M1-12)); development and test until then. Defaults to false.
   */
  readonly staffDownloads?: boolean;
}

/**
 * The admissions module: franchise leads with their consent, the
 * duplicate-lead check and the HQ dispute queue (Milestone 1 task 23,
 * OPS-02) with HQ's per-tenant daily lead limit (task 23b), the tenants' catalog entries with the public program catalog
 * (Milestone 1 task 22, CMS-ADM-01), and applications with their documents
 * (Milestone 1 task 24, CMS-ADM-02), and the HQ queue of duplicate
 * persons found at submission (Milestone 1 task 25), and eligibility decisions
 * with identity confirmations (Milestone 1 task 26), and the equivalence and
 * transfer-credit workflow (Milestone 1 task 56). It uses the API's database clients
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
        LeadDailyCapController,
        CatalogEntriesController,
        PublicCatalogController,
        InquiriesController,
        ApplicantApplicationsController,
        TenantApplicationsController,
        ApplicationReassignmentController,
        DuplicatePersonsController,
        LinkReleasesController,
        TenantEligibilityController,
        HqEligibilityController,
        TenantOffersController,
        ApplicantOffersController,
        HqAppealsController,
        HqConditionWaiversController,
        TenantCreditTransfersController,
        HqCreditTransfersController,
      ],
      providers: [
        { provide: ADMISSIONS_KEY_STORE, useValue: options.keyStore },
        { provide: ADMISSIONS_ALERT_SINK, useValue: options.alert ?? loggingAlertSink() },
        { provide: ADMISSIONS_APPLICANT_CLIENT_IDS, useValue: options.applicantClientIds },
        { provide: ADMISSIONS_FILE_STORAGE, useValue: options.fileStorage },
        { provide: ADMISSIONS_STAFF_DOWNLOADS, useValue: options.staffDownloads === true },
        { provide: ADMISSIONS_PUBLIC_INQUIRIES, useValue: options.publicInquiries === true },
      ],
    };
  }
}
