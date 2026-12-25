import { Module, type DynamicModule } from '@nestjs/common';
import { PERSONAL_DATA_KEY_STORE, type PersonalDataKeyStore } from '../../platform/index.js';
import type { ObjectStorage } from '../files/index.js';
import {
  AgreementsController,
  E_SIGNATURE_PROVIDER,
} from './agreements/api/agreements.controller.js';
import type { ESignatureProvider } from './agreements/domain/e-signature.js';
import { ApplicantApplicationsController } from './applications/api/applicant-applications.controller.js';
import { FRANCHISE_APPLICANT_CLIENT_IDS } from './applications/api/franchise-tokens.js';
import { ReviewApplicationsController } from './applications/api/review-applications.controller.js';
import {
  CaseEvidenceController,
  FRANCHISE_FILE_STORAGE,
  FRANCHISE_REVIEWER_DOWNLOADS,
} from './case-evidence/api/case-evidence.controller.js';
import { FranchiseDashboardController } from './dashboard/api/dashboard.controller.js';
import { ExitCaseController } from './exit/api/exit.controller.js';
import { FranchiseEndingController } from './onboarding/api/franchise-ending.controller.js';
import { FranchiseLifecycleController } from './onboarding/api/franchise-lifecycle.controller.js';
import {
  DOMAIN_VERIFIER,
  OnboardingController,
  StaffChecksController,
} from './onboarding/api/onboarding.controller.js';
import type { DomainVerifier } from './onboarding/domain/domain-verifier.js';
import { DnsDomainVerifier } from './onboarding/infrastructure/dns-domain-verifier.js';
import { FranchiseRenewalController } from './renewal/api/franchise-renewal.controller.js';
import { RenewalController } from './renewal/api/renewal.controller.js';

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
  /**
   * The TXT lookups of domain verification (task 21); DNS unless a test
   * passes its own answers.
   */
  readonly domainVerifier?: DomainVerifier;
  /**
   * The API's file storage: HQ approvers' evidence downloads are presigned
   * for it (task 6b).
   */
  readonly fileStorage: ObjectStorage;
  /**
   * Whether those downloads are served: only where the nosniff header
   * policy of task 12 is in place (TODO(M1-12)); development and test until
   * then. Defaults to false (fail closed).
   */
  readonly reviewerDownloads?: boolean;
}

/**
 * The franchise module (data model 2.4): since Milestone 1 task 19, franchise
 * applications and due diligence; since task 20, agreements, franchise
 * types and territory rights; since task 21, onboarding, staff checks, the
 * funded teach-out plan and the lifecycle routes; since task 6b, HQ
 * approvers' downloads of a case's evidence; since task 50, renewal
 * reminders, remediation and the renewal decision; since task 34, the
 * franchise dashboard; since task 51, the exit case and the exit step. It
 * uses the API's database clients from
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
        OnboardingController,
        StaffChecksController,
        FranchiseLifecycleController,
        FranchiseEndingController,
        CaseEvidenceController,
        ExitCaseController,
        FranchiseDashboardController,
        RenewalController,
        FranchiseRenewalController,
      ],
      providers: [
        { provide: PERSONAL_DATA_KEY_STORE, useValue: options.keyStore },
        { provide: FRANCHISE_APPLICANT_CLIENT_IDS, useValue: options.applicantClientIds },
        { provide: E_SIGNATURE_PROVIDER, useValue: options.eSignature },
        { provide: FRANCHISE_FILE_STORAGE, useValue: options.fileStorage },
        { provide: FRANCHISE_REVIEWER_DOWNLOADS, useValue: options.reviewerDownloads === true },
        {
          provide: DOMAIN_VERIFIER,
          useValue: options.domainVerifier ?? new DnsDomainVerifier(),
        },
      ],
    };
  }
}
