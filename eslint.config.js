// Shared ESLint configuration for the whole monorepo (flat config).
import js from '@eslint/js';
import boundaries from 'eslint-plugin-boundaries';
import prettier from 'eslint-config-prettier';
import globals from 'globals';
import tseslint from 'typescript-eslint';

// A follow-up marker in a comment must name the task that resolves it, as
// TODO(M0-8) or FIXME(SEC-01), so no follow-up is left without an owner
// (AGENTS.md section 6, code comments). The triple-X marker is always reported.
const FOLLOW_UP_MARKER = /\b(TODO|FIXME|XXX)\b(\([A-Z][A-Z0-9]*-\d+[a-z]?\))?/g;

/** ESLint rule `ivu/todo-needs-task`: reports follow-up markers without a task id. */
const todoNeedsTask = {
  meta: {
    type: 'suggestion',
    docs: { description: 'Require a task id on every follow-up marker in a comment.' },
    schema: [],
    messages: {
      bare: 'Write "{{marker}}" as TODO(<task-id>): ... or FIXME(<task-id>): ..., with a task id such as M0-8 (AGENTS.md section 6).',
    },
  },
  create(context) {
    return {
      Program() {
        for (const comment of context.sourceCode.getAllComments()) {
          for (const match of comment.value.matchAll(FOLLOW_UP_MARKER)) {
            if (match[1] !== 'XXX' && match[2]) continue;
            context.report({ loc: comment.loc, messageId: 'bare', data: { marker: match[1] } });
          }
        }
      },
    };
  },
};

// Tenant context (database design D21, threat model PG-3): only
// platform/db/context/transaction-context.ts may set or reset an `app.*`
// setting, build `SET LOCAL` / `SET SESSION` or call `set_config`;
// everything else uses withTransactionContext(). Tests are exempt so they
// can feed the helper hostile input. This lint is a hint, not a wall: code
// can still assemble the text in ways it cannot see, so the task 8 policies
// must fail closed when a setting is unset or empty.
const TENANT_CONTEXT_SELECTORS = [
  {
    selector:
      'Literal[value=/\\b(?:set|reset)\\b[\\s\\S]*\\bapp\\.|set_config|\\bset\\s+(?:local|session)\\b/i]',
    message: 'Set the tenant context only through withTransactionContext() in platform/db (D21).',
  },
  {
    selector:
      'TemplateElement[value.raw=/\\b(?:set|reset)\\b[\\s\\S]*\\bapp\\.|set_config|\\bset\\s+(?:local|session)\\b/i]',
    message: 'Set the tenant context only through withTransactionContext() in platform/db (D21).',
  },
  {
    // Dynamic imports would slip past the import boundaries below and
    // the global-scope rule (PR #17 security review).
    selector: 'ImportExpression[source.value=/(?:^|\\/)global-scope(?:\\.js)?$/]',
    message:
      'No dynamic import of global-scope.js: only platform/authz mints all-tenant scope (D3).',
  },
  {
    // A computed module path (a template, a variable, any expression)
    // hides what it loads from every import rule (global-scope,
    // testing/, the audit fakes), so dynamic imports take a plain
    // string only (reviews R4-SN1, R5-N3, R5-S1).
    selector: "ImportExpression:not([source.type='Literal'])",
    message: 'Dynamic imports take a plain string path, so the import rules can check them.',
  },
  {
    // The local audit fakes: no dynamic import either (review R3-7).
    selector: 'ImportExpression[source.value=/(?:^|\\/)(?:audit\\/)?development\\//]',
    message:
      'No dynamic import of platform/audit/development: the fakes run only in the development worker.',
  },
  {
    selector: 'ImportExpression[source.value=/(?:^|\\/)testing\\//]',
    message: 'No dynamic import of a testing/ helper: test helpers are for tests only.',
  },
  {
    // `SET ${x}app.tenant_ids`: the keyword and the setting in different parts.
    selector:
      'TemplateLiteral:has(TemplateElement[value.raw=/\\b(?:set|reset)\\b/i]):has(TemplateElement[value.raw=/^\\s*app\\./i])',
    message: 'Set the tenant context only through withTransactionContext() in platform/db (D21).',
  },
];

// Authorization (Milestone 0 task 13; threat model FGA-1, FGA-4, VK-3):
// only platform/authz/openfga/ talks to OpenFGA (the pinned model, the
// server-built query context, the per-process key), and only
// platform/cache/cache-keys.ts builds cache keys (every key carries the
// verified principal; the cache methods take only its branded CacheKey).
// Tests and testing/ helpers are exempt.
const AUTHZ_SELECTORS = [
  {
    selector: "ImportDeclaration[importKind!='type'][source.value=/^@openfga\\/sdk(?:\\/|$)/]",
    message: 'Only platform/authz/openfga talks to OpenFGA (FGA-1, FGA-4); use the policy guard.',
  },
  {
    selector: 'ImportExpression[source.value=/^@openfga\\/sdk(?:\\/|$)/]',
    message: 'Only platform/authz/openfga talks to OpenFGA (FGA-1, FGA-4); use the policy guard.',
  },
  {
    selector: 'Literal[value=/^ivu:/]',
    message: 'Build cache keys only with platform/cache/cache-keys.ts (VK-3); no raw keys.',
  },
  {
    selector: 'TemplateLiteral > TemplateElement:first-child[value.raw=/^ivu:/]',
    message: 'Build cache keys only with platform/cache/cache-keys.ts (VK-3); no raw keys.',
  },
];

/** Files allowed to break one of the AUTHZ_SELECTORS rules, each for its own reason. */
const AUTHZ_EXEMPT_FILES = [
  'apps/api/src/platform/authz/openfga/openfga-clients.ts',
  'apps/api/src/platform/cache/cache-keys.ts',
  'apps/api/src/**/testing/**',
];

// Size limits (owner decision 2026-12-24, AGENTS.md section 6): a source
// file stays under 400 lines and a function under 60, not counting blank
// lines and comments, so each file holds one responsibility. Tests,
// testing/ helpers and generated files are exempt.
const SIZE_LIMIT_FILES = ['apps/*/src/**/*.{ts,tsx,js,mjs}', 'packages/*/src/**/*.{ts,tsx,js,mjs}'];

/** Files the size limits never apply to: tests, test helpers and generated code. */
const SIZE_LIMIT_EXEMPT = [
  '**/*.spec.{ts,tsx}',
  '**/*.test.{ts,tsx,mjs}',
  '**/testing/**',
  '**/generated/**',
  '**/*.generated.*',
];

// TODO(SIZE-1): data-only manifests (the reviewed RLS manifest, the
// reference-data table list, the contracts barrel, preview and sample data)
// are over 400 lines because they list data, not logic. Each is split by
// its own owner in a separate change and then removed from this list.
const SIZE_DATA_MANIFESTS = [
  'apps/api/src/platform/db/checks/rls-manifest.ts',
  'apps/api/src/platform/refdata/refdata-tables.ts',
  'apps/web/src/features/later-phase/samples.ts',
  'apps/web/src/mocks/catalog-data.ts',
  'apps/web/src/mocks/fixtures.ts',
  'apps/web/src/mocks/franchise-data.ts',
  'apps/web/src/mocks/portal-data.ts',
  'apps/web/src/mocks/student-data.ts',
  'packages/contracts/src/index.ts',
];

// TODO(SIZE-1): files that were over 400 lines when the limit came in. Split
// each by responsibility and remove it from this list; never add a file
// (scripts/ci/size-limit-lists.test.js fails when a list grows).
const OVERSIZED_FILES = [
  'apps/api/src/modules/admissions/applications/application/applications.ts',
  'apps/api/src/modules/admissions/catalog/application/public-catalog.ts',
  'apps/api/src/modules/admissions/eligibility/application/eligibility.ts',
  'apps/api/src/modules/admissions/equivalence/application/equivalence.ts',
  'apps/api/src/modules/admissions/leads/application/leads.ts',
  'apps/api/src/modules/admissions/offers/api/offers.controller.ts',
  'apps/api/src/modules/admissions/offers/application/offers.ts',
  'apps/api/src/modules/files/files/application/file-uploads.ts',
  'apps/api/src/modules/finance/invoices/application/invoices.ts',
  'apps/api/src/modules/finance/payments/application/webhooks.ts',
  'apps/api/src/modules/finance/reconciliation/api/reconciliation.controller.ts',
  'apps/api/src/modules/finance/reconciliation/application/runs.ts',
  'apps/api/src/modules/finance/reconciliation/application/statements.ts',
  'apps/api/src/modules/finance/refunds/application/refunds.ts',
  'apps/api/src/modules/finance/reports/application/report-exports.ts',
  'apps/api/src/modules/finance/reports/application/reports.ts',
  'apps/api/src/modules/franchise/agreements/application/agreements.ts',
  'apps/api/src/modules/franchise/agreements/infrastructure/agreement-store.ts',
  'apps/api/src/modules/franchise/applications/application/applicant-applications.ts',
  'apps/api/src/modules/franchise/applications/infrastructure/application-store.ts',
  'apps/api/src/modules/franchise/onboarding/api/franchise-lifecycle.controller.ts',
  'apps/api/src/modules/franchise/onboarding/application/onboarding.ts',
  'apps/api/src/modules/franchise/renewal/application/renewal.ts',
  'apps/api/src/modules/privacy/requests/api/privacy-requests.controller.ts',
  'apps/api/src/modules/privacy/requests/application/erasure.ts',
  'apps/api/src/modules/privacy/requests/application/exports.ts',
  'apps/api/src/modules/services/helpdesk/application/helpdesk.ts',
  'apps/api/src/modules/services/safeguarding/application/safeguarding.ts',
  'apps/api/src/modules/sis/academic-structure/api/academic-structure.controller.ts',
  'apps/api/src/modules/sis/academic-structure/application/academic-structure.ts',
  'apps/api/src/modules/sis/course-registration/application/course-registration.ts',
  'apps/api/src/modules/sis/letters/application/letters.ts',
  'apps/api/src/modules/tenancy/offboarding/api/offboarding.controller.ts',
  'apps/api/src/modules/tenancy/offboarding/application/offboarding.ts',
  'apps/api/src/platform/audit/sealing/sealer.ts',
  'apps/api/src/platform/audit/sealing/verifier.ts',
  'apps/api/src/platform/authz/openfga/openfga-clients.ts',
  'apps/api/src/platform/config/config.ts',
  'apps/api/src/platform/db/checks/database-checks.ts',
  'apps/api/src/platform/refdata/refdata-files.ts',
  'apps/api/src/platform/refdata/refdata-rows.ts',
  'apps/api/src/platform/refdata/refdata-schemas.ts',
  'apps/web/src/features/applicant/ApplyPage.tsx',
  'apps/web/src/features/auth/portals.ts',
  'apps/web/src/features/franchise/ApplicationDetailPage.tsx',
  'apps/web/src/features/hq/PeoplePages.tsx',
  'apps/web/src/features/portals/ResourcePage.tsx',
  'apps/web/src/features/public/HomePage.tsx',
  'apps/web/src/features/student/EnrolmentPage.tsx',
  'apps/web/src/features/student/StudentPages.tsx',
  'apps/web/src/lib/api.ts',
  'apps/web/src/mocks/applicant.ts',
];

// TODO(SIZE-1): files that had a function over 60 lines when the limit came
// in. Split those functions and remove the file from this list; never add one.
const LONG_FUNCTION_FILES = [
  'apps/api/src/app.module.ts',
  'apps/api/src/modules/admissions/admissions-jobs.ts',
  'apps/api/src/modules/admissions/applications/application/applications.ts',
  'apps/api/src/modules/admissions/catalog/application/catalog-entries.ts',
  'apps/api/src/modules/admissions/catalog/application/public-catalog.ts',
  'apps/api/src/modules/admissions/eligibility/application/eligibility.ts',
  'apps/api/src/modules/admissions/equivalence/application/equivalence.ts',
  'apps/api/src/modules/admissions/leads/application/lead-daily-cap.ts',
  'apps/api/src/modules/admissions/leads/application/leads.ts',
  'apps/api/src/modules/admissions/offers/application/offers.ts',
  'apps/api/src/modules/compliance/enrollment-gate/application/enrollment-gate.ts',
  'apps/api/src/modules/files/files/application/file-uploads.ts',
  'apps/api/src/modules/finance/fees/application/fee-schedules.ts',
  'apps/api/src/modules/finance/invoices/application/book-statement.ts',
  'apps/api/src/modules/finance/invoices/application/credit-notes.ts',
  'apps/api/src/modules/finance/invoices/application/invoices.ts',
  'apps/api/src/modules/finance/payments/application/checkout.ts',
  'apps/api/src/modules/finance/payments/application/webhooks.ts',
  'apps/api/src/modules/finance/reconciliation/application/adjustments.ts',
  'apps/api/src/modules/finance/reconciliation/application/runs.ts',
  'apps/api/src/modules/finance/reconciliation/application/statements.ts',
  'apps/api/src/modules/finance/reconciliation/domain/matching.ts',
  'apps/api/src/modules/finance/reconciliation/infrastructure/fake-statement-parser.ts',
  'apps/api/src/modules/finance/refunds/application/refunds.ts',
  'apps/api/src/modules/finance/reports/application/report-exports.ts',
  'apps/api/src/modules/finance/reports/application/reports.ts',
  'apps/api/src/modules/franchise/agreements/application/agreements.ts',
  'apps/api/src/modules/franchise/applications/application/applicant-applications.ts',
  'apps/api/src/modules/franchise/applications/application/review-applications.ts',
  'apps/api/src/modules/franchise/dashboard/application/dashboard.ts',
  'apps/api/src/modules/franchise/onboarding/application/onboarding.ts',
  'apps/api/src/modules/franchise/onboarding/application/staff-checks.ts',
  'apps/api/src/modules/franchise/renewal/application/renewal.ts',
  'apps/api/src/modules/identity/me/application/me.ts',
  'apps/api/src/modules/identity/profile/application/emergency-contact.ts',
  'apps/api/src/modules/notifications/deliveries/application/email-delivery-job.ts',
  'apps/api/src/modules/notifications/in-app/infrastructure/notice-planning.ts',
  'apps/api/src/modules/privacy/requests/application/erasure.ts',
  'apps/api/src/modules/privacy/requests/application/exports.ts',
  'apps/api/src/modules/privacy/requests/domain/export-package.ts',
  'apps/api/src/modules/privacy/retention/application/retention.ts',
  'apps/api/src/modules/security/incidents/application/affected-tenants.ts',
  'apps/api/src/modules/services/helpdesk/application/helpdesk.ts',
  'apps/api/src/modules/services/safeguarding/application/safeguarding.ts',
  'apps/api/src/modules/sis/letters/application/letters.ts',
  'apps/api/src/modules/sis/student-record/application/student-record.ts',
  'apps/api/src/modules/sis/students/application/student-records.ts',
  'apps/api/src/modules/tenancy/offboarding/application/offboarding.ts',
  'apps/api/src/platform/audit/sealing/sealer.ts',
  'apps/api/src/platform/audit/sealing/verifier.ts',
  'apps/api/src/platform/audit/writer/audit-writer.ts',
  'apps/api/src/platform/auth/access-token-verifier.ts',
  'apps/api/src/platform/auth/auth.guard.ts',
  'apps/api/src/platform/auth/identity-jobs/finish-offboarding-cli.ts',
  'apps/api/src/platform/auth/identity-jobs/identity-job-handlers.ts',
  'apps/api/src/platform/authz/caller-access.ts',
  'apps/api/src/platform/authz/guard/policy.guard.ts',
  'apps/api/src/platform/authz/guard/route-rules.ts',
  'apps/api/src/platform/authz/openfga/openfga-clients.ts',
  'apps/api/src/platform/authz/sync/authz-sync-jobs.ts',
  'apps/api/src/platform/authz/sync/authz-tuple-sync.ts',
  'apps/api/src/platform/config/config.ts',
  'apps/api/src/platform/db/checks/database-checks.ts',
  'apps/api/src/platform/db/migrations/cli.ts',
  'apps/api/src/platform/db/migrations/migration-safety.ts',
  'apps/api/src/platform/db/migrations/runner.ts',
  'apps/api/src/platform/db/sql/sql-text.ts',
  'apps/api/src/platform/http/openapi.ts',
  'apps/api/src/platform/idempotency/idempotency.ts',
  'apps/api/src/platform/jobs/domain-event-consumer.ts',
  'apps/api/src/platform/jobs/tenant-job-queue.ts',
  'apps/api/src/platform/outbox/relay/outbox-relay.ts',
  'apps/api/src/platform/refdata/cli.ts',
  'apps/api/src/platform/refdata/refdata-files.ts',
  'apps/api/src/platform/refdata/refdata-rows.ts',
  'apps/api/src/platform/refdata/refdata-sync.ts',
  'apps/api/src/platform/worker/worker-runtime.ts',
  'apps/api/src/platform/worker/worker.module.ts',
  'apps/web/src/features/applicant/AppealPage.tsx',
  'apps/web/src/features/applicant/ApplyPage.tsx',
  'apps/web/src/features/applicant/OfferPage.tsx',
  'apps/web/src/features/applicant/RegisterPage.tsx',
  'apps/web/src/features/auth/AuthContext.tsx',
  'apps/web/src/features/auth/PreviewLoginPage.tsx',
  'apps/web/src/features/auth/oidc.ts',
  'apps/web/src/features/classroom/ExamPage.tsx',
  'apps/web/src/features/classroom/LiveClassPage.tsx',
  'apps/web/src/features/franchise/ApplicationDetailPage.tsx',
  'apps/web/src/features/franchise/CompliancePage.tsx',
  'apps/web/src/features/franchise/DashboardPage.tsx',
  'apps/web/src/features/franchise/LeadsPage.tsx',
  'apps/web/src/features/franchise/StaffPage.tsx',
  'apps/web/src/features/hq/AdmissionsPages.tsx',
  'apps/web/src/features/hq/ApprovalQueue.tsx',
  'apps/web/src/features/hq/CatalogPage.tsx',
  'apps/web/src/features/hq/FinancePages.tsx',
  'apps/web/src/features/hq/FranchiseApplicationsPage.tsx',
  'apps/web/src/features/hq/LaterPhasePages.tsx',
  'apps/web/src/features/hq/NetworkOverview.tsx',
  'apps/web/src/features/hq/PeoplePages.tsx',
  'apps/web/src/features/portals/PortalPages.tsx',
  'apps/web/src/features/portals/ResourcePage.tsx',
  'apps/web/src/features/portals/TerritoriesPage.tsx',
  'apps/web/src/features/public/ClassroomPreview.tsx',
  'apps/web/src/features/public/HomePage.tsx',
  'apps/web/src/features/public/PublicPages.tsx',
  'apps/web/src/features/public/catalog/EnquiryPage.tsx',
  'apps/web/src/features/public/catalog/ProgrammeDetailPage.tsx',
  'apps/web/src/features/public/catalog/ProgrammesPage.tsx',
  'apps/web/src/features/staff/AppealDetailPage.tsx',
  'apps/web/src/features/staff/FinanceOfficePage.tsx',
  'apps/web/src/features/staff/ModerationDetailPage.tsx',
  'apps/web/src/features/staff/ModerationQueuePage.tsx',
  'apps/web/src/features/staff/ReleasePage.tsx',
  'apps/web/src/features/staff/StudentRecordPage.tsx',
  'apps/web/src/features/student/CourseDetailPage.tsx',
  'apps/web/src/features/student/EnrolmentPage.tsx',
  'apps/web/src/features/student/InvoicePage.tsx',
  'apps/web/src/features/student/LessonPage.tsx',
  'apps/web/src/features/student/MonthView.tsx',
  'apps/web/src/features/student/NotificationsPage.tsx',
  'apps/web/src/features/student/PayPanel.tsx',
  'apps/web/src/features/student/PaymentReturnPage.tsx',
  'apps/web/src/features/student/ProfilePage.tsx',
  'apps/web/src/features/student/ProgramPage.tsx',
  'apps/web/src/features/student/RequestsPage.tsx',
  'apps/web/src/features/student/StudentPages.tsx',
  'apps/web/src/features/student/SubmitWorkDialog.tsx',
  'apps/web/src/layouts/AppShell.tsx',
  'apps/web/src/layouts/PublicLayout.tsx',
  'apps/web/src/layouts/TextSizeMenu.tsx',
  'apps/web/src/mocks/applicant.ts',
  'apps/web/src/mocks/franchise-server.ts',
  'apps/web/src/mocks/student-data.ts',
];

export default tseslint.config(
  {
    ignores: [
      '**/dist/**',
      '**/coverage/**',
      '**/.turbo/**',
      '**/node_modules/**',
      '**/.next/**',
      '**/next-env.d.ts',
      'Design/**',
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    // Browser code gets only the browser globals, set below.
    ignores: ['apps/web/src/**'],
    languageOptions: {
      globals: { ...globals.node },
    },
  },
  {
    // The web app runs in the browser (and on the Next.js server, which has the Node globals).
    files: ['apps/web/src/**/*.{ts,tsx}'],
    languageOptions: {
      globals: { ...globals.browser },
    },
  },
  {
    // Config files and scripts run in Node.
    files: ['apps/web/*.{ts,mjs}', 'apps/web/scripts/**/*.mjs'],
    languageOptions: {
      globals: { ...globals.node },
    },
  },
  {
    // Playwright tests (task 38) run in Node and pass some callbacks to the browser page.
    files: ['apps/web/e2e/**/*.ts'],
    languageOptions: {
      globals: { ...globals.node, ...globals.browser },
    },
  },
  {
    // The web app never imports the API (CONTRIBUTING.md section 4, ADR-009):
    // shared shapes belong in packages/.
    files: ['apps/web/**/*.{ts,tsx}'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['**/apps/api/**', '**/api/src/**', '@ivu/api', '@ivu/api/**'],
              message: 'apps/web must not import apps/api; use a package from packages/.',
            },
          ],
        },
      ],
    },
  },
  {
    files: ['**/*.{js,mjs,cjs,jsx,ts,mts,cts,tsx}'],
    plugins: { ivu: { rules: { 'todo-needs-task': todoNeedsTask } } },
    rules: { 'ivu/todo-needs-task': 'error' },
  },
  {
    // Module boundaries (AGENTS.md, architecture section 4.1, ADR-009): a
    // module in apps/api/src/modules/<name> may be imported by other code only
    // through its public entry point, index.ts. Internal files stay private.
    // apps/api/src/platform never imports modules or the app shell.
    files: ['apps/api/src/**/*.ts'],
    plugins: { boundaries },
    settings: {
      // Patterns below are relative to the repository root, even when ESLint
      // runs inside a package folder (as Turborepo does).
      'boundaries/root-path': import.meta.dirname,
      'import/resolver': {
        typescript: {
          alwaysTryTypes: true,
          project: `${import.meta.dirname}/apps/api/tsconfig.json`,
        },
      },
      'boundaries/elements': [
        {
          type: 'module',
          pattern: 'apps/api/src/modules/*',
          capture: ['moduleName'],
        },
        {
          // Shared technical code (ADR-009): config, logging, tracing, http, ...
          type: 'platform',
          pattern: 'apps/api/src/platform',
        },
        {
          // Everything else in src (main.ts, app.module.ts) is the app shell that
          // wires modules together. Listed last so modules and platform match first.
          type: 'app',
          pattern: 'apps/api/src',
        },
      ],
    },
    rules: {
      'boundaries/dependencies': [
        'error',
        {
          default: 'allow',
          policies: [
            {
              to: { element: { type: 'module' } },
              disallow: { to: { element: { fileInternalPath: '!index.ts' } } },
              message:
                'Import another module only through its index.ts. Module internals are private.',
            },
            {
              from: { element: { type: 'module' } },
              disallow: { to: { element: { type: 'app' } } },
              message:
                'Modules must not import the app shell (main.ts, app.module.ts). It would create an import cycle.',
            },
            {
              from: { element: { type: 'platform' } },
              disallow: { to: { element: { type: ['module', 'app'] } } },
              message:
                'platform/ holds shared technical code and must never import modules/ or the app shell (ADR-009).',
            },
          ],
        },
      ],
    },
  },
  {
    // Test helpers (platform/db/testing, platform/auth/testing, ...) can mint
    // all-tenant scope and sign tokens, so production code never imports
    // them (PR #17 security review). Tests and other helpers may. The build
    // also fails if a testing/ file reaches dist/ (scripts/ci/check-api-dist.js).
    files: ['apps/api/src/**/*.ts'],
    ignores: ['apps/api/src/**/*.spec.ts', 'apps/api/src/**/testing/**'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['**/testing/**', './testing/*', '../testing/*'],
              message:
                'testing/ helpers are for tests only; never import them from production code.',
            },
          ],
        },
      ],
    },
  },
  {
    // All-tenant scope (database design D3, review SEC-1): only platform/authz
    // mints a global-scope authorization. Other code may import the types,
    // never the functions. platform/db itself, its test helpers and tests
    // are exempt.
    files: ['apps/api/src/**/*.ts'],
    ignores: [
      'apps/api/src/platform/authz/**',
      'apps/api/src/platform/db/context/**',
      'apps/api/src/platform/db/index.ts',
      'apps/api/src/platform/db/testing/**',
      'apps/api/src/**/*.spec.ts',
    ],
    rules: {
      '@typescript-eslint/no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['**/platform/db/context/global-scope.js', '**/context/global-scope.js'],
              allowTypeImports: true,
              message:
                'Only platform/authz may mint all-tenant scope (authorizeGlobalScope, D3); import the types only.',
            },
          ],
        },
      ],
    },
  },
  {
    // Ciphertext (threat model AUD-5, PR #16 security re-review): only
    // key-store code creates a Ciphertext; everything else takes one from the
    // key store. Tests and testing/ fakes are exempt; the real key store
    // (task 12) lives in apps/api/src/platform/key-store/.
    files: ['apps/api/src/**/*.ts'],
    ignores: [
      'apps/api/src/platform/key-store/**',
      'apps/api/src/**/testing/**',
      'apps/api/src/**/*.spec.ts',
    ],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['**/testing/**', './testing/*', '../testing/*'],
              message:
                'testing/ helpers are for tests only; never import them from production code.',
            },
            {
              group: ['**/encryption/envelope.js', './envelope.js'],
              importNames: ['createCiphertextFromKeyStore'],
              message:
                'Only key-store code may create a Ciphertext (createCiphertextFromKeyStore); take one from the AuditKeyStore.',
            },
          ],
        },
      ],
    },
  },
  {
    // Local audit fakes (decision log 2026-12-19, review R2-N2): the fake
    // signer and the in-memory anchor live in platform/audit/development/
    // because the worker runs them in development; only the worker module
    // may import them (tests import them through testing/). This block
    // repeats the patterns of the block above, because a later
    // no-restricted-imports setting replaces an earlier one.
    files: ['apps/api/src/**/*.ts'],
    ignores: [
      'apps/api/src/platform/worker/worker.module.ts',
      'apps/api/src/platform/audit/development/**',
      'apps/api/src/**/testing/**',
      'apps/api/src/**/*.spec.ts',
    ],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['**/testing/**', './testing/*', '../testing/*'],
              message:
                'testing/ helpers are for tests only; never import them from production code.',
            },
            {
              group: ['**/encryption/envelope.js', './envelope.js'],
              importNames: ['createCiphertextFromKeyStore'],
              message:
                'Only key-store code may create a Ciphertext (createCiphertextFromKeyStore); take one from the AuditKeyStore.',
            },
            {
              group: ['**/audit/development/**', './development/*', '../development/*'],
              message:
                'The local audit fakes run only in the development worker; only platform/worker/worker.module.ts imports them.',
            },
          ],
        },
      ],
    },
  },
  {
    // Key-store code may create a Ciphertext, so the block above (which
    // also covers it) is replaced here by the same rules without that one
    // (review R3-7): no testing/ helpers and no local audit fakes.
    files: ['apps/api/src/platform/key-store/**/*.ts'],
    ignores: ['apps/api/src/**/*.spec.ts', 'apps/api/src/**/testing/**'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['**/testing/**', './testing/*', '../testing/*'],
              message:
                'testing/ helpers are for tests only; never import them from production code.',
            },
            {
              group: ['**/audit/development/**', './development/*', '../development/*'],
              message:
                'The local audit fakes run only in the development worker; only platform/worker/worker.module.ts imports them.',
            },
          ],
        },
      ],
    },
  },
  {
    // TENANT_CONTEXT_SELECTORS and AUTHZ_SELECTORS (above) everywhere but
    // the transaction-context helper and tests. One block, because a later
    // no-restricted-syntax setting replaces an earlier one.
    files: ['apps/api/src/**/*.ts'],
    ignores: [
      'apps/api/src/platform/db/context/transaction-context.ts',
      'apps/api/src/**/*.spec.ts',
      ...AUTHZ_EXEMPT_FILES,
    ],
    rules: {
      'no-restricted-syntax': ['error', ...TENANT_CONTEXT_SELECTORS, ...AUTHZ_SELECTORS],
    },
  },
  {
    // The authorization-exempt files keep the tenant-context rules.
    files: AUTHZ_EXEMPT_FILES,
    ignores: ['apps/api/src/**/*.spec.ts'],
    rules: {
      'no-restricted-syntax': ['error', ...TENANT_CONTEXT_SELECTORS],
    },
  },
  {
    // Size limits (owner decision 2026-12-24); see SIZE_LIMIT_FILES above.
    files: SIZE_LIMIT_FILES,
    ignores: SIZE_LIMIT_EXEMPT,
    rules: {
      'max-lines': ['error', { max: 400, skipBlankLines: true, skipComments: true }],
      'max-lines-per-function': ['error', { max: 60, skipBlankLines: true, skipComments: true }],
    },
  },
  {
    // TODO(SIZE-1): the existing offenders listed above, until each is split.
    files: [...SIZE_DATA_MANIFESTS, ...OVERSIZED_FILES],
    rules: { 'max-lines': 'off' },
  },
  {
    // TODO(SIZE-1): the existing offenders listed above, until each is split.
    files: LONG_FUNCTION_FILES,
    rules: { 'max-lines-per-function': 'off' },
  },
  prettier,
);
