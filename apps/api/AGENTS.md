# apps/api: IVU backend (NestJS modular monolith)

Commands (run from the repository root):

| Command | What it does |
|---|---|
| `pnpm --filter @ivu/api dev` | Start the API with watch mode; reads `/.env` if it exists |
| `pnpm --filter @ivu/api start` | Start the built API (`node --import` loads tracing first) |
| `pnpm --filter @ivu/api test` | Run Vitest tests |
| `pnpm --filter @ivu/api check-types` | Type check |
| `pnpm --filter @ivu/api build` | Compile to `dist/` |
| `pnpm dev:up` / `pnpm dev:down` | Start (and wait for) / stop the local services: PostgreSQL, Valkey, Keycloak, OpenFGA, AWS emulator. Needs `.env` (`cp .env.example .env`). Ports and details: `docker/README.md` |
| `pnpm dev:reset --yes` / `pnpm dev:logs` | Delete all local data volumes / follow service logs |

Rules for this app:

- **Modules** live in `src/modules/<module>/` (one business area, its own database schema). Inside, code is grouped by feature: `src/modules/<module>/<feature>/` with `api/`, `application/`, `domain/` and `infrastructure/` where the feature has real rules (ADR-009). Other code imports a module only through its `index.ts`. Modules never import the app shell (`src/main.ts`, `src/app.module.ts`). ESLint enforces both.
- **Shared technical code** lives in `src/platform/` (config, logging, tracing, db, auth, authz, outbox, idempotency, http). It never imports `src/modules/`. Login, permission and tenant-context code exists only in `platform/auth`, `platform/authz` and `platform/db`; modules use them and never call Keycloak, OpenFGA or `set_config` directly.
- **Migrations** live in `db/migrations/<schema>/` (one folder per schema, one global order).
- **Observability** (`src/platform/`, NFR-10, SEC-08): `platform/` never imports `modules/` or the app shell (ESLint and `src/platform/boundaries.spec.ts` enforce it). Log through the Nest `Logger`; never log secrets or personal data, including client IP and user agent (key-based redaction is only a safety net). Every request and job has a server-generated correlation ID (UUIDv7, `src/platform/context/`); a valid incoming `x-request-id` is kept only as `clientRequestId`. When queueing a job, store `captureJobContext()`; the worker runs inside `runWithCorrelationId(job.data.correlationId, ...)`. Incoming `traceparent`, `tracestate` and `baggage` are ignored (no propagator registered).
- **OpenTelemetry settings:** the app reads only `OTEL_SERVICE_NAME`, `OTEL_TRACES_EXPORTER` and `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` (Zod schema); tracing is configured in code, not from `OTEL_*` variables. The libraries still read these by themselves if set, and we do not set them: `OTEL_EXPORTER_OTLP_HEADERS`, `OTEL_EXPORTER_OTLP_TIMEOUT`, `OTEL_EXPORTER_OTLP_COMPRESSION`, `OTEL_EXPORTER_OTLP_CERTIFICATE`, `OTEL_EXPORTER_OTLP_CLIENT_CERTIFICATE`, `OTEL_EXPORTER_OTLP_CLIENT_KEY` (and their `_TRACES_` forms; the endpoint passed in code wins over `OTEL_EXPORTER_OTLP_ENDPOINT`), `OTEL_SEMCONV_STABILITY_OPT_IN`, `OTEL_INSTRUMENTATION_HTTP_KNOWN_METHODS` and `OTEL_FASTIFY_IGNORE_PATHS`. To use one, add it to the schema, `/.env.example` and `/turbo.json` first.
- **Relative imports** end in `.js` (ESM with `nodenext` resolution), even for `.ts` files.
- **Tests** sit next to the code as `*.spec.ts`. A module test boots only that module, not `AppModule`.
- **Sign-in** (`src/platform/auth/`, SEC-01): a global guard verifies every request's bearer token (Keycloak, `jose`). A route without a decorator is a person route; mark others `@ServiceRoute()` or `@PublicRoute()` (only for routes that truly need no caller), and privileged approvals `@RequireStepUp()`. Read the caller with `@CurrentPrincipal()`. Never read roles or tenants from the token: it carries identity only. Account status, session revocation and the needed sign-in strength come from the `IdentityStore` port on every request (fake: `platform/auth/testing/`; until task 12 the app uses `FailClosedIdentityStore`, so every non-public route refuses). Tests sign tokens with keys generated at test time (`platform/auth/testing/token-factory.ts`); never commit key material.
- **Settings:** every environment variable the app reads is declared once in the Zod schema in `src/platform/config/config.ts` (read nowhere else), listed in `/.env.example` **and** declared in `/turbo.json` (`env` on the task that needs it). Turborepo removes undeclared variables before running a task. Invalid or missing settings stop startup.
