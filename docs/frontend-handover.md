# Frontend handover: `apps/web`

For the frontend developer who takes over `apps/web`. Written on 2026-12-22, the day the owner decided that AI agents now build the backend only and the remaining frontend work goes to you (decision log, 2026-12-22).

Read this page on your first day. It points to the documents that hold the full rules; where this page and one of them disagree, the other document wins. Then tell the owner.

## 1. Start here

### What IVU is

- IVU (Imperial Virtual University) is a university platform that runs online, through franchises in many countries.
- AI agents teach and propose marks. People decide grades, admissions, money and awards.
- Headquarters (HQ) owns the academic record. Franchises recruit and support students, inside their own walls (one "tenant" each).
- The platform has three parts: campus management (admissions, records, fees), learning (courses, exams) and franchise management.
- We are in Phase 1: the pilot with HQ and one franchise. The task list is `docs/milestones/m1-pilot.md`.

### What is built

The web app is a Next.js app that shows the public site and five signed-in areas ("portals"):

| Area | Path | State |
|---|---|---|
| Public site | `/`, `/programmes`, `/enquire`, `/news`, `/policies`, `/franchise-opportunities`, `/centres`, `/verify`, `/help` | Built. Home page and catalogue are done; news, policies and the enquiry form wait for task 33. |
| Sign-in and registration | `/login`, `/register`, `/staff/auth/*`, `/applicant/auth/*` | Built (task 37). Real Keycloak sign-in outside mock mode. |
| Applicant | `/apply/[id]`, `/application-status`, `/offer/[ref]`, `/appeal/[ref]` | Built on mocks (task 40). |
| Student portal | `/app/...` | Built on mocks (task 44). |
| Staff portal | `/staff/...` | Built on mocks (task 43). Most pages are later-phase samples. |
| Centre (franchise) portal | `/franchise/...` | Built on mocks (task 41). |
| HQ console | `/hq/...` | Built on mocks (task 43). Franchise network pages wait for task 42. |
| Exam and live class | `/exam/[id]`, `/live/[id]` | Later-phase screens, mock mode only. |

"Built on mocks" means the screens work with invented data in the browser. Each one must switch to the real API when its backend task lands (section 5).

### Who to ask

| Question | Ask |
|---|---|
| Scope, priorities, design choices, anything the documents do not answer | The owner |
| Backend contracts, API routes, merges, CI results | The lead agent (the owner's Claude Code session). Write in the pull request or an issue. |
| Two documents disagree | The owner. Never guess. |

## 2. Setup

### Prerequisites

- Node.js 24 (`.nvmrc`), pnpm 12.23.0 (`corepack enable`), `python3` (for the git hooks).
- Docker only if you run the backend locally or the full local CI.

### Install

From the repository root:

```sh
git config core.hooksPath .githooks   # once per clone: English-only, commit format, no secret files
pnpm install
pnpm --filter @ivu/contracts build    # the web app imports @ivu/contracts from its built dist/ folder
```

`pnpm build`, `pnpm check-types` and `pnpm test:unit` build `@ivu/contracts` first by themselves (Turborepo `dependsOn: ["^build"]`). The development server does not, so build the contracts once, and again after they change on `main`.

### Run with mock data

```sh
pnpm --filter @ivu/web dev            # http://localhost:3100
```

- Mock mode is on by default in development. It is off when `NEXT_PUBLIC_USE_MOCKS=false` (`src/lib/mode.ts`).
- In mock mode every API call is answered by the preview server in `src/mocks/` inside the browser, after a short delay. No backend is needed.
- A production build never has mock mode. `next.config.ts` refuses to build or start with `NEXT_PUBLIC_USE_MOCKS` set to anything but `false`.

### Sign in in mock mode

Open `/login`. Two ways in:

1. **Portal chips.** Under "Prototype only: open a portal", click Student, Teacher, Staff, Centre or HQ. Teacher opens the staff portal as the preview registrar; Staff as the preview finance person; Centre as the franchise owner.
2. **The form.** Use a preview email below with any password of 8 or more characters. Accounts marked "yes" then ask for a second step: type any 6 numbers.

| Email | Name shown | Second step | Lands in |
|---|---|---|---|
| `student@example.com` | Example Student | no | Student portal |
| `applicant@example.com` | Example Applicant | no | Applicant pages |
| `newcomer@example.com` | Example Newcomer | no | `/register` (has a sign-in account but no IVU person yet) |
| `staff@example.com` | Example Registrar | yes | Staff portal |
| `franchise@example.com` | Example Owner | yes | Centre portal |
| `hq@example.com` | Example Director | yes | HQ console (every HQ code except approving a privileged removal) |
| `hq-approver@example.com` | Example Approver | yes | HQ console, as the second person for two-person approvals |
| `finance@example.com` | Example Finance | yes | Staff portal, refunds |

The accounts and their permission codes are in `src/mocks/fixtures.ts` (`accounts`). These are fake people only. Use `hq@example.com` and `hq-approver@example.com` together to try any "a person cannot approve their own request" rule.

### Run against the local API

Possible, but limited today:

1. Start the backend stack: copy `.env.example` to `.env` at the root (placeholders only; never commit `.env`), then `pnpm dev:openfga-bootstrap` once and `pnpm dev:up`. Migrations and the API: `docker/README.md`.
2. Create `apps/web/.env.local` (git-ignored, never commit it) with:
   - `NEXT_PUBLIC_USE_MOCKS=false`
   - `NEXT_PUBLIC_API_BASE_URL=http://localhost:3000` (no `/v1`: `src/lib/api.ts` adds it; see the known issue in section 8)
   - `NEXT_PUBLIC_KEYCLOAK_ISSUER=http://localhost:8180/realms/ivu`
   - `NEXT_PUBLIC_FILES_UPLOAD_URL` only if you test applicant uploads
3. Restart `pnpm --filter @ivu/web dev`. "Sign in" now goes to Keycloak (clients `ivu-staff` and `ivu-applicant`, code flow with PKCE).

Limits: the local realm has no users. Create a fake user in the Keycloak admin console (`docker/README.md`, Keycloak section). Staff accounts need a second factor that is enrolled only through an admin-sent link. There is no seeded IVU data, so most portal pages are empty. The public catalogue works without sign-in. Ask the lead agent before you spend time on a live setup.

Keep these rules in live mode: tokens stay in memory only, so a reload asks you to sign in again. Never work around CORS with a Next.js rewrite or proxy (`CONTRIBUTING.md` section 4).

## 3. Rules you must follow

The full rules are in `AGENTS.md`, `CONTRIBUTING.md` and `apps/web/AGENTS.md`. These are the ones that matter most for screens.

### Design

- **The screen designs are the source of truth for layout.** `Design/IVU portal UI design/` holds every page of the owner's eight PDFs as a JPEG. Its `README.md` has a page index with the route each page maps to. Match what is on the screen, where it sits, the order, the menu, the words and the phone layout. The PDFs themselves are not in git; ask the owner when you need to zoom.
- **The design system is the source of truth for tokens and components.** `Design/IVU design system/` (principles, voice, 16 components, `tokens.json`). Where its prose and its rendered reference (`bundle.css`, `bundle.js`, `preview.html`) disagree, the rendered reference wins.
- **Exception: the public marketing pages** (home, catalogue, the other public pages) may use their own professional look (owner decision 2026-12-21). The portals keep the design system unchanged. Public pages still need WCAG 2.2 AA, 44px targets, visible focus, reduced motion and honest content.
- **Tokens are generated.** Never edit `src/styles/tokens.css` or `src/styles/theme.css` by hand. Run `pnpm --filter @ivu/web tokens`, which reads `Design/IVU design system/tokens.json`. Font sizes are in rem, so the Text size control scales them.
- **Use the components in `src/design-system/`** (`Button`, `DataTable`, `Banner`, `StatusChip`, `Dialog` and the others, exported from `@/design-system`). Do not add a second component library.
- **Voice:** plain, short English; sentence case; one primary button per screen; buttons start with a verb; status is a word (`StatusChip`); money with its currency code; no exclamation marks, no emoji. `src/features/ui-copy.test.ts` checks some of this.

### Content and honesty

- **AI is always labelled and never a real person.** Anything an AI wrote or marked carries the AI badge. AI professors use invented names: Prof. Aria, Prof. Nova, Prof. Orin. The names Codd, Knuth and Ada in the designs are placeholders; never use them. AI portraits are AI-generated images only, never a photo of a real person (`apps/web/README.md`, "The AI avatars on the home page").
- **No invented recognition or accreditation claims.** The awarding body and recognition notes come only from the catalog API, word for word. Never type them into a page. No invented numbers, testimonials or partner logos.
- **Fake data only.** Mock data uses clearly fake names (`Example Student`) and `example.com` emails. The people, numbers and centres in the design images are samples; never copy them as real data.
- **Sample data rules for later-phase pages.** A page whose feature is not built yet is listed in `src/features/later-phase/laterPhase.ts`. Outside mock mode it shows an empty state, or static sample content under the banner "Sample data — this feature is coming" with every action locked. Public pages and a person's own record pages (grades, invoices and so on) never show sample data. The privacy and safeguarding screens (task 47) never show sample data.

### Access

- **Permissions decide menus and pages, never role names.** Menus come from `GET /v1/me` (permission codes per tenant). The codes are in `src/features/auth/permissions.ts`; the menus and page rules in `src/features/auth/portals.ts`. Buttons on a record follow the `allowedActions` the server sends.
- **Deny by default.** A page with no menu item and no page rule is refused. The staff, HQ and centre portals already work this way; the student portal does not yet (`TODO(M1-37)`).
- **Only catalog codes.** Every code you check must exist in the backend role catalog (`apps/api/refdata/role-catalog.json`) or be listed in `PENDING_CODES` with its task. A test fails otherwise. Never invent a code; if a design item has no code, leave it out and ask.
- **Hiding is a convenience, not security.** The API makes every access decision. No business rules or permission decisions in Next.js, no logic in server actions or route handlers, no authorization in middleware alone.
- **"Not found", never "forbidden".** A 404 from the API shows a plain "not found" page that never hints the record exists.
- **The tenant goes in the path** (`/v1/tenants/{tenantId}/...`, built by `tenantPath` in `src/lib/api.ts`), never in a header or the body.
- **No personal data in browser storage** (`localStorage`, `sessionStorage`, IndexedDB). Tokens stay in memory. Drafts live on the server.

### Accessibility

- WCAG 2.2 AA, 44px controls, a visible focus ring, reduced motion respected, a Text size control on every page.
- Every new journey or screen state gets an axe check in `apps/web/e2e/journeys.spec.ts` (`expectAccessible`). Never switch off an axe rule to make a test pass.

### Builds, secrets and Git

- **No-mocks gate.** `pnpm --filter @ivu/web build` runs `scripts/check-no-mocks.mjs`, which fails the build if mock text reaches the output. If you rename one of its marker texts, update the marker. PR #84 adds a fourth marker for the preview recognition text.
- **Secrets:** never commit `.env`, `.env.local`, keys or tokens. Every `NEXT_PUBLIC_*` value is public: no secrets or internal URLs.
- **English only** in code, comments, docs, file and branch names, commits and pull requests. Other languages only in `locales/` files (none exist yet). The git hooks check this.
- **Dependencies:** a new library must be in the approved stack (`docs/architecture/01-tech-stack-and-architecture.md`), otherwise it needs a recorded decision first. Exact versions only.
- **Branch:** `<type>/<module>/<task>`, for example `feat/web/hq-franchise-network`. The milestone file names the branch for each task.
- **Commit subject and PR title:** `<type>(<module>): <description>`, lowercase and imperative ("add", not "added"), optionally ending with the task, for example `feat(web): add hq franchise network screens (M1-42)`. Commit subject at most 72 characters; pull request title at most 66. Body: say why; end with `Refs: M1-42` for a milestone task. Details: `docs/commit-messages.md`.
- **One task, one branch, one pull request.** Never push to `main`, never force-push, never use `--no-verify`.
- **Code comments:** say why, not what; TSDoc on every export; follow-ups only as `TODO(M1-NN): ...` with a real task id (an ESLint rule checks it).
- **Merge gate.** A pull request merges only after the full CI passes on the private CI mirror at its exact head commit (owner decision 2026-12-22, `docs/ci.md`, "Private CI mirror"). The owner or the lead agent triggers that run and merges. You do not merge.

## 4. Code map

```
apps/web/
  src/app/            routes only; one small page.tsx per route, grouped:
                      (public) (auth) (applicant) (portals)/{app,staff,franchise,hq} (focus)
  src/features/<area> the screens: public, auth, applicant, student, staff, franchise, hq,
                      portals (shared list and detail screens), later-phase, search, classroom
  src/layouts/        AppShell (portal shell), PublicLayout, ApplicantLayout, FocusLayout, TextSizeMenu
  src/design-system/  components, icons and component CSS from the IVU design system
  src/lib/            api.ts (every API call), useApi.ts (TanStack Query hooks), errors, format,
                      safeHref, csp, contracts/student.ts (local shapes until the contracts land)
  src/mocks/          the preview server (server.ts) and fake data
  src/content/        home page content and image settings
  src/styles/         generated tokens and page CSS
  src/test-utils/     axe, sign-in and router helpers for unit tests
  e2e/                Playwright journeys with axe
  scripts/            build-tokens.mjs, check-no-mocks.mjs
  docs/screen-data.md what each screen needs from the API
```

Key files:

| File | What it holds |
|---|---|
| `src/features/auth/permissions.ts` | Permission codes the web app knows, mirrored from the role catalog, plus `PENDING_CODES` |
| `src/features/auth/portals.ts` | Each portal's menu, page rules and open paths |
| `src/features/auth/AuthContext.tsx`, `oidc.ts` | Sign-in, tokens in memory, step-up |
| `src/lib/api.ts` | `liveApi`: every call to the backend. `api` picks the mock or live client. |
| `src/mocks/server.ts` | `mockApi`: the same calls, answered with fake data. It applies the rules the API will apply. |
| `src/features/later-phase/laterPhase.ts` | The list of later-phase pages |
| `src/features/portals/resources.ts` | One entry per simple list screen |

### How to add a portal page

1. **Design.** Find the page in `Design/IVU portal UI design/README.md`.
2. **Contract.** Find the Zod schema in `packages/contracts/src/<module>/`. If it is missing, ask the lead agent (section 9).
3. **API call.** Add the call to `liveApi` in `src/lib/api.ts`, typed with the contract. Never build a URL in a screen.
4. **Mock.** Add the same call to the mock server (`src/mocks/server.ts` or the area's `*-server.ts`), returning data that matches the contract. The `Api` type keeps the two in step. Put any rule (who may act, two-person checks, next status) in the mock server, never in the screen.
5. **Hook.** Add a TanStack Query hook in `src/lib/useApi.ts`. Tenant data uses `useTenantQuery`, so each tenant has its own cache.
6. **Screen.** Build it in `src/features/<area>/` with design-system components. A simple list can be one entry in `src/features/portals/resources.ts`.
7. **Route.** Add `src/app/(portals)/<portal>/<path>/page.tsx` that only renders the screen.
8. **Access.** Add a menu item (`nav`) or a page rule (`pages`) in `src/features/auth/portals.ts` with the catalog code it needs.
9. **Later phase?** If the feature is not built in the pilot, add the path to `LATER_PHASE_PAGES`.
10. **Tests.** A unit test next to the screen and an axe journey in `e2e/journeys.spec.ts` (section 6).
11. **Data notes.** Update `apps/web/docs/screen-data.md` if the screen needs something new from the API.

Other recipes (money, links from data): `apps/web/AGENTS.md`.

## 5. Contracts and mocks

- **The backend owns the contracts.** They are Zod schemas in `packages/contracts/src/<module>/`, exported from `@ivu/contracts`. The OpenAPI document is `apps/api/openapi/openapi.json`.
- **Screens get data in one way:** screen → hook in `src/lib/useApi.ts` → `api` in `src/lib/api.ts` → either `liveApi` (fetch with a bearer token) or `mockApi` (preview server).
- **Mocks mirror contracts.** The mock server implements the same `Api` type, so a mock call returns the contract's shape. Where no contract exists yet, the shape is a local proposal: in `src/lib/contracts/student.ts`, `src/features/applicant/contracts.ts`, `src/features/hq/model.ts`, `src/features/franchise/model.ts` and `src/features/public/inquiry.ts`. Each carries a `TODO(M1-NN): switch to contract when task NN lands`.
- **Money** is a string of digits in minor units plus a currency code, never a float. Format it with `formatMinor`.
- **Errors** are RFC 9457 problems with a fixed `code`. Only the code and field paths reach the screen (`src/lib/errors.ts`).
- **State-changing calls** send an `Idempotency-Key` header (`src/lib/useIdempotencyKey.ts`).
- **To use the real API,** set the variables of section 2. Nothing else changes: `api` picks `liveApi`.

### Contracts that exist on `main`

| Folder | What | Backend task |
|---|---|---|
| `identity` | `GET /v1/me`, registration and invitation acceptance, staff administration, privileged removal | M0-14, 2, 3, 4 |
| `tenancy` | Tenants; franchise lifecycle status changes | M0-14, 15 |
| `franchise` | Franchise applications and due diligence; agreements and territory rights; the franchise dashboard (`franchise/dashboard.ts`) | 19, 20, 34 |
| `admissions` | Public catalog and catalog entries; leads and lead disputes | 22, 23 |
| `sis` | Academic structure and intakes; enrolment letters (`sis/letters.ts`) | 22, 58 |
| `finance` | Ledger; fee schedules, awards, invoices, credit notes | 17, 18 |
| `files` | File uploads | 6 |
| `notifications` | In-app notifications | 59 |
| `security` | Incident tenant query | 48 |
| `common` | Problem (errors), pagination, money | — |

### Screens that can switch to a real contract now

These backend tasks have merged, but the screens still use local shapes:

| Screen | Local shape | Contract now on `main` |
|---|---|---|
| Student invoices and fees (`/app/fees`) | `src/lib/contracts/student.ts` (`TODO(M1-44)`, task 18) | `finance/billing.ts` |
| HQ fee approval (`/hq/finance/fees`) | `src/features/hq/model.ts` (`TODO(M1-43)`, task 18) | `finance/billing.ts` |
| HQ catalog (`/hq/catalog`) | `src/features/hq/model.ts` (`TODO(M1-43)`, task 22) | `admissions/catalog.ts`, `sis/academic-structure.ts` |
| Centre leads (`/franchise/leads`) | `src/features/franchise/model.ts` (`TODO(M1-41)`, task 23) | `admissions/leads.ts` |
| HQ franchise applications, territories | mock shapes (task 42) | `franchise/applications.ts`, `franchise/agreements.ts` |
| Centre dashboard (`/franchise`) | `src/features/franchise/model.ts` `FranchiseDashboard` (`TODO(M1-41)`, task 34) | `franchise/dashboard.ts` (`GET /v1/franchises/{tenantId}/dashboard`): "Up next" codes, figure tiles, "Students this month", last month's statement (own book, per currency: invoiced, credited, collected, refunded) and "At the centre this week"; target, satisfaction, royalty and centre events are not in it (later phases) |

Check each contract's fields before you switch; the local shapes were guesses. Remove the `TODO` in the same pull request.

## 6. Testing

| What | Command (from the repository root) | Where |
|---|---|---|
| Unit and component tests (Vitest, jsdom, Testing Library) | `pnpm --filter @ivu/web test` | `src/**/*.test.ts(x)` |
| Type check | `pnpm --filter @ivu/web check-types` | |
| Lint (ESLint, including folder boundaries and `TODO` format) | `pnpm --filter @ivu/web lint` | |
| Format | `pnpm format:check` (or `pnpm format` to fix) | |
| End-to-end accessibility (Playwright with axe) | `pnpm test:e2e` | `apps/web/e2e/` |
| Production build with the no-mocks gate | `pnpm --filter @ivu/web build` | |

First e2e run: `pnpm --filter @ivu/web exec playwright install --only-shell chromium`.

Tests that guard the rules (they fail your pull request if you break a rule):

- **DOM-nesting guard** (`src/test-setup.ts`): any invalid HTML nesting, such as a `<div>` inside a `<p>`, fails the test. In the browser it breaks hydration.
- **Design rules** (`src/features/design-rules.test.tsx`, `src/test-utils/designRules.ts`): for example one primary button per screen.
- **UI copy** (`src/features/ui-copy.test.ts`): voice rules that a regular expression can check.
- **Server rules** (`src/lib/review-rules.test.ts`): two-person and status rules in the mock server.
- **Permissions** (`src/features/auth/permissions.test.ts`): every code exists in the role catalog or `PENDING_CODES`.
- **Accessibility** (`src/features/accessibility.test.tsx`): axe in jsdom. The browser journeys (`e2e/journeys.spec.ts`) check every WCAG 2.0, 2.1 and 2.2 A and AA rule on a desktop screen, a phone screen and with reduced motion, against the development server with mock data on port 3199. One worker, no retries. `e2e/seeded-fault.spec.ts` proves axe catches a known fault.

**CI.** The `check` job runs format, lint, type check, unit and integration tests and the build. The `accessibility` job runs `pnpm test:e2e`. The other jobs are security scans and the pull request title check. Full list: `docs/ci.md`. Before you open a pull request, run at least the web unit tests, type check, lint, format check, build and `pnpm test:e2e`, and paste the results in the pull request. The full CI on the private mirror is the merge gate (section 3).

## 7. Status of the frontend tasks

Task numbers are from `docs/milestones/m1-pilot.md`. Read a task's full row before you start it.

### Done or nearly done

| Task | What | State |
|---|---|---|
| 37 | Sign-in, menus from `/v1/me`, Content Security Policy | Merged (#56). Follow-ups below. |
| 38 | Playwright with axe | Merged (#77, fix #81) |
| 39 | Public catalogue and website pages | Merged (#79) |
| 40 | Applicant journey | Merged on mocks (#65) |
| 41 | Centre (franchise) portal | Merged on mocks (#57) |
| 43 | HQ staff, admissions and finance screens | Merged on mocks (#58) |
| 44 | Student portal | Merged on mocks (#55) |
| — | No-mocks gate: preview recognition text marker | Open PR #84, will merge soon |
| 22b | Catalogue search and filters (backend and the `/programmes` filters) | Open PR #87, waiting for the owner's approval of the curriculum data; will merge soon |
| — | Portal shell aligned with the screen designs (menus, top bar, Text size button) | Open PR #88, will merge soon |

Wait for #84, #87 and #88 to merge before you change the files they touch (the shell, `portals.ts`, the catalogue page, `check-no-mocks.mjs`), or you will get merge conflicts.

### Still to do

| Work | Needs | State of what it needs |
|---|---|---|
| **Task 42**: HQ franchise network: applications and due diligence, agreements and territories, onboarding, teach-out plan, activation and other lifecycle actions. `/hq/applications` and `/hq/territories` are laid out on mocks; connect them and add "ask for information" and "add a territory" (`TODO(M1-42)`). | Tasks 15, 19, 20, 21 | 15, 19 and 20 merged. Task 21 (onboarding and activation) is in progress; the activate, suspend and terminate actions come with it. You can start with applications, due diligence and territories now. |
| **Task 47**: privacy-officer screens and the safeguarding report form and queue. Never sample data. | Tasks 45, 46 | Not started |
| **Task 62**: renewal, exit and offboarding screens | Tasks 50–53 | Not started |
| **Task 63**: refunds, helpdesk, equivalence, HQ access review, enrolment letters, in-app notification screens | Tasks 54–59 | Only 59 (in-app notifications) merged; the rest not started |
| **Task 33 web parts**: news list, policies, the enquiry form (`POST /v1/inquiries`) | Task 33 (Payload website and inquiry route) | Not started. The pages show honest empty states (`TODO(M1-33)`). |
| **Franchise application form**: the public form of task 19 (FMS-04), with the country master partner model shown as "Coming later" | Task 19 routes (`POST /v1/franchise-applications`, `/v1/me/franchise-applications/...`) | Routes and contract are on `main`; no web form yet. `/franchise-opportunities` links to `/login`. Ask the lead whether it is a web route or a Payload page (task 33). |
| **Switch screens to merged contracts** | Section 5 table | Ready now |
| **Student portal deny by default** (`TODO(M1-37)` in `portals.ts`) | Nothing | Ready now |
| **Static samples on franchise later-phase pages outside mock mode** (`TODO(M1-41)` in `laterPhase.ts`) | Nothing | Ready now |
| **`/hq/authorizations` read-only view of the real approvals** (`TODO(M1-16)`) | An API read route for task 16 | Task 16 merged, but it has no read route yet. Ask the lead. |
| **Remaining design differences from PR #88**: phone pages keep the shell top bar, while the designs give each phone page its own header with a back arrow; design menu items left out for want of a catalog code (Question bank, AI professors, Exam timetable, Academic quality, People and purchasing, AI agents); task 64 proposes their read codes (`apps/web/docs/screen-data.md`) | Task 64 merged (owner approval) | Open |
| **Text size per person**: today it is remembered per device (`localStorage`) | A profile preference in the API; no task yet | Open |
| **Task 37b items**: tenant name and type in `/v1/me`, `WWW-Authenticate` exposed by CORS, student and applicant self-scope codes in `/v1/me`, first sign-in of a new applicant, Keycloak login theme, password reset | Backend and realm work | API side in review (`feat/identity/web-sign-in-api`): each `access` entry carries `tenantName` and `tenantType`; the new top-level `selfPermissions` lists the self-scope codes (today the `applicant` role's codes for an `ivu-applicant` sign-in; the `student` codes come with task 28); CORS exposes `WWW-Authenticate`; a first `GET /v1/me` of a new applicant creates the person from the sign-up form's names, or answers 403 `identity.registration_required` (open `/register`). Web work: read these fields, place tenants by `tenantType`, add `selfPermissions` to the menus, update the contract copy in `identity.test.ts`, then remove the `TODO(M1-37b)` markers. Login theme and password reset: separate realm pull requests, not started. |
| **Task 64**: later-phase permission codes | Backend role-catalog task | Pull request open, waiting for the owner's approval. It moves the codes into `CATALOG_CODES` and opens later-phase pages by their read codes. After it merges: add the design menu items above; task 47 gives the safeguarding concerns page its own code. |

Every task also follows the other backend tasks listed in the `TODO(M1-NN)` markers: 24, 26, 27 (applicant), 25, 26, 32 (HQ), 28, 29, 31 (student), 3, 7, 23, 26 (centre). Find them with `grep -rn "TODO(M1-" apps/web/src`.

## 8. Known issues and follow-ups

- **`apps/web/.env.example` has the wrong API address.** It says `NEXT_PUBLIC_API_BASE_URL=http://localhost:3000/v1`, but `src/lib/api.ts` adds `/v1` itself, so calls would go to `/v1/v1`. Use `http://localhost:3000`. It also lacks `NEXT_PUBLIC_KEYCLOAK_ISSUER` and `NEXT_PUBLIC_FILES_UPLOAD_URL`, which `apps/web/README.md` says are there. A good first small pull request.
- **Stale text.** `apps/web/README.md` "Not done yet" still lists real sign-in, Playwright and axe, which are done. `CONTRIBUTING.md` section 4 says `packages/contracts` does not exist yet and gives a 100-character title limit; `AGENTS.md` (72 for commits, 66 for pull request titles) is correct.
- **Base UI is installed but unused.** `@base-ui/react` is a dependency, but the components in `src/design-system/` are hand-built. shadcn/ui, TanStack Table and AG Grid (named in the stack) are not installed. Ask the lead before adding any of them.
- **Step-up does not work in a real browser yet.** The API does not expose `WWW-Authenticate` through CORS, so a step-up 401 signs the person out (`TODO(M1-37b)` in `src/lib/api.ts`).
- **Tenant names.** `/v1/me` has no tenant name or type, so the app guesses the tenant type from its codes (`TODO(M1-37b)` in `portals.ts` and `AuthContext.tsx`).
- **Password reset** points to the help desk until Keycloak allows self-service reset (`TODO(M1-37b)`).
- **Applicant identity upload** is removed until a sensitive upload purpose exists (`TODO(M1-24)` in `ApplyPage.tsx`).
- **Currency exponent** is fixed in `src/lib/format.ts`; it should come from the API (`TODO(M1-44)`).
- **Staff names** in the centre staff list wait for the task 3 follow-up (`TODO(M1-3)`).
- **Invitations** are emailed to the invitee with their one-time code since Milestone 2 task 3; the API answers `token: null`, so the invitation dialog (`TODO(M1-7)` in `StaffPage.tsx`) should say the invitation was emailed instead of showing a code.
- **HQ applicant documents** show kind and file id only until task 12 adds the `nosniff` download header (owner decision 2026-12-22).
- **Many decisions are "taken under standing authority, flagged for owner review"** in `docs/00-decision-log.md` (search for "web"). The owner may still change them.

## 9. Working with the backend agents

- **Contracts first.** Every backend task merges or proposes its Zod schemas in `packages/contracts` before the endpoint code. Build your screen on mocks shaped by that contract as soon as it is merged or proposed in a pull request.
- **Need a contract change?** Do not edit `packages/contracts` on your own branch. Write in the backend task's pull request, or open an issue, with the screen, the design page and the fields you need. You may also propose the change in a small pull request; the backend owns the final shape. Record what each screen needs in `apps/web/docs/screen-data.md`.
- **Permission codes** come only from the role catalog, which the owner approves. Ask for a new code; never invent one.
- **The lead agent merges.** It runs the reviewer agents (`domain-reviewer`, `security-reviewer`), triggers the full CI on the private mirror and merges when everything is green. Answer review findings on your pull request.
- **Avoid conflicts.** Shared files (`src/features/auth/permissions.ts`, `portals.ts`, `src/lib/api.ts`, `src/mocks/server.ts`) change often. Keep pull requests small, rebase on `main` often (no force-push to a shared branch), and tell the lead when you start a task.
- **Decisions.** When the owner decides something about the frontend, it goes into `docs/00-decision-log.md` the same day, as a dated row.
