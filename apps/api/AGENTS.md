# apps/api: IVU backend (NestJS modular monolith)

Commands (run from the repository root):

| Command | What it does |
|---|---|
| `pnpm --filter @ivu/api dev` | Start the API with watch mode (`nest start --watch`) |
| `pnpm --filter @ivu/api test` | Run Vitest tests |
| `pnpm --filter @ivu/api check-types` | Type check |
| `pnpm --filter @ivu/api build` | Compile to `dist/` |

Rules for this app:

- **Modules** live in `src/modules/<module>/` (one business area, its own database schema). Inside, code is grouped by feature: `src/modules/<module>/<feature>/` with `api/`, `application/`, `domain/` and `infrastructure/` where the feature has real rules (ADR-009). Other code imports a module only through its `index.ts`. Modules never import the app shell (`src/main.ts`, `src/app.module.ts`). ESLint enforces both.
- **Shared technical code** lives in `src/platform/` (config, logging, tracing, db, auth, authz, outbox, idempotency, http). It never imports `src/modules/`. Login, permission and tenant-context code exists only in `platform/auth`, `platform/authz` and `platform/db`; modules use them and never call Keycloak, OpenFGA or `set_config` directly.
- **Migrations** live in `db/migrations/<schema>/` (one folder per schema, one global order).
- **Relative imports** end in `.js` (ESM with `nodenext` resolution), even for `.ts` files.
- **Tests** sit next to the code as `*.spec.ts`. A module test boots only that module, not `AppModule`.
- **Settings:** every environment variable the app reads must be listed in `/.env.example` **and** declared in `/turbo.json` (`env` on the task that needs it). Turborepo removes undeclared variables before running a task.
