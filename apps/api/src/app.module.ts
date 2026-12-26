import { Module, type DynamicModule } from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';
import type { DestinationStream } from 'pino';
import { AdmissionsModule, readDepositBillingFacts } from './modules/admissions/index.js';
import {
  FilesModule,
  S3ObjectStorage,
  type ObjectStorage,
  type ObjectWriter,
} from './modules/files/index.js';
import {
  createAccountingExport,
  createPaymentProvider,
  createStatementParser,
  FinanceModule,
} from './modules/finance/index.js';
import { FranchiseModule, createESignatureProvider } from './modules/franchise/index.js';
import { HealthModule } from './modules/health/index.js';
import { IdentityModule } from './modules/identity/index.js';
import { NotificationsModule } from './modules/notifications/index.js';
import { PrivacyModule } from './modules/privacy/index.js';
import { SecurityModule } from './modules/security/index.js';
import { ServicesModule } from './modules/services/index.js';
import { SisModule, isStudent } from './modules/sis/index.js';
import { TenancyModule } from './modules/tenancy/index.js';
import {
  AuthContextCache,
  AuthModule,
  AuthzAuditWriter,
  AuthzModule,
  DatabaseIdentityStore,
  DatabaseModule,
  IdempotencyInterceptor,
  OpenFgaChecker,
  PlatformModule,
  PrincipalRateLimitModule,
  ResponseContractInterceptor,
  TenantRateLimitModule,
  ValkeyCacheStore,
  apiAuthzSettings,
  apiCacheSettings,
  apiDatabaseSettings,
  apiHqDatabaseSettings,
  auditReaderDatabaseSettings,
  createDatabaseClients,
  createPersonalDataKeyStore,
  fixturesAllowed,
  loadCallerAccess,
  type AlertSink,
  type AppConfig,
  type PersonalDataKeyStore,
} from './platform/index.js';

/** Options of the application module beyond the validated configuration. */
export interface AppModuleOptions {
  /**
   * The personal-data key store; defaults to createPersonalDataKeyStore(NODE_ENV).
   * Tests pass the store their fixtures and worker jobs use.
   */
  readonly keyStore?: PersonalDataKeyStore;
  /** Where log lines go; tests capture them (for example: no token in a log). */
  readonly logDestination?: DestinationStream;
  /**
   * Where file objects live; defaults to S3 (or the emulator) from the config
   * (task 6). The server writes its generated letters there too (task 58).
   */
  readonly fileStorage?: ObjectStorage & ObjectWriter;
  /** Where operational alerts of request work go (create-then-check, task 23); defaults to logs. */
  readonly alert?: AlertSink;
  /** The clock that checks invoice and credit-note dates; tests inject one (task 18). */
  readonly financeClock?: () => Date;
}

/** The process-wide parts the modules share: pools, the policy checker, the key store, storage and caches. */
interface AppParts {
  readonly database: ReturnType<typeof createDatabaseClients>;
  readonly hqDatabase: ReturnType<typeof createDatabaseClients>;
  readonly auditReader: ReturnType<typeof createDatabaseClients> | undefined;
  readonly checker: OpenFgaChecker;
  readonly keyStore: PersonalDataKeyStore;
  readonly fileStorage: ObjectStorage & ObjectWriter;
  readonly cache: ValkeyCacheStore;
  readonly contexts: AuthContextCache;
  readonly rateLimits: {
    readonly counters: ValkeyCacheStore;
    readonly principalPerMinute: number;
    readonly tenantPerMinute: number;
  };
}

/** Builds the shared parts once per process, in the order the modules need them. */
function createAppParts(config: AppConfig, options: AppModuleOptions): AppParts {
  // One app_api pool pair per process (D17, D21). The sign-in guard reads
  // account status, the session denylist and the token cut-off through it
  // on every request (03-data-model 4.2, threat model IDN-4).
  const database = createDatabaseClients({
    role: 'app_api',
    writer: apiDatabaseSettings(config),
  });
  // The HQ pool (D3, D17): only routes whose permission is marked
  // requires_global_scope use it, with the guard's authorization (task 14).
  const hqDatabase = createDatabaseClients({
    role: 'app_api_hq',
    writer: apiHqDatabaseSettings(config),
  });
  // The audit read pool (D12, D17; Milestone 1 task 48): only the
  // security auditor's affected-tenant query uses it, on its read-only
  // pool; without the login that route answers 503.
  const auditReaderSettings = auditReaderDatabaseSettings(config);
  const auditReader =
    auditReaderSettings === undefined
      ? undefined
      : createDatabaseClients({ role: 'app_audit_reader', writer: auditReaderSettings });
  // The policy guard (task 13, SEC-02): OpenFGA with the API's own client
  // (role `reader`, Milestone 1 task 5) and the pinned model, and the
  // caller context from the signed Valkey cache.
  const authz = apiAuthzSettings(config);
  const checker = new OpenFgaChecker(
    {
      apiUrl: authz.apiUrl,
      storeId: authz.storeId,
      authorizationModelId: authz.authorizationModelId,
      credentials: authz.credentials,
      timeoutMs: authz.timeoutMs,
    },
    authz.listObjectsMaxResults,
  );
  // One key store for the process: identity's personal data, finance's
  // bill-to copies, franchise applications and leads (D14; never the local
  // fake in production).
  const keyStore = options.keyStore ?? createPersonalDataKeyStore(config.NODE_ENV);
  // Uploads and checked downloads (Milestone 1 task 6); the finance module
  // reads provider statement files from the same storage (task 32).
  const fileStorage =
    options.fileStorage ??
    new S3ObjectStorage({
      bucket: config.FILES_BUCKET,
      region: config.AWS_REGION,
      ...(config.AWS_ENDPOINT_URL === undefined ? {} : { endpoint: config.AWS_ENDPOINT_URL }),
    });
  const cache = new ValkeyCacheStore(apiCacheSettings(config));
  const contexts = new AuthContextCache({
    cache,
    load: (personId) => loadCallerAccess(database.writer, personId),
    signingKey: authz.contextSigningKey,
  });
  // Rate limits (task 14; API-2, API-4, API-7, AUD-7), counted in Valkey.
  const rateLimits = {
    counters: cache,
    principalPerMinute: config.RATE_LIMIT_PRINCIPAL_PER_MINUTE,
    tenantPerMinute: config.RATE_LIMIT_TENANT_PER_MINUTE,
  };
  return {
    database,
    hqDatabase,
    auditReader,
    checker,
    keyStore,
    fileStorage,
    cache,
    contexts,
    rateLimits,
  };
}

/**
 * The platform imports. Global guards run in the order of these imports:
 * sign-in, the per-principal limit (so denial floods are throttled before
 * their audit writes, task 13 review N3), the policy guard, the per-tenant
 * limit (only authorized work counts against a tenant).
 */
function platformImports(config: AppConfig, options: AppModuleOptions, parts: AppParts) {
  const { database, hqDatabase, checker, contexts, cache, rateLimits } = parts;
  return [
    PlatformModule.forRoot(
      config,
      options.logDestination === undefined ? {} : { logDestination: options.logDestination },
    ),
    DatabaseModule.forRoot(database, hqDatabase),
    // Every route needs a valid token unless marked @PublicRoute().
    AuthModule.forRoot(config, { identityStore: new DatabaseIdentityStore(database.writer) }),
    PrincipalRateLimitModule.forRoot(rateLimits),
    // After AuthModule: the policy guard runs on the verified principal,
    // and every route needs an explicit permission rule.
    AuthzModule.forRoot({
      checker,
      contexts,
      audit: new AuthzAuditWriter(database.writer),
      // Never serve on an unreviewed model (FGA-2) or against an OpenFGA
      // that would let the API write (FGA-1, Milestone 1 task 5).
      verifyOnStartup: async () => {
        await checker.verifyPinnedModel();
        await checker.verifyMethodLimits();
      },
      onShutdown: () => cache.close(),
    }),
    TenantRateLimitModule.forRoot(rateLimits),
    HealthModule,
  ];
}

/**
 * The business modules, each with the parts it needs, in two groups so each
 * function stays small as modules are added; the order is the old one.
 */
function moduleImports(config: AppConfig, options: AppModuleOptions, parts: AppParts) {
  return [
    ...identityAndAdmissionsModules(config, options, parts),
    ...recordsAndServicesModules(config, options, parts),
  ];
}

/** Identity, tenancy, files, finance, admissions and franchise. */
function identityAndAdmissionsModules(
  config: AppConfig,
  options: AppModuleOptions,
  parts: AppParts,
) {
  const { keyStore, contexts, fileStorage, cache } = parts;
  return [
    // The key store of this environment: never the local fake in
    // production (Milestone 1 rule; task 14 brings the KMS store).
    IdentityModule.forRoot({
      keyStore,
      selfRegistrationEnabled: config.SELF_REGISTRATION_ENABLED,
      // Applicant-client sign-ins hold the applicant self-scope role (task 37b).
      applicantClientIds: config.AUTH_REGISTRATION_CLIENT_IDS,
      // An accepted invitation shows in the person's scope at once.
      forgetCallerContext: (principal) => contexts.forget(principal),
      // Students hold the student self-scope role (task 28).
      isStudent,
    }),
    // A creator sees the new tenant at once (task 14 review).
    TenancyModule.forRoot({
      forgetCallerContext: (principal) => contexts.forget(principal),
      keyStore,
    }),
    // Uploads and checked downloads (Milestone 1 task 6): presigning only;
    // the API reads file bytes only for a provider statement import (task
    // 32, at most 1 MiB of a checked file).
    FilesModule.forRoot({
      // Only applicants upload their own documents (Decisions 13; task 19).
      applicantClientIds: config.AUTH_REGISTRATION_CLIENT_IDS,
      storage: fileStorage,
      // Identity documents (task 24) need the sensitive KMS key in the
      // upload policy, which comes with the AWS key setup (TODO(M1-14)).
      sensitiveUploads: config.NODE_ENV === 'development' || config.NODE_ENV === 'test',
    }),
    // The ledger read routes and the accounting export of this
    // environment: never the CSV fake in production (task 17); fees,
    // awards, invoices and credit notes (task 18).
    FinanceModule.forRoot({
      accountingExport: createAccountingExport(config),
      // Admissions answers what a deposit invoice may bill (Milestone 2
      // task 5); the shell wires it so finance never imports admissions.
      depositFacts: readDepositBillingFacts,
      keyStore,
      ...(options.financeClock === undefined ? {} : { now: options.financeClock }),
      // Hosted checkout and signed webhooks (task 31): never the fake in
      // production; the webhook limit and refusal counts in Valkey.
      paymentProvider: createPaymentProvider(config),
      counters: cache,
      webhookRatePerMinute: config.PAYMENT_WEBHOOK_RATE_LIMIT_PER_MINUTE,
      // Provider statement reconciliation (task 32): the statement file
      // is read from the same storage; the parser of the configured
      // provider, never the fake's in production.
      fileStorage,
      statementParser: createStatementParser(config),
      ...(options.alert === undefined ? {} : { alert: options.alert }),
    }),
    // Franchise leads, their consent, the duplicate check and the HQ
    // dispute queue (Milestone 1 task 23), with the same key store.
    AdmissionsModule.forRoot({
      keyStore,
      // Only applicants use their own application routes (Decisions 13; task 24).
      applicantClientIds: config.AUTH_REGISTRATION_CLIENT_IDS,
      // Staff downloads of application documents (task 26), off outside
      // development and test until task 12's nosniff header policy
      // (owner approval on PR #113, TODO(M1-12)).
      fileStorage,
      staffDownloads: config.NODE_ENV === 'development' || config.NODE_ENV === 'test',
      // The public website inquiry (task 33); production refuses it
      // until task 12's edge CAPTCHA and rate rule (TODO(M1-12)).
      publicInquiries: config.PUBLIC_INQUIRIES_ENABLED,
      ...(options.alert === undefined ? {} : { alert: options.alert }),
    }),
    // Franchise applications and due diligence (Milestone 1 task 19).
    FranchiseModule.forRoot({
      keyStore,
      applicantClientIds: config.AUTH_REGISTRATION_CLIENT_IDS,
      // Signed agreement evidence: never the fake in production (task 20).
      eSignature: createESignatureProvider(config),
      // HQ approvers' downloads of a case's evidence (task 6b): served
      // to someone other than the uploader only once task 12's nosniff
      // header policy exists (owner decision 2026-12-21, TODO(M1-12)).
      fileStorage,
      reviewerDownloads: config.NODE_ENV === 'development' || config.NODE_ENV === 'test',
    }),
  ];
}

/** Notifications, security, the student record, privacy and services. */
function recordsAndServicesModules(config: AppConfig, options: AppModuleOptions, parts: AppParts) {
  const { keyStore, fileStorage, cache, auditReader } = parts;
  return [
    // The person's own in-app notices and preferences (Milestone 1 task 59).
    NotificationsModule,
    // Incident response (Milestone 1 task 48, TEN-07): the affected-tenant query.
    SecurityModule.forRoot({ auditReader }),
    // Academic structure (Milestone 1 task 22); the catalog routes live in
    // AdmissionsModule above.
    SisModule.forRoot({
      // Enrolment letters (Milestone 1 task 58): the registrar's approval
      // decrypts the student's name, writes the generated letter to the
      // files storage; the public check counts in Valkey.
      letters: { keyStore, fileStorage, counters: cache },
    }),
    // Data-subject requests, legal holds and retention (Milestone 1 task
    // 46), with the same key store (exports decrypt, erasure destroys).
    PrivacyModule.forRoot({
      keyStore,
      fixtureNoticeTexts: fixturesAllowed(config.NODE_ENV),
    }),
    // The safeguarding report route (Milestone 1 task 45, go-live gate
    // (b)), with the same key store (case envelopes and reporter HMACs).
    ServicesModule.forRoot({
      keyStore,
      // Only applicants use the applicant's report routes (Decisions 13).
      applicantClientIds: config.AUTH_REGISTRATION_CLIENT_IDS,
      ...(options.alert === undefined ? {} : { alert: options.alert }),
    }),
  ];
}

@Module({})
export class AppModule {
  static forRoot(config: AppConfig, options: AppModuleOptions = {}): DynamicModule {
    const parts = createAppParts(config, options);
    return {
      module: AppModule,
      imports: [
        ...platformImports(config, options, parts),
        ...moduleImports(config, options, parts),
      ],
      providers: [
        // Registered first, so it checks the body last, after the
        // idempotency interceptor has unwrapped it (task 14, API-5).
        { provide: APP_INTERCEPTOR, useClass: ResponseContractInterceptor },
        // Idempotency keys on routes marked @Idempotent() (SRS §19, D13).
        { provide: APP_INTERCEPTOR, useClass: IdempotencyInterceptor },
      ],
    };
  }
}
