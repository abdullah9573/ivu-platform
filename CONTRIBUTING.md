# Contributing to IVU

Read `AGENTS.md` first: it holds the rules for everyone, people and AI agents alike. This page is the short practical version for developers.

## 1. One-time setup

- Tools: Node.js 24 (`.nvmrc`), pnpm 12.23.0 (`corepack enable`), Docker, `python3` (for the git hooks).
- `git config core.hooksPath .githooks`: turns on the hooks for English-only text, the commit message format and blocking secret files.
- `pnpm install`
- Local services (PostgreSQL, Valkey, Keycloak, OpenFGA, AWS emulator): copy `.env.example` to `.env`, then `pnpm dev:up`. Details: `docker/README.md`.

## 2. How work reaches `main`

1. One task = one branch = one pull request. Never push to `main` directly.
2. Branch name: `<type>/<module>/<task>`, for example `feat/web/app-skeleton`.
3. Commit subject and pull request title: `<type>(<module>): <description>`, commit subjects at most 72 characters and pull request titles at most 66 (`AGENTS.md` section 6). Types: feat, fix, docs, refactor, test, chore, ci, build, perf, style, revert.
4. Before you open or update a pull request, commit your work, run local CI and paste its summary into the pull request:

   ```sh
   bash scripts/ci/local-ci.sh --allow-docker-socket   # checks the last commit; needs Docker
   ```

   It mirrors `.github/workflows/ci.yml` (details: `docs/ci.md`, "Local CI"). The scanners run first on an untouched, read-only clone; then the `check` steps run in containers without the Docker socket. Only the integration tests need the Docker socket, and only with `--allow-docker-socket`; without it they show as SKIPPED and the script exits 3; with `--allow-skip-integration` it exits 4. Only exit 0 is a pass.

   **Never use `--allow-docker-socket` on a branch whose code you have not read.** That step runs the branch's code with the host Docker socket, which is root power over your machine.
5. **Merge gate.** While GitHub Actions is blocked (decision log, 2026-12-17 and 2026-12-18), the owner or the lead agent reads the change, then reruns local CI with `main`'s copy of the script on the exact head commit of the pull request before merging. The summary prints the full 40-character commit; it must match the pull request head. A summary pasted in the pull request is a note for the reviewer, not evidence.

Never force-push, never use `--no-verify`, never rewrite shared history.

## 3. Rules that CI and the hooks enforce

- **English only** in code, comments, docs, file names, commits and pull requests. Other languages only in `locales/` translation files.
- **No secrets** in the repository: no `.env` files, keys or real credentials. Use `.env.example` with placeholders. Only clearly fake data in examples and tests.
- **Dependencies:**
  - Exact versions only.
  - A package version must be at least 1 day old (pnpm `minimumReleaseAge`); exceptions are not allowed.
  - Install scripts are blocked unless they are listed in `pnpm-workspace.yaml`.
  - A new library must be one the approved stack names (`docs/architecture/01-tech-stack-and-architecture.md`); anything else needs a recorded decision first.
- **Size:** source files under 400 lines and functions under 60 (blank lines and comments not counted); split by responsibility (AGENTS.md section 6). ESLint fails on anything bigger.
- **Checks:** format (Prettier), lint (ESLint, including folder-boundary and size rules), type check (TypeScript `~6.0.3`, strict), tests, build, Semgrep, gitleaks, `pnpm audit` (high and critical fail).

## 4. Frontend (`apps/web`)

New to the frontend? Start with `docs/frontend-handover.md`: setup, demo accounts, the rules, the code map and the status of every frontend task.

Built by the frontend developer in parallel with Milestone 0. The owner's design, handed to the developer, is the approved scope (owner decision, decision log 2026-12-18). Anything outside it needs the owner's approval first.

- **Stack (approved):**
  - Next.js (React, TypeScript) as a thin layer over the NestJS API.
  - shadcn/ui on Base UI with Tailwind CSS.
  - TanStack Query for API calls.
  - TanStack Table for normal tables; AG Grid Community for heavy grids.
  - Zod schemas from `packages/contracts`.
  - Vitest with jsdom, Testing Library (`@testing-library/react`, `user-event`, `jest-dom`), `@vitejs/plugin-react` and `axe-core` for unit and component tests (decision log 2026-12-19); Playwright with axe for end-to-end and accessibility tests (WCAG 2.2 AA).
- **Folders (ADR-009):** the app lives in `apps/web`. It may import `packages/*`, never `apps/api`. Until an ESLint boundary element for `apps/web` exists, "never `apps/api`" is a review rule; add that element with the app skeleton. Shared API schemas go in `packages/contracts/src/<module>/` (`@ivu/contracts`). The backend (the API) owns the contracts; the frontend developer proposes a new or changed contract in a pull request (decision log, 2026-12-18, `GET /v1/me` row).
- **Next.js is a thin layer** (architecture section 12, items 12 and 16):
  - No business rules or permission decisions in Next.js. Every authorization decision is made in the NestJS API; a check in Next.js is only an extra layer. The UI shows or hides pages only from `GET /v1/me` (task 14: the caller's permission codes and object scopes per tenant), never from role names.
  - Server actions and route handlers hold no business logic.
  - No authorization in middleware alone.
  - No Next.js-only caching of portal data.
  - Critical Next.js advisories are patched within 48 hours.
- **"Not found", never "forbidden"** (`docs/architecture/03-data-model.md` section 4.3): the API answers 404 for an object outside the caller's scope, so the object's existence is never confirmed. The UI shows a plain "not found" page and never hints that the object exists. 403 is only for an object the caller can see but may not act on.
- **Tokens and secrets in the browser:**
  - Tokens live in memory only: never in `localStorage`, `sessionStorage`, cookies that scripts can read, URLs or logs.
  - Refresh tokens rotate; logout revokes the session.
  - A strict Content Security Policy.
  - Every `NEXT_PUBLIC_*` variable is public: no secrets and no internal URLs in them.
  - `apps/web/.env.local` is a secret file: never commit it; add placeholders to an `.env.example` instead.
- **Talking to the API:**
  - Local URLs:
    - API: `http://localhost:3000`
    - Keycloak: `http://localhost:8180`, realm `ivu`
    - Web app: `http://localhost:3100` (`IVU_WEB_BASE_URL`, written `<web>` below)
  - The API accepts `Authorization: Bearer <access token>` issued by Keycloak for the audience `ivu-api`. Access tokens last 5 minutes and carry identity only: no roles.
  - The browser calls the API directly with CORS (owner decision, 2026-12-19; full rule in the decision log): an exact per-environment origin list, bearer tokens only (no cookies or credentials), allowed headers `Authorization`, `Content-Type`, `Idempotency-Key` and `x-request-id`; readable response headers `x-request-id`, `x-client-request-id`, `Idempotency-Replayed`, `Retry-After` and `WWW-Authenticate` (the step-up challenge of a 401; Milestone 1 task 37b). Built in M0 task 14: the API's `CORS_ALLOWED_ORIGINS` lists the exact web origins (`http://localhost:3100` locally). Never work around CORS with a Next.js rewrite or a dev proxy to the API.
- **Keycloak realm today** (`docker/keycloak/realm-ivu.json`):
  - Clients `ivu-staff` and `ivu-applicant`: public clients, authorization code flow with PKCE (S256); implicit flow and direct (password) grants are off.
  - Exact redirect URIs `<web>/staff/auth/callback` and `<web>/applicant/auth/callback`; web origin `<web>`; post-logout redirect URIs `<web>/staff/auth/signed-out` and `<web>/applicant/auth/signed-out`.
  - `ivu-staff` requires a second factor on every sign-in (`minimum.acr.value` is `mfa`). A staff member with no enrolled second factor is refused. A second factor is enrolled only through a link an administrator sends, never inside the app.
  - Self-registration works only through `ivu-applicant`; every other client refuses it.
  - `ivu-applicant` access tokens carry `given_name` and `family_name`, the names typed on the Keycloak sign-up form (Milestone 1 task 37b): the API's first `GET /v1/me` creates the person from them. No other IVU client (`ivu-*`) carries a name; Keycloak's own consoles keep their defaults.
- **Changing the login design.** If the owner's design needs something different, for example tokens held on the server by Next.js (a "backend for frontend", which needs a confidential client and session cookies), it changes the thin-layer design and the threat model. Before any code it needs a decision-log entry, an update to `docs/security/threat-model.md` (API-8: cross-site requests) and the security reviewer. The realm change goes in its own pull request, which the owner reviews. Rules for such a change:
  - The client secret is never in the realm file or the repository: it is generated on import (like `ivu-worker`) or read from an environment variable with a placeholder in `.env.example`.
  - Keep the standard flow with PKCE S256, exact redirect URIs and web origins, and implicit flow and direct grants off.
  - Session cookies are `HttpOnly`, `Secure`, `SameSite=Lax` or stricter, with the `__Host-` prefix, and every state-changing request carries a CSRF token.
- **API routes (task 14):** `GET /v1/me`, `POST /v1/tenants`, `GET /v1/tenants/{id}`, `GET /v1/tenants?parentId=...` (keyset pages: `limit` up to 100, opaque `cursor`). Staff administration (Milestone 1 task 3), all under `/v1/tenants/{tenantId}/`: `POST invitations` (the one-time `token` only in the first answer; a replay answers `token: null`), `POST invitations/{id}/revoke`, `POST staff` (a new person; their sign-in account and setup email follow from the worker), `GET memberships`, `GET memberships/{id}`, `POST memberships/{id}/end`, `POST memberships/{id}/setup-link` (sends the account setup email again while the person has not set a password), `GET role-grants`, `GET role-grants/{id}`, `POST role-grants`, `POST role-grants/{id}/approve` (needs a fresh step-up sign-in: answer the 401 challenge by signing in again), `.../reject`, `.../revoke`, `POST persons/{personId}/offboarding`, `POST persons/{personId}/sign-out`. No staff answer carries a name or an email. Milestone 1 task 2 adds `POST /v1/registrations` (applicant-client tokens only; names in the body, the email only from the verified token; closed unless the API enables it) and `POST /v1/invitations/accept` (the token in the body, never in a URL; every refusal is the same 404); `GET /v1/me` `displayName` is the caller's own name. Milestone 1 task 37b adds to `GET /v1/me`: `tenantName` and `tenantType` on each `access` entry, and `selfPermissions` (the codes of the self-scope roles that apply, today the `applicant` role's for an `ivu-applicant` sign-in). It is also the first sign-in of a new applicant: it creates the person from the names typed on the Keycloak sign-up form, or answers 403 `identity.registration_required` (open `/register`); other refusals there are 403 `identity.registration_closed` and `identity.email_not_verified`, and 422 `identity.email_invalid`. Their Zod schemas are in `packages/contracts` (`@ivu/contracts`); the OpenAPI document is `apps/api/openapi/openapi.json`. Every error is an RFC 9457 problem (`application/problem+json`) with a fixed `code` and the `correlationId`; a 404 may mean "not in your scope". State-changing calls need an `Idempotency-Key` header, except `POST /v1/registrations` and the first `GET /v1/me` of a new applicant, which are idempotent by themselves (one signed-in identity, one person; a repeat returns the same person). A tenant you just created may answer 404 on `GET` for a few seconds, until the permission sync has it: retry, do not treat it as missing. Use mock data shaped only by these contracts (or ones proposed in an open pull request) until the routes you need exist.

## 5. Where things are decided

- Every decision, dated: `docs/00-decision-log.md`.
- Architecture: `docs/architecture/`.
- Milestone task lists: `docs/milestones/`.
- Security: `docs/security/threat-model.md`.

Ask the owner when a requirement is unclear or two documents disagree.
