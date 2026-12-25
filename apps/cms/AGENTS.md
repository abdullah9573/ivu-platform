# apps/cms: the public website CMS

Payload 3 on Next.js for the public website's content (Milestone 1 task 33; SRS CMS-AWARD-04, FMS-04). Read the root `AGENTS.md` first. This file holds the app's commands and rules.

## Commands

```bash
pnpm dev:up                                   # the local stack, with the CMS database (docker/cms)
pnpm --filter @ivu/cms payload migrate        # with CMS_DATABASE_URL set to the cms_migrator login
pnpm --filter @ivu/cms dev                    # http://localhost:3200/admin (reads the root .env)
pnpm --filter @ivu/cms test                   # unit tests
bash scripts/heavy-test.sh env IVU_TEST_SHARED=1 pnpm --filter @ivu/cms exec vitest run \
  --config vitest.integration.config.ts --maxWorkers=2   # integration, shared test server
```

A new or changed collection needs a committed migration: `pnpm --filter @ivu/cms payload migrate:create <name>` against a throwaway database, then `payload generate:importmap` if admin components changed. Never set `push: true`.

## Rules

- **Its own database and logins**, never the IVU database: `cms_migrator` owns the schema and runs migrations, `cms_app` only reads and writes rows (`docker/cms/init-cms-db.sh`). The CMS holds no IVU API credential: it calls `GET /v1/me` only with the signed-in person's own token, once, at sign-in.
- **Sign-in is Keycloak only** (`src/auth/`): Payload's local login is disabled; the `ivu-staff` client (PKCE, MFA required by the realm) signs staff in; the CMS keeps a 10-minute signed session cookie with the person id and their CMS codes on HQ (`cms.content.edit`, `cms.content.publish` from the IVU role catalog), never a Keycloak token. An offboarded person gets no new session.
- **Editors draft, publishers publish, never the same person** (`src/access/`; owner decision 2026-12-20, `edit_and_publish`): every content collection comes from `contentCollection()`, with drafts and versions (policies keep every version and are never deleted), published-only anonymous reads and version history for editors and publishers only. A `beforeOperation` hook lets an editor write only draft saves (`draft: true`) and lets a publisher write no text: they publish or unpublish the latest draft (an update with `_status` alone copies that draft in), restore versions and delete. A `beforeChange` hook is the second wall and stamps `lastChangedBy` and `publishedBy` (person ids, never from the client, readable by CMS staff only; `publishedBy` only on a version that went live) on every version. The locale publication switches and `autosave` are refused for everyone.
- **The session cookie only on the CMS's own requests** (`src/auth/request-origin.ts`): a foreign `Origin`, a cross-site `Sec-Fetch-Site` (except a top-level GET navigation) or neither header gets no user; the cookie is `SameSite=Strict`, `__Host-` on HTTPS, and after sign-in a page of our own hops to `/admin` so the Strict cookie is sent. Outgoing sign-in calls time out after 5 s.
- **Text only** in the pilot (no uploads, no `sharp`: `TODO(M1-10)`), English only with text fields marked `localized` for later locales, no GraphQL, no telemetry.
- Imports inside `src/` have no `.js` extension (Next's bundler). The app never imports `apps/api` or `apps/web`; shapes come from `@ivu/contracts`.
- The admin host, WAF and edge headers come with the cloud tasks (`TODO(M1-11)`, `TODO(M1-12)`); locally the CMS has its own port.
