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
  prettier,
);
