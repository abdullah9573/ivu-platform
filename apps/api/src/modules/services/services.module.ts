import { Module, type DynamicModule } from '@nestjs/common';
import {
  loggingAlertSink,
  type AlertSink,
  type PersonalDataKeyStore,
} from '../../platform/index.js';
import {
  SafeguardingAssignmentsController,
  SafeguardingCasesController,
  SafeguardingDesignationsController,
} from './safeguarding/api/safeguarding-cases.controller.js';
import { ApplicantSafeguardingReportsController } from './safeguarding/api/applicant-safeguarding-reports.controller.js';
import { SafeguardingReportsController } from './safeguarding/api/safeguarding-reports.controller.js';
import {
  MyTicketsController,
  StaffTicketRequestsController,
} from './helpdesk/api/my-tickets.controller.js';
import {
  SensitiveCasesController,
  SupportTicketsController,
} from './helpdesk/api/staff-tickets.controller.js';
import {
  SERVICES_ALERT_SINK,
  SERVICES_APPLICANT_CLIENT_IDS,
  SERVICES_KEY_STORE,
} from './safeguarding/api/safeguarding-tokens.js';

/** Options of the services module. */
export interface ServicesModuleOptions {
  /** The process's personal-data key store (never the local fake in production). */
  readonly keyStore: PersonalDataKeyStore;
  /** Where the unassigned-case alerts go (safeguarding, helpdesk); defaults to the logging sink. */
  readonly alert?: AlertSink;
  /**
   * The client IDs applicants sign in through (AUTH_REGISTRATION_CLIENT_IDS):
   * only they may use the applicant's report and new-ticket routes (Decisions 13).
   */
  readonly applicantClientIds: readonly string[];
}

/**
 * The services module: the safeguarding report route (Milestone 1 task 45,
 * go-live gate (b); SRS OPS-09, REG-04, CMS-SVC-02) and the helpdesk
 * (Milestone 1 task 55; CMS-SVC-02, NFR-06, OPS-09, REG-06). It uses the
 * API's database clients from DatabaseModule (global).
 */
@Module({})
export class ServicesModule {
  static forRoot(options: ServicesModuleOptions): DynamicModule {
    return {
      module: ServicesModule,
      controllers: [
        SafeguardingReportsController,
        ApplicantSafeguardingReportsController,
        SafeguardingCasesController,
        SafeguardingAssignmentsController,
        SafeguardingDesignationsController,
        StaffTicketRequestsController,
        MyTicketsController,
        SupportTicketsController,
        SensitiveCasesController,
      ],
      providers: [
        { provide: SERVICES_KEY_STORE, useValue: options.keyStore },
        { provide: SERVICES_ALERT_SINK, useValue: options.alert ?? loggingAlertSink() },
        { provide: SERVICES_APPLICANT_CLIENT_IDS, useValue: options.applicantClientIds },
      ],
    };
  }
}
