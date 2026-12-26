import { Module, type DynamicModule } from '@nestjs/common';
import type { PersonalDataKeyStore } from '../../platform/index.js';
import { LegalHoldsController } from './legal-holds/api/legal-holds.controller.js';
import {
  PRIVACY_NOTICE_TEXTS,
  PublicNoticesController,
} from './notices/api/public-notices.controller.js';
import { PrivacyRequestsController } from './requests/api/privacy-requests.controller.js';
import { PRIVACY_KEY_STORE } from './requests/api/privacy-tokens.js';
import { SelfPrivacyRequestsController } from './requests/api/self-privacy-requests.controller.js';
import { RetentionRulesController } from './retention/api/retention-rules.controller.js';

/** Options of the privacy module. */
export interface PrivacyModuleOptions {
  /** The process's personal-data key store (never the local fake in production). */
  readonly keyStore: PersonalDataKeyStore;
  /** True only in development and test: the fixture placeholder notice texts are served too. */
  readonly fixtureNoticeTexts: boolean;
}

/**
 * The privacy module beyond consent (Milestone 1 task 46, go-live gate (c);
 * SRS SEC-08, TEN-06): data-subject requests with their exports and
 * erasures, legal holds and the retention schedule. It uses the API's
 * database clients from DatabaseModule (global).
 */
@Module({})
export class PrivacyModule {
  static forRoot(options: PrivacyModuleOptions): DynamicModule {
    return {
      module: PrivacyModule,
      controllers: [
        SelfPrivacyRequestsController,
        PrivacyRequestsController,
        LegalHoldsController,
        RetentionRulesController,
        PublicNoticesController,
      ],
      providers: [
        { provide: PRIVACY_KEY_STORE, useValue: options.keyStore },
        { provide: PRIVACY_NOTICE_TEXTS, useValue: { fixtures: options.fixtureNoticeTexts } },
      ],
    };
  }
}
