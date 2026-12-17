// Shared ESLint configuration for the whole monorepo (flat config).
import js from '@eslint/js';
import boundaries from 'eslint-plugin-boundaries';
import prettier from 'eslint-config-prettier';
import globals from 'globals';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  {
    ignores: ['**/dist/**', '**/coverage/**', '**/.turbo/**', '**/node_modules/**'],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    languageOptions: {
      globals: { ...globals.node },
    },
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
  prettier,
);
