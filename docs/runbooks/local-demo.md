# Runbook: the local demo stack with real data

The whole platform on one Mac, with the web app on the real API (no mock data) and fake demo data that the seed creates through the API as the demo people. **Local development only.** Every name, email, password and one-time code here is fake and works only against the local stack.

## Start, seed, stop

Needs Docker (Compose v2), Node.js 24 and pnpm (`corepack enable`), and `pnpm install` once. From the repository root:

```sh
pnpm demo:up        # containers, migrations, OpenFGA, reference data, then API, worker and web
pnpm seed:demo      # the demo data (about 2 minutes the first time; a rerun creates nothing new)
pnpm demo:check     # optional: signs in as a few people and prints what their pages load
pnpm demo:down      # stop the API, worker, web and containers (data kept)
pnpm demo:reset --yes   # delete ALL local data and start clean (then demo:up and seed:demo)
```

`pnpm demo:up` creates the git-ignored local settings files from their examples the first time (`.env`, `.env.migrator`, `.env.refdata-sync`, and `.env.identity-jobs` with the secret Keycloak generates). It runs `pnpm dev:openfga-bootstrap` and `authz:deploy-model` once and writes their ids into `.env`. It sets local passwords for the database login roles, applies the reference data with the fake fixtures, and points the local realm's mail at Mailpit. Every step can run again. It waits while the Mac's 1-minute load is above 16 (`DEMO_MAX_LOAD` changes the limit).

| What | Where |
|---|---|
| Web app (real API) | http://localhost:3100 |
| API | http://localhost:3000 (`/health`) |
| Keycloak | http://localhost:8180 (admin console `/admin`, `KEYCLOAK_ADMIN_*` in `.env`) |
| Mail (setup and enrolment links, notifications) | http://localhost:8025 |
| Logs and process ids | `.local/demo/` (`api.log`, `worker.log`, `web.log`) |

The web app runs as `next dev` with `NEXT_PUBLIC_USE_MOCKS=false`, so a reload signs you out (tokens stay in memory only; Keycloak remembers its own session).

## Logins

Password for every account: `Demo-Local-Only-2027`. Staff sign in with **Sign in with my organisation (SSO)**; applicants and the student with **Sign in**.

| Email | Who | Role (tenant) | Second step |
|---|---|---|---|
| `hq.admin@example.com`, `hq.admin2@example.com` | HQ staff admins | `hq_staff_admin` (HQ) | security key |
| `registrar@example.com` | Registrar | `registrar` (HQ) | security key |
| `director.a@example.com`, `director.b@example.com` | Franchise directors | `franchise_director` (HQ) | security key |
| `hq.finance.approver@example.com` | HQ finance approver | `hq_finance_approver` (HQ) | security key |
| `privacy@example.com` | Privacy officer | `privacy_officer` (HQ) | security key |
| `admissions@example.com` | Admissions officer | `admissions_officer` (HQ) | one-time code |
| `hq.finance@example.com` | HQ finance officer | `hq_finance_officer` (HQ) | one-time code |
| `franchise.admin@example.com` | Franchise admin | `franchise_admin` (North) | one-time code |
| `counsellor@example.com` | Counsellor | `counsellor` (North) | one-time code |
| `finance@example.com` | Finance officer | `finance_officer` (North) | one-time code |
| `centre.manager@example.com` | Centre manager | `centre_manager` (North City Centre) | one-time code |
| `south.admin@example.com` | Franchise admin | `franchise_admin` (South) | one-time code |
| `student@example.com` | Student (admitted, in EX101, one issued invoice) | student | none |
| `applicant.offer@example.com` | Applicant with an open offer | applicant | none |
| `applicant.submitted@example.com` | Applicant, submitted | applicant | none |
| `applicant.draft@example.com` | Applicant, draft | applicant | none |
| `applicant.new@example.com` | Registered, no application yet | applicant | none |
| `operator.a@example.com`, `operator.b@example.com` | The two people who ran the HQ bootstrap runbook | none | none |

There is no teacher account: the role catalog has no teacher role (AI agents teach; `examiner` and `marker` are object-scoped roles granted per course offering or section).

**One-time code:** `pnpm demo:otp counsellor@example.com` prints the current code, and the secret if you prefer an authenticator app. The codes and security keys are derived from the email and this machine's random salt (`LOCAL_DEMO_FACTOR_SALT`, which `pnpm demo:up` writes once into `.env`); if you change the salt, run `pnpm demo:reset --yes` and seed again.

**Security key:** HQ privileged roles need a security key or passkey (phishing-resistant sign-in). `pnpm demo:browser` opens Chrome (or Playwright's Chromium) with a virtual security key that holds the demo keys of all HQ accounts: on Keycloak's "Sign in with Passkey" page it answers by itself. A normal browser cannot sign in as these accounts.

## Demo data

| Area | What the seed creates |
|---|---|
| Market | Fake country XD ("Example Demo Land") with an approved launch policy and an authorization of the fixture programme EX-CERT v2 |
| Tenants | HQ; franchises **Example North Learning Partners** (active) and **Example South Learning Partners** (active, agreement ends 2027-03-31); centre **Example North City Centre** under North |
| Academic | Calendar `DEMO-CAL`, term `T2027A` (Feb to Jun 2027, registration open), the EX-CERT intake (apply by 2027-01-25), EX101 offered |
| Catalog | North's published catalog entry, visible on the public `/programmes` page |
| Admissions | The five applicants above, at their stages; eligibility decided by the rule, identity confirmed by HQ, offer issued; the student accepted |
| Records | The student's programme enrolment and EX101 course registration |
| Finance | North's accounting periods, fee schedule `demo-fees` (approved by HQ), invoice `INV-…` issued to the student (90,000 minor units of XTS), North's fake payment provider account `acct_demo_north` |
| Leads | Three North leads: new, contacted, qualified |
| Franchise | South's open renewal case |

## Click paths

1. **Public catalogue:** open `/programmes`, filter "Studying from" XD: the North entry with its intake and deadline.
2. **Counsellor:** sign in as `counsellor@example.com` (SSO, one-time code): the centre portal opens on Leads and students with the three leads.
3. **HQ staff:** `pnpm demo:browser`, sign in as `hq.admin@example.com`: People and access, then Staff lists HQ's staff from the database; Role requests shows the grant history.
4. **Franchise network:** in the same browser, sign in as `director.a@example.com`: Franchises lists the two franchises' applications.
5. **Registrar:** in the same browser, sign in as `registrar@example.com`: Student records, then paste the student ID that `pnpm seed:demo` prints ("student S… (ID …) is registered in EX101"); the record shows the programme and the EX101 attempt; the demo seed creates no holds or exam adjustments, so those sections are empty. Search by name or number needs a list route that does not exist yet.
6. **Mail:** http://localhost:8025 shows the setup and enrolment links the worker sent through Keycloak.

## Paying an invoice with the fake provider

The stack uses the fake payment provider (`PAYMENT_PROVIDER=fake`; the real provider is not chosen yet). Sign in as `student@example.com`, open Fees and payments, choose Pay, tick the confirmation and choose **Continue to secure payment**. The fake's "hosted page" is the portal's return page, `/app/fees/return?session=<id>`, which waits for the payment. To play the provider charging the card, copy the session id from the address bar and run:

```sh
pnpm demo:pay <session id>
```

It sends the signed webhook the provider would send, through the real receive path, for exactly the amount the student confirmed. The return page then shows the receipt, and the payment appears under Payment history. Running it again for the same session does nothing.

## What the seed writes directly, and why

Everything goes through the API as the demo people, except steps that have no route yet. These follow the CMS pilot journey test (`apps/api/src/testing/cms-pilot/`):

- The first holders of HQ privileged roles: `docs/runbooks/hq-bootstrap-grants.md`, with `operator.a` requesting and `operator.b` approving each grant (no role may grant these in the application).
- The demo country, its policy and authorization, as the reference-data sync role. They are not in `apps/api/refdata/fixtures/`, which approve no country (Q-14). So, after a seed, `pnpm demo:up` applies the reference data only when its files change. If they change, it asks you to run `pnpm demo:reset --yes`.
- The franchise and centre tenants, and the franchise preconditions (approved application with its checks, a signed agreement, onboarding checklist, verified domain, staff training checks, funded teach-out plan). Domain verification needs real DNS, and the other steps need about twenty evidence uploads. The lifecycle steps themselves (contract, onboarding, activation by one director and approval by the other) use the API.
- North's accounting periods, through the finance module's own function in the built API (HQ's book setup has no route). It logs in as `app_api` with the demo finance officer as the acting person. This is a local-only exception to "never use the app_api credentials by hand" (`docs/runbooks/hq-bootstrap-grants.md`; decision log 2026-12-25): the audit event names that officer, although no request of theirs opened the periods.
- North's fake payment provider account (`acct_demo_north`), through the finance module's own function in the built API (opening a provider account has no route). It logs in as `app_api` with the demo HQ finance officer as the acting person, because only a caller whose scope holds HQ may open one; the same local-only exception as the accounting periods.
- Staff accounts: the API creates each staff person and the worker creates their Keycloak user. The seed then sets the demo password instead of the emailed setup link, and adds the demo factor once the worker's enrolment job has finished.

## Screens still on routes the API does not have

In real-API mode these calls answer 404 (or the page shows its later-phase empty state). They need either new API routes or a change in the web app (the next steps of this work):

- Staff home `GET /v1/tenants/{t}/staff/summary`.
- Student portal: `GET /v1/students/me/record`, `courses`, `courses/{id}`, `grades`, `calendar`, `up-next`, `holds`, `program-enrollments`, `emergency-contact`. The API has `GET /v1/students/me`, `/registration`, `/academic-history` and others instead.
- Applicant pages: `POST /v1/me/applications/{id}/consent`, `/offer`, `/documents/{id}/complete`, `/documents/{id}/remove`, and `GET /v1/intakes/form`.
- Others: `GET /v1/memberships`, `/appeals/{id}`, `/moderation/items`.
- Students' and applicants' menus are empty: the web app reads only `access` from `GET /v1/me`, not `selfPermissions` (`TODO(M1-37b)` in `apps/web/src/features/auth/identity.ts`).
- Staff lists show "staff member …" where the API returns no display name for the viewer.

## Troubleshooting

- **A step fails in `demo:up`:** read `.local/demo/*.log`. `pnpm dev:logs keycloak` shows the container logs.
- **The seed times out waiting for an enrolment link:** the worker is not running (`.local/demo/worker.log`), or the realm's mail server is not Mailpit (run `node scripts/local-demo/keycloak-local-setup.js`).
- **"Invalid authenticator code":** a code works once. Wait for the next 30-second code.
- **Start again from nothing:** `pnpm demo:reset --yes && pnpm demo:up && pnpm seed:demo`.
