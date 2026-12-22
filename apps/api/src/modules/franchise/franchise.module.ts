import { Module, type DynamicModule } from '@nestjs/common';
import { PERSONAL_DATA_KEY_STORE, type PersonalDataKeyStore } from '../../platform/index.js';
import {
  AgreementsController,
  E_SIGNATURE_PROVIDER,
} from './agreements/api/agreements.controller.js';
import type { ESignatureProvider } from './agreements/domain/e-signature.js';
import { ApplicantApplicationsController } from './applications/api/applicant-applications.controller.js';
import { FRANCHISE_APPLICANT_CLIENT_IDS } from './applications/api/franchise-tokens.js';
import { ReviewApplicationsController } from './applications/api/review-applications.controller.js';

/** Options of the franchise module. */
export interface FranchiseModuleOptions {
  /** The personal-data key store: owners' names are encrypted under each application's key (D14). */
  readonly keyStore: PersonalDataKeyStore;
  /**
   * The client IDs applicants sign in through (AUTH_REGISTRATION_CLIENT_IDS):
   * only they may use the applicant routes (milestone Decisions 13).
   */
  readonly applicantClientIds: readonly string[];
  /** The signed-evidence provider of this environment (createESignatureProvider(), task 20). */
  readonly eSignature: ESignatureProvider;
}

/**
 * The franchise module (data model 2.4): since Milestone 1 task 19, franchise
 * applications and due diligence; since task 20, agreements, franchise
 * types and territory rights. It uses the API's database clients from
 * DatabaseModule (global).
 */
@Module({})
export class FranchiseModule {
  static forRoot(options: FranchiseModuleOptions): DynamicModule {
    return {
      module: FranchiseModule,
      controllers: [
        ApplicantApplicationsController,
        ReviewApplicationsController,
        AgreementsController,
      ],
      providers: [
        { provide: PERSONAL_DATA_KEY_STORE, useValue: options.keyStore },
        { provide: FRANCHISE_APPLICANT_CLIENT_IDS, useValue: options.applicantClientIds },
        { provide: E_SIGNATURE_PROVIDER, useValue: options.eSignature },
      ],
    };
  }
}
