# IVU Threat Model: Foundation (Milestone 0)

**Status:** Accepted by the owner on 2026-12-17 · **Date:** 2026-12-17 · **Milestone:** M0, task 4 (`docs/milestones/m0-foundation.md`)
**Scope:** identity (Keycloak), API and guards, authorization (OpenFGA), PostgreSQL with row-level security, audit log, outbox and idempotency, Valkey, the local stack and CI supply chain, outside integrations (payment webhooks, LTI), and the AI gateway boundary as a placeholder.
**Method:** STRIDE per component (Spoofing, Tampering, Repudiation, Information disclosure, Denial of service, Elevation of privilege). SRS v2.0 requires threat modelling as part of the secure SDLC (SEC-13).

**Short names used in this document**

| Short name | Meaning |
|---|---|
| 01 §n | `docs/architecture/01-tech-stack-and-architecture.md`, section n |
| 02 Dn | `docs/architecture/02-database-design.md`, design rule Dn |
| 03 §n | `docs/architecture/03-data-model.md`, section n |
| 04 X | `docs/architecture/04-database-review.md`, finding X (for example PR3-B2, V-N1) |
| ci.md | `docs/ci.md` from PR #4 (task 2, branch `ci/repo/pipeline`), **pending merge** |
| PR #4 decisions | Decision log rows dated 2026-12-17 recorded in PR #4 (task 2), **pending merge**: Semgrep instead of CodeQL; branch protection not enforced for now; pnpm `trustPolicy: no-downgrade`; 1-day release age and Dependabot cooldown kept |
| M0-n | Milestone 0, task n (`docs/milestones/m0-foundation.md`) |
| M1 | Milestone 1, only as far as Milestone 0 defers work to it: tasks 15–16 (AWS foundation, staging deploy), the first portals, and the production items in the milestone's "Left for later" list |
| Phase 1 / 2 / 3 | Direct franchise pilot and admissions / AI teaching and the AI gateway / assessment and grading (01 §10) |

---

## 1. Answer first: the top 10 threats

| # | Threat in plain English | Where it is handled |
|---|---|---|
| TOP-1 | **A franchise sees or changes another franchise's data** because one query, endpoint or job forgets the tenant filter. This is the threat that would end the franchise model (TEN-01, TEN-02). | Two walls: OpenFGA check on every route plus PostgreSQL row-level security (RLS) with `FORCE`; CI manifest check; cross-tenant negative tests for every endpoint and table; objects outside scope return 404. M0-7, M0-8, M0-13, M0-14. |
| TOP-2 | **The tenant context is forged or leaks:** a client sends a tenant header, a crafted value reaches `SET LOCAL`, a pooled connection keeps the last caller's scope, or a poisoned cache entry feeds the guard. | Scope only from server-side memberships; one validating helper for the context; transaction-local settings with a leak-after-rollback test; signed cached context. M0-7, M0-8, M0-12, M0-13. |
| TOP-3 | **A franchise admin pulls another franchise's student or staff member into their own scope** (fake membership, fake link, extra child tenant) and then reads their personal data. | Scope-defining tables are written only by `SECURITY DEFINER` functions that check the source (invitation accepted by the invitee, approved application, real outbox event). M0-8, M0-12 (fix V-N1, V-N2, V-N5). |
| TOP-4 | **A privileged account is taken over** (phished password, stolen session, wrong token accepted) and used to change grants, grades or money. | Phishing-resistant MFA for HQ privileged roles (decided, Q-1), MFA for other privileged roles, strict token checks, step-up login for privileged approvals, 5-minute access tokens, session revocation. M0-11. |
| TOP-5 | **Access survives revocation:** a departed staff member or an expired delegation still works through a cached context or a stale OpenFGA tuple. | `accounts.status` read from the database on every request; offboarding disables the account and ends Keycloak sessions at once; grant changes take effect within 60 s (accepted, Q-2); hourly drift repair. M0-11, M0-12, M0-13. |
| TOP-6 | **An HQ insider misuses wide access:** all-tenant scope, break-glass, bulk export, or direct database or migration access. | `scope_all` only under strict rules and audited; break-glass narrow, time-limited, two approvers; `platform_admin` has no academic or finance rights; no runtime role bypasses RLS; migration-safety checks; bulk export needs a second approver (Q-6). M0-7, M0-8, M0-12, M0-13; database activity logging and migrator credentials in an approval-gated environment come with M1. |
| TOP-7 | **The audit trail is edited, deleted or has silent gaps**, so an attack or a grade change cannot be proven (SEC-07). | Insert-only events, two-stage signed hash chain, verifier and alerts, forged-column checks. M0-9. The KMS signing key in the security/log account (Q-5), S3 Object Lock anchors and database activity logging come with M1. |
| TOP-8 | **Personal data leaks into places with weaker controls:** logs, audit details, outbox events, idempotency rows, caches, error messages, traces, backups. | IDs-only payloads, `audit.detail_schemas`, encrypted details, pino redaction, column classification tags with a CI check, per-person encryption for the listed tables. M0-6, M0-7, M0-9, M0-10, M0-12, M0-14. |
| TOP-9 | **The build is poisoned or a secret leaks:** malicious npm package, hijacked GitHub Action, committed key, or a merge without green checks. | pnpm release-age and build-script rules, pinned actions, gitleaks, Semgrep, dependency audit, SBOM. M0-2 (PR #4, pending merge). Branch protection is an accepted risk until the owner buys the GitHub plan (owner decision 2026-12-19, Q-7); the current control is the local-CI merge gate (`CONTRIBUTING.md` section 2). Signed builds with the M1 deploy. |
| TOP-10 | **AI crosses a wall:** prompt injection, retrieval of another tenant's or student's data, a tutor reaching exam answers, or an agent tool that writes grades. | Placeholder now. Database roles and policies for AI are already designed (02 D17, 03 §2.19.2, §2.19.9); the gateway controls are built in Phase 2 and the exam-key controls in Phase 3 (SEC-09, SEC-10, TEN-03, AI-TEACH-08). |

Milestone 0 runs only locally with fake data, so the real exposure today is low. The point of this model is that the walls are built and tested now, before the first real tenant.

---

## 2. System context and trust boundaries

```mermaid
flowchart LR
  subgraph Z0["Internet - untrusted"]
    STU["Student or applicant browser"]
    FST["Franchise staff browser"]
    HQS["HQ staff browser"]
    FIDP["Franchise identity provider - later"]
  end
  subgraph Z1["Identity zone"]
    KC["Keycloak realm: login, MFA, sessions"]
  end
  subgraph Z2["Application zone - one cell"]
    API["NestJS API: token check, context, permission guard"]
    WRK["Workers: jobs, outbox relay, audit sealer, drift check"]
  end
  subgraph Z3["Authorization zone"]
    FGA["OpenFGA store and model"]
  end
  subgraph Z4["Data zone - one cell"]
    PG[("PostgreSQL: RLS, definer functions, audit, outbox")]
    VK[("Valkey: context cache, BullMQ jobs")]
    KS[("Key store and KMS: person keys, HMAC and signing keys")]
    OBJ[("S3 and SNS/SQS - LocalStack in M0")]
  end
  subgraph Z5["AI boundary - placeholder, Phase 2"]
    AIGW["AI gateway and agent runtime"]
    LLM["Model provider: Bedrock first"]
  end
  subgraph Z6["Build and supply chain"]
    DEV["Developer machine and AI coding agents"]
    GH["GitHub repository and Actions CI"]
    PKG["npm registry, actions, container images"]
  end

  STU -- "OIDC code + PKCE" --> KC
  FST -- "OIDC code + PKCE" --> KC
  HQS -- "OIDC + MFA" --> KC
  FIDP -. "federation, later" .-> KC
  STU -- "HTTPS + access token" --> API
  FST -- "HTTPS + access token" --> API
  HQS -- "HTTPS + access token" --> API
  API -- "JWKS, session check" --> KC
  API -- "Check, ListObjects" --> FGA
  API -- "service login role + SET LOCAL scope" --> PG
  API -- "context cache" --> VK
  API -- "wrap and unwrap keys" --> KS
  API -- "files" --> OBJ
  WRK -- "own login roles" --> PG
  WRK -- "tuple sync, drift repair" --> FGA
  WRK -- "publish events" --> OBJ
  WRK -- "jobs" --> VK
  WRK -- "sign seals" --> KS
  API -. "Phase 2" .-> AIGW
  AIGW -- "filtered retrieval" --> PG
  AIGW -- "redacted prompt" --> LLM
  PKG -- "packages, actions" --> GH
  PKG -- "packages, images" --> DEV
  DEV -- "pull requests" --> GH
  GH -. "deploy, M1" .-> API
```

**Trust boundaries** (a line where data or control passes between parties that trust each other differently):

| ID | Boundary | What crosses it | Main rule |
|---|---|---|---|
| TB1 | Internet → API | Requests with bearer tokens | Everything from the client is untrusted, including any tenant ID, header or correlation ID (TEN-01). |
| TB2 | Internet → Keycloak | Passwords, MFA codes, federation assertions | Only Keycloak handles credentials; IVU stores only `(idp_issuer, idp_subject)` (03 §4.2). |
| TB3 | API → OpenFGA | Permission checks; tuple writes from the sync worker only | OpenFGA is a projection of `core`, never the source of truth (02 D16). |
| TB4 | Services → PostgreSQL | SQL under one login role per service | RLS is the last wall; no runtime role bypasses it (02 D3, D17). |
| TB5 | Services → Valkey | Cached auth context, job payloads | The cached context feeds the guard and the `SET LOCAL` scope, so it is signed by the API and verified on read; job payloads are re-checked against the database (section 4.7). |
| TB6 | Cell → AI gateway → model provider | Prompts, retrieved chunks, tool calls, model output | Model output is untrusted input; AI never writes official records (ADR-006, SRS §2). |
| TB7 | Supply chain → repository and CI | Packages, actions, images, code from people and AI agents | Nothing reaches `main` except through a pull request with green checks (AGENTS.md §6, ci.md). |
| TB8 | Franchise tenant ↔ franchise tenant, and franchise ↔ HQ | Logical walls inside one database | Tenant and student scope come from server-side memberships and links only (02 D3, D4). |
| TB9 | Outside systems → integrations | Payment webhooks, LTI launches and score posts | The tenant comes from a registered provider account or LTI deployment, never from the message (section 4.10). |

---

## 3. Assets and data classification

### 3.1 Classification levels

Five levels. Every database column carries exactly one D18 tag (`COMMENT ON COLUMN … IS 'class=…'`), and each human-managed file carries `core.files.classification` (03 §2.2). This table shows how the levels map to both.

| Level | D18 column tags | `files.classification` | IVU examples | Handling rule |
|---|---|---|---|---|
| **Public** | `public` | `public` | Published program catalogue, public website pages, verified centre directory (FMS-04), credential verification result | May be published, but only after approval (OPS-10). Protect integrity, not secrecy. |
| **Internal** | `internal` | `internal` | IDs and codes, tenant tree, role catalogue, course offering schedules, audit event metadata, outbox event types, operational metrics without personal data | Staff and services only; never published. Default encryption at rest and TLS. Allowed in logs, plain audit `details` (only through `audit.detail_schemas`) and outbox payloads. |
| **Confidential** | `confidential`, `pii`, `exam_content` | `confidential` | Student records, enrollments, grades and grade revisions, submissions, AI conversations, personal data in `core.person_pii` and `admissions.leads`, franchise contracts and due-diligence files, invoices, ledger entries, payment provider references, payout bank account details (Q-8); **item bank and answer keys** (`exam_content`) | Need-to-know through tenant, student or object scope (RLS + OpenFGA). Never in plain form in logs, audit, outbox, idempotency rows, caches or traces: IDs only, or ciphertext under the person key (02 D12, D14). The tables listed in 3.2 as per-person encrypted use the person's data key with keyed blind indexes; the rest of this level (grades, enrollments, attendance, tickets) is plaintext in the database and protected by RLS and storage encryption only. Payout bank account details are encrypted in the application, and a change needs two approvers (FINF-05). Exports need a permission and an audit event; bulk exports need a second approver (Q-6). Not in non-production except synthetic data (SRS §2). `exam_content`: item authoring only on `app_api_hq`; only `app_ai_grader` and `app_scoring` have `USAGE` on `assessment_secure` (02 D2, D17); the tutor role's IAM is denied the item S3 prefix. Payment card numbers never reach IVU (hosted checkout, SRS §19). |
| **Sensitive** (special category) | `sensitive` | `sensitive` | Safeguarding and counselling notes, accommodations and disability information, identity verification and biometric evidence (02 D15). Financial-aid evidence (Q-9, decided 2026-12-20) | Everything for confidential, plus: stored only in the `sensitive` schema with envelope encryption under a KMS key for that data class (02 D15, SRS §16); sensitive S3 objects use the same per-class KMS key and their own prefix; access by assignment only; every read goes through a `SECURITY DEFINER` function that writes an audit event (03 §4.3 layer 4); never sent to analytics (CDC drops it, 02 D22); no AI processing unless an approved purpose allows it, and no inference of sensitive traits (AI-TEACH-04). |
| **Secret** | none: never stored as readable data | none: never stored as a file | KMS keys, person data keys (DEKs), HMAC keys for blind indexes and `identity_hmac`, audit signing key, credential signing key, cache-signing key, database passwords, Keycloak client secrets, OpenFGA API keys, webhook signing secrets, model provider keys, invitation tokens | Only in AWS Secrets Manager, KMS or the key store (02 D14); locally only in an untracked `.env` with fake providers (AGENTS.md §6). Never in the repository, database (except as a hash or wrapped key), logs, tickets or chat. Short-lived where possible (SEC-04), rotated, least privilege, use logged (CloudTrail with M1). gitleaks and the pre-commit guardrail block commits. |

Notes:
- `pii` and `exam_content` are tags inside the confidential level because they need extra handling (encryption under the person key; the `Gx` role allowlist). CI fails on an unclassified column (02 D18; M0-7).
- `person_id` and `student_id` are **pseudonymous personal data** under GDPR: they are not names, but they point to a person. Logs and audit rows that hold them fall under data-subject requests and retention rules.
- `files.classification` gets an `exam_content` value when the assessment module adds item uploads (decided, Q-4). Until then item bodies never go into `core.files`; they rely on the `assessment/items/` prefix rule (02 D17).
- Course content assets use their own label (`content_assets.classification`: `learning`, `assessment`, `restricted`, 03 §2.5). Only `learning` may be embedded for AI retrieval (02 D17); `assessment` and `restricted` are handled as confidential with `exam_content` rules.

### 3.2 Where personal data sits and how it is protected

| Place | Tag | Protection | Source |
|---|---|---|---|
| `core.person_pii`, `admissions.leads`, `ai.learner_memory` | `pii` | Encrypted in the application (`person_pii` and `learner_memory` under the person's data key, so crypto-shredding covers them; leads encrypted and kept with the franchise) | 02 D14, 03 §2.10 |
| `sensitive.*` and sensitive S3 objects | `sensitive` | Envelope encryption under the per-class KMS key; audited reads | 02 D15 |
| `finance.invoice_bill_to` | `pii` | Legal-retention copy kept for the tax period, **outside the erasure path** | 02 D14 |
| AI payloads in S3 (`ai/{tenant_id}/…`) | `pii` | Per-tenant SSE-KMS key, not the person key; erased by its own DSR task | 02 D11, D14 |
| `persons.identity_hmac`, `email_hmac`, `phone_hmac`, `value_hmac`, and the copy in the control-plane student index | `pii` | Keyed HMAC; the HMAC key stays outside the database roles' reach (key store, KMS-backed rotation); cleared on erasure | 02 D14, D23 |
| `audit.events.src_ip_enc`, `user_agent_enc` | `pii` | Encrypted under a monthly security-context key destroyed after 13 months | 02 D12 |
| `status_history.reason` and other free-text reasons | `pii` | May hold personal data; treated as `pii`; prefer reason codes | 02 D8 |
| Grades, enrollments, attendance, tickets | `confidential` | Plaintext in the database; RLS, storage encryption, backups encrypted | 02 D3, D24 |
| Logs, traces with `person_id` | `internal` + pseudonymous | Redaction of direct identifiers; retention limit; included in data-subject requests | 01 §12 #11, NFR-10 |

### 3.3 Key assets of the foundation

| Asset | Level | Why it matters |
|---|---|---|
| Tenant tree (`core.tenants`, `tenant_parents`, `tenant_closure`) | Internal | Decides every tenant scope. Integrity is the asset. |
| Memberships, role grants, student and person links | Internal (IDs) | Decide who sees whom. Integrity is the asset (02 D3 scope-defining tables). |
| `core.person_pii`, `admissions.leads` | Confidential (`pii`) | Personal data of students, applicants and staff. |
| Audit events, chain entries, seals | Internal (details encrypted) | Evidence for SEC-07 and for regulators. Integrity and completeness are the asset. |
| OpenFGA model and tuples | Internal | A projection of grants; a wrong tuple is an access grant. |
| Auth context cache and job queue in Valkey | Internal | Feed the guard, the database scope and the workers. |
| Keys and secrets | Secret | Unlock everything above. |
| Source code, migrations, lockfile, CI workflow | Internal | Control what runs in production. |

---

## 4. STRIDE per component

**Rating.** Likelihood (L) and impact (I) are rated **before** the planned control, as High, Medium or Low. Likelihood: H = tried against any multi-tenant SaaS, or easy to get wrong in code; M = needs a specific bug or an insider position; L = needs privileged infrastructure access. Impact: H = cross-tenant breach, academic or financial integrity loss, or a notifiable privacy incident; M = one tenant or one user, or availability; L = minor. Residual risk is in section 7.

### 4.1 Keycloak and sign-in (IDN)

| ID | STRIDE | Threat | L | I | Existing control | Gap | Owner |
|---|---|---|---|---|---|---|---|
| IDN-1 | S | Credential stuffing or phishing of a privileged staff account (SEC-01). | H | H | MFA for every role with `requires_mfa` (03 §4.1, §4.5); phishing-resistant MFA (passkeys or security keys) for HQ privileged roles (Q-1, decided); Keycloak brute-force detection with temporary lockout (M0-11); 5-minute access tokens, rotating refresh tokens (03 §4.2). | None once built. | M0-11 |
| IDN-2 | S | A forged or wrong token is accepted: wrong issuer or audience, `alg` confusion, a token issued to another client, an ID token used as an access token. | M | H | Tokens verified with `jose` against Keycloak JWKS; the guard pins `iss`, `aud`/`azp` (set by an audience mapper), the allowed algorithms and a small clock skew, and checks `typ` to reject ID tokens; negative tests for wrong issuer, audience and `typ` (M0-11). | None once built. | M0-11 |
| IDN-3 | E | Account takeover through registration or linking: someone registers or links an account under another person's email, or self-registration hands out a staff role. | M | H | Accounts keyed by `(idp_issuer, idp_subject)`, never by email (03 §4.2). Realm (M0-11): registration only on the applicant client, with a verified email before any person row exists; registration never grants a staff role; no automatic account linking by email (all built, M0-11). | CAPTCHA keys and the registration rate limit are not on yet: **moved to Milestone 1 by owner decision on 2026-12-18**, required, before public registration opens (reCAPTCHA is in the registration flow, disabled locally). | M0-11; M1 if the owner agrees |
| IDN-4 | S, E | A stolen session or refresh token keeps working after logout, password reset or offboarding (OPS-05, TEN-04). | M | H | `accounts.status` read from the database on every request, never from the cache; offboarding disables the account and ends the person's Keycloak sessions at once (Q-2, decided; 03 §4.2); session revocation check on every request (M0-11): a server-side denylist keyed by Keycloak `sid` plus a per-account "tokens issued before" cut-off, read through the `IdentityStore` port (no introspection call per request); access tokens live 5 minutes. | The store and its feed from Keycloak (back-channel logout or events), and ending sessions on offboarding and on the first MFA-role grant, are built in M0-12. | M0-11, M0-12 |
| IDN-5 | T, E | Realm changed by hand: a new client with wildcard redirect URIs, MFA turned off, an extra realm admin. | M | H | Realm configuration as code; exact redirect URIs; admin events on (M0-11). | Drift check between code and the live realm once a shared environment exists. | M0-11; task 16 (M1) |
| IDN-6 | R | A user denies a login or an action done in their session. | M | M | Audit events record session, auth method and MFA level (02 D12). | Keycloak login and admin events are not yet exported to a SIEM. | SIEM ("Left for later", M1 or M2) |
| IDN-7 | D | Login floods, or deliberate lockout of victims through brute-force protection. | M | M | Brute-force settings in the realm now, with temporary lockout and backoff, never permanent (M0-11); CAPTCHA and rate limit on registration. | Edge rate limits (WAF, SEC-06). | M0-11; task 16 (M1) |
| IDN-8 | I | Account enumeration through login, reset or registration messages. | H | L | Login errors are Keycloak's generic "Invalid username or password" (also while locked out). Realm message overrides (`localizationTexts`) replace "email already exists" and "username already exists" on registration with a generic text (verified live, M0-11). Password reset is off (`resetPasswordAllowed: false`). | A failed registration still differs from a successful one, so enumeration through registration stays possible at low rate; CAPTCHA and the rate limit (IDN-3, Milestone 1) limit it. Check the reset messages when reset is turned on. | M0-11 |
| IDN-9 | E | A service token is used on a person route, or a person token on a service route, to borrow the other's rights. | M | H | Separate audiences for person and service clients; the guard refuses a service token on person routes and the reverse (M0-11; 03 §4.1). | None once built. | M0-11 |
| IDN-10 | E | A hijacked but still valid session approves a privileged grant, a break-glass request or a role change. | M | H | Step-up login for privileged approvals: the guard requires a recent `auth_time` (`max_age`) and the required `acr` (M0-11); asking for the removal of an HQ privileged holder needs a fresh MFA sign-in, and approving or refusing it a fresh phishing-resistant sign-in whatever the decider's level (M1-4). | RR-8 (lockout by one staff administrator, limited). | M0-11, M1-4 |
| IDN-11 | S, E | Future federation: a franchise identity provider claims MFA it did not do, or issues identities that join another tenant (Q-3). | M | H | No franchise identity providers in the pilot (Q-3, decided). When added: trust `acr`/`amr` only if Keycloak ran the MFA step; bind `idp_issuer` to its tenant in `core.accounts`; `core.accept_invitation()` refuses an issuer that does not match the inviting tenant; never link by email. | Built with federation. | Federation milestone (after the pilot) |
| IDN-12 | I | An invitation token leaks through a URL in logs, browser history or the `Referer` header, and someone else accepts the invitation. | M | H | Only a hash of the token is stored; acceptance only in the invitee's own session with a matching email (02 D3). Acceptance by `POST` (token never in a logged URL) and `Referrer-Policy: no-referrer` on the invitation page (M0-12). Built in M1-2 as `POST /v1/invitations/accept`: token in the body only, `no-store` and `no-referrer`, the same 404 for an invalid and a wrong-person token, the wrong-person attempt audited. | Timing: a wrong-person token takes longer to answer than an invalid one (the audit write and a second call), so a caller could tell "valid token, not mine" from "invalid". Accepted: it needs the 256-bit token itself, which already belongs to that invitation, and gains nothing beyond what the holder knows (M1-2 review N2). | M0-12, M1-2 |

### 4.2 API and guards (API)

| ID | STRIDE | Threat | L | I | Existing control | Gap | Owner |
|---|---|---|---|---|---|---|---|
| API-1 | E | Client supplies a tenant ID (header, query, body) and the API uses it as scope (TEN-01). | H | H | Scope only from server-side memberships, never headers (03 §4.3, AGENTS.md §4). Test: forged header ignored (M0-12). | Request schemas must never accept a field that sets scope. | M0-12, M0-14 |
| API-2 | E, I | Insecure direct object reference: another tenant's object ID in the URL. | H | H | OpenFGA object check plus RLS returns no row; objects outside the caller's scope return **404, not 403** (decided 2026-12-17; 03 §4.3); cross-tenant negative tests (M0-8, M0-14). | None once built. | M0-14 |
| API-3 | E | A route ships without a permission rule, or a guard is bypassed. | M | H | Deny-by-default guard; CI fails on a route with no declared permission (M0-13, SEC-02). | Keep an explicit list of public routes (today only `/health`). | M0-13 |
| API-4 | T | Bad input: mass assignment (`status`, `approved_by`, `tenant_id`), oversized bodies, unexpected keys (SEC-05). | H | M | Zod schemas that reject unknown keys; body size limit per route (M0-14); parameterised queries; column-level grants (02 D12). | None once built. | M0-14 |
| API-5 | I | Error responses or logs reveal SQL errors, constraint names, stack traces or personal data. | M | M | Standard error shape (RFC 9457 problem details, M0-14): fixed codes, refused fields by path and issue code only, a 500 carries only the correlation ID (tested); database refusals map to fixed codes; pino secret redaction (M0-6, NFR-10). | None once built. | M0-6, M0-14 |
| API-6 | R, T | Client-supplied correlation ID with line breaks or huge values pollutes logs or links unrelated events. | M | M | The server always generates and stores its own correlation ID; a client value is kept only as a separate field and only if it matches a strict pattern (M0-6). | None once built. | M0-6 |
| API-7 | D | One tenant floods requests, runs expensive lists or `ListObjects` calls, or fills the job queue, and slows the rest (TEN-08). | M | M | Rate limits per principal (before the policy guard) and per authorized tenant, fixed one-minute windows in Valkey, 429 with Retry-After, fail open if Valkey fails; keyset pagination with a maximum page size of 100 (M0-14, 02 D19); `statement_timeout`; BullMQ tenant fairness (M0-10); `ListObjects` result and time caps (M0-13). | Edge rate limits (WAF, SEC-06). | M0-10, M0-13, M0-14; task 16 (M1) |
| API-8 | S | Cross-site requests once browser portals call the API. | L | M | Bearer tokens with PKCE, not cookies (SRS §19). Direct CORS with an exact per-environment origin list from validated config (no `*`, `null` or patterns; production refuses http and localhost), bearer only, no credentials, fixed allowed and exposed headers, max age 600 s, `Vary: Origin` on every response; a disallowed origin gets no CORS header (decision log 2026-12-19; built in M0-14, `platform/http/cors.ts`, tested). | CSRF tokens if a cookie-based layer is ever added in Next.js. | M0-14 |

### 4.3 OpenFGA (FGA)

| ID | STRIDE | Threat | L | I | Existing control | Gap | Owner |
|---|---|---|---|---|---|---|---|
| FGA-1 | E | Tuples written outside the sync path (a compromised service or a person adds `member` of another tenant). | L | H | API authentication on, even locally (M0-3); tuples generated only from `core.role_grants` through the outbox; hourly drift check repairs and alerts (02 D16, M0-13). | OpenFGA preshared keys are **not limited by method**: any key holder can call `Write`. M0-13 gives the API, the sync worker and the model deployment separate keys, keeps each key out of the other processes and lets only `platform/authz/openfga` call OpenFGA (ESLint); the hourly drift check deletes every tuple the generator did not produce, of any type (the module-owned allowlist is empty in Milestone 0), and alerts `authz-foreign-tuple` on each tuple of a type the sync never writes (decision log 2026-12-19). Milestone 1 task 5 adds server-side per-method limits: OpenFGA's access control (experimental feature `enable-access-control`, OpenFGA v1.23.1) with Keycloak client-credentials tokens replaces the preshared keys; the API's client is `reader` only (no Write, no model writes), the sync worker's `reader` and `writer` (no model writes), the deploy client `model_writer` only, and nobody is admin; the API and the worker refuse to start unless the server refuses them those methods. Residual: the API's `reader` role also allows Read, ReadChanges, Expand and ListUsers, so a stolen API secret can list the store's tuples of every tenant (no writes); the feature is experimental (fallback, if it fails review or a later OpenFGA drops it: a proxy allowing only `Check`, `BatchCheck`, `ListObjects` and `ReadAuthorizationModel` for the API's client); anyone with the OpenFGA datastore credentials can start the bootstrap server (access control off) and change the grants (decision log 2026-12-21). | M0-3, M0-13, M1-5 |
| FGA-2 | E | Model error or unreviewed model change: a relation inherits too far (a franchise admin reaches a sibling franchise) or a break-glass condition has no expiry. | M | H | Model tests in CI; escalation tests; `authorization_model_id` pinned on every check; models deployed only from CI; a model-diff test (M0-13); `/authz/` is a CODEOWNERS path (PR #4, pending merge). | None once built. | M0-13 |
| FGA-3 | E | Stale allow after revoke or expiry (TEN-04, OPS-05). | M | H | Grant changes take effect within 60 s at p99 (accepted, Q-2); outbox lag alert at 30 s; cache expiry at the earliest `valid_to` (02 D16); account status read on every request (IDN-4). | None. | M0-13 |
| FGA-4 | I, E | Condition context (time, purpose, IP) supplied by the caller in a conditional check. | M | H | Condition parameters are set only by the server (M0-13). | None once built. | M0-13 |
| FGA-5 | R | Denied checks leave no trace, so probing is invisible. | M | M | Denied checks written to the audit log (M0-13, 02 D12). | Alert on spikes of denials per principal. | M0-13; SIEM ("Left for later") |
| FGA-6 | D | OpenFGA down or slow, or overloaded by `ListObjects`, so every request fails. | M | M | Guard fails closed (deny); `ListObjects` result and time caps (M0-13). | High availability for NFR-01. | M0-13; task 16 (M1) |

### 4.4 PostgreSQL, row-level security and SECURITY DEFINER functions (PG)

| ID | STRIDE | Threat | L | I | Existing control | Gap | Owner |
|---|---|---|---|---|---|---|---|
| PG-1 | I, T | A new table without RLS, `FORCE` or a policy; a `FOR ALL` policy; a view without `security_invoker` (TEN-02). | H | H | CI manifest check for every table, kind and policy (02 D3; M0-7). | None once built. | M0-7 |
| PG-2 | E | A runtime login role that bypasses RLS (table owner, `BYPASSRLS`, superuser, `rds_superuser`), or `app_migrator` used at runtime. | M | H | CI checks every login role in 02 D17; CI fails if a runtime config names `app_migrator` (04 PR3-S9). | None. | M0-7 |
| PG-3 | T, E | SQL injection through the tenant-context helper, which builds `SET LOCAL` as a string. | M | H | One helper validates every value against the UUID pattern; lint bans `SET LOCAL` and `set_config` elsewhere (02 D21). | None. | M0-7 |
| PG-4 | I | Context leaks through a pooled connection (survives a rollback or an error), or a worker runs with the wrong or empty scope. | M | H | Transaction-local settings; leak-after-rollback test (02 D21, M0-8); `app_worker` sets context per unit of work and never uses `scope_all` (02 D17). | None. | M0-8, M0-10 |
| PG-5 | E | `SECURITY DEFINER` abuse: `search_path` hijack, scope taken from a parameter, `PUBLIC` execute, an owner with too many rights. | M | H | Five definer rules and a `pg_proc` CI check (02 D3, 04 PR3-S7). | None. | M0-7 (check); M0-8, M0-12 (functions) |
| PG-6 | E | Scope-defining tables written outside their protected path: a membership or link for another franchise's person, an extra child tenant, a forged source event (FMS-01, OPS-06). | M | H | App roles have `SELECT` only; functions check the source; `scope_defining` flag in CI (02 D3; 04 PR3-B2, V-N1, V-N2, V-N5). | None. | M0-8, M0-12 |
| PG-7 | I | A child partition is queried directly, so the parent's RLS does not apply. | L | H | No grants on child partitions; no `ALTER DEFAULT PRIVILEGES` to app roles; hourly grant check (02 D3). | None. | M0-7 (check), M0-10 (hourly schedule) |
| PG-8 | I | Side channels: unique-constraint errors or timing reveal another tenant's rows. | M | M | `tenant_id` in every primary and unique key (02 D3). | Generic error mapping (API-5). | M0-8, M0-14 |
| PG-9 | T | One module writes another module's tables and widens the blast radius of a bug. | M | M | No cross-schema foreign keys; test guard against cross-module statements, except `INSERT INTO audit.events` (02 D9; M0-7). | None. | M0-7 |
| PG-10 | I | A database dump, snapshot, backup or restore side-cluster exposes personal data. | M | H | Per-person encryption only for `person_pii`, `leads`, `learner_memory` and `sensitive.*` (02 D14, D15); `restore_*` schemas have no app grants (02 D24). **Grades, enrollments, attendance, tickets and `invoice_bill_to` are plaintext** in a dump; AI payloads in S3 use per-tenant keys. Blind-index HMACs of low-entropy values (phone numbers) can be brute-forced if the HMAC key leaks: the key stays outside every database role's reach (key-store interface, M0-12). | Restrict snapshot sharing and cross-account copies; limit who can open a restore side-cluster; KMS-backed HMAC key rotation. | M0-12; tasks 15–16 and the disaster recovery work ("Left for later", M1) |
| PG-11 | D | A long transaction holds the `xid8` horizon (audit and outbox stall), or the academic RLS policy is slow at scale. | M | M | `idle_in_transaction_session_timeout` on every login role and an alert on a transaction open longer than 5 minutes (M0-7); task 8 records `EXPLAIN` plans for the academic policy on fixture tables. | The academic RLS load test (20,000 students, 2 million attempts, p95 under 50 ms) ran on 2026-12-21 (Milestone 1 task 8, `test:load`): met with the array policy for keyed queries; an unkeyed list over a 20,000-student franchise stays slow (p95 0.35 to 1 s), so such lists go to reporting. Not in CI: re-run after a policy, view, link or `S` index change. | M0-7, M0-8, M0-10 (scheduled long-transaction alert); M1-8 (Q-10) |
| PG-12 | I | The duplicate-lead check is used as an enumeration oracle: create a lead with a guessed email or phone, check it, learn whether another franchise has that person (OPS-02). | H | M | Takes only the caller's own lead; returns only `{duplicate, dispute_id}`; 20 calls per tenant per minute and 3 per lead per day; audited (02 D3, D14). | A daily cap per tenant; a check only after first-contact evidence on the lead; an alert on "create then check" within minutes; `dispute_id` reveals nothing about the other tenant. | Phase 1 (admissions) |
| PG-13 | E, T | Migration-time privilege: a migration runs as the table owner and can turn off RLS, `FORCE`, triggers, change roles or grant rights. | M | H | Migration-safety CI checks (M0-7): required review on migrations (`/apps/api/db/` is a CODEOWNERS path, PR #4, pending merge); CI flags `DISABLE TRIGGER`, `NO FORCE`, `ALTER ROLE`, `GRANT` and `DO` blocks; the schema-snapshot diff (02 D20) shows every change. | Migrator credentials only in an approval-gated deploy environment. | M0-7; task 16 (M1) |

### 4.5 Audit log and sealer (AUD)

| ID | STRIDE | Threat | L | I | Existing control | Gap | Owner |
|---|---|---|---|---|---|---|---|
| AUD-1 | T | An event is changed or deleted through an app role. | M | H | App roles have `INSERT` only; sealed chain; verifier alerts on a break (02 D12; M0-9; SEC-07). | None. | M0-9 |
| AUD-2 | T, R | Forged insert-time columns (`writer_xid`, a back-dated `id`) slip an event into a sealed range or hide its order. | M | H | Column grants exclude them; `BEFORE INSERT` trigger refuses forgeries (02 D12; 04 PR3-S5). | None. | M0-9 |
| AUD-3 | T | A database superuser or table owner rewrites events, chain entries and seals together. | L | H | Seals signed with an asymmetric key the database does not hold; hourly anchors in S3 Object Lock (02 D12). The signing key is a KMS key in the security/log account, and database administrators get no signing rights on it (Q-5, decided). | In M0 the signer is a local fake and there are no anchors, so this attack is not detectable yet. | M0-9 (signer interface); task 15 (M1, KMS key); anchors and database activity logging ("Left for later") |
| AUD-4 | R | Missing events: a code path forgets to audit; the sealer stops. | M | M | Denied outcomes logged (M0-13); alert on any event unsealed after 10 minutes (02 D12); definer functions must audit (02 D3 rule 5). | A test per state-changing endpoint that asserts its audit action. | M0-9, M0-14 |
| AUD-5 | I | Personal data stored in audit `details`; IP addresses kept forever. | M | M | Plain `details` only for registered schemas; otherwise encrypted under the subject's person key; IP and user agent under a monthly key destroyed after 13 months (02 D12; 04 PR3-S14). | None. | M0-9 |
| AUD-6 | I | One tenant's auditor reads another tenant's audit stream. | L | M | `app_audit_reader` with the D3 scope rules (02 D12, D17). The first audit read, the affected-tenant query (Milestone 1 task 48), opens only for a standard HQ grant of a role holding `audit.event.read` (only `security_auditor`), reads in the caller's own scope (never `scope_all`), returns tenant IDs and counts only and audits every run before answering. | A general per-tenant audit read API is built later. | M0-9 (policy); M1-48 (incident query); audit read API with its module |
| AUD-7 | D | Audit flooding with denied requests or bad webhooks to bloat storage or bury a real signal. | M | M | Rate limits (M0-14): the per-principal limit runs before the policy guard, so denials beyond it are refused with 429 before any audit write (tested); webhook rate limit before provider lookup (INT-1). | Repeated identical denials from one source aggregated with a count, with an alert on spikes; SIEM. | M0-14; SIEM ("Left for later") |

### 4.6 Outbox and idempotency (OBX)

| ID | STRIDE | Threat | L | I | Existing control | Gap | Owner |
|---|---|---|---|---|---|---|---|
| OBX-1 | S, T | A forged event: a row in an outbox, or a message on the bus, that a consumer trusts (for example a fake `StudentEnrolled` used to create a person link). | M | H | Each module writes only its own outbox; `actor_id`, `id` and `writer_xid` set by defaults; `core.apply_person_link()` re-reads the source outbox row and checks type, tenant and person (02 D3, D13; 04 V-N2). | Consumers on SNS/SQS accept only their expected topics (IAM per topic). | M0-10; task 15 (M1) |
| OBX-2 | I | Personal data in event payloads reaches the broker and its logs. | M | M | Thin events with IDs only (02 D13). | A test that event schemas hold only IDs and codes. | M0-10 |
| OBX-3 | T | A transaction that commits late is skipped, so a revocation never reaches OpenFGA. | M | H | `xid8` horizon cursor; late-commit test (02 D13; M0-10). | None. | M0-10 |
| OBX-4 | T | A replayed message is applied twice. | H | M | At-least-once delivery; consumers deduplicate on the event `id` (02 D13). | None. | M0-10 |
| OBX-5 | I, E | Idempotency key reuse: one user replays another user's key to learn their result or block their request (SRS §19). | M | M | Keys scoped by `(tenant_id, principal_id, key)`; request hash returns 422 on a different body; no response body stored (02 D13). | None. | M0-10 |
| OBX-6 | D | Floods of unique keys grow the idempotency table. | M | L | Rate limits; a retention period for `idempotency_keys` set in M0-10. | None once built. | M0-10 |

### 4.7 Valkey cache and queues (VK)

| ID | STRIDE | Threat | L | I | Existing control | Gap | Owner |
|---|---|---|---|---|---|---|---|
| VK-1 | E | Context cache poisoning: whoever can write to Valkey can give a session any tenant scope. RLS does **not** stop this, because the guard builds `SET LOCAL` from the cached context. | M | H | The cached context is signed with an API-only key over principal, session ID, scope and expiry; the API verifies the signature on every read and reloads from the database on failure (M0-13); one Valkey ACL user per service, with a password and key-prefix limits (M0-3); short lifetime `min(60 s, earliest valid_to)` (02 D16). | TLS and IAM auth on ElastiCache. | M0-3, M0-13; task 16 (M1) |
| VK-2 | E | BullMQ job injection: a job payload names a tenant or a person and the worker acts on it. | L | H | Worker sets tenant context per unit of work (02 D17); jobs carry IDs only and the worker re-reads the source row under RLS before acting, never taking scope from job data alone (M0-10). | None once built. | M0-10 |
| VK-3 | I | Cache keys without a tenant or principal part return one tenant's data to another (TEN-02). | M | H | Tenant-tagged cache keys (01 §7); one cache-key helper that builds keys from the verified context, and a lint ban on raw keys (M0-13). | None once built. | M0-13 |
| VK-4 | I | Personal data in cache entries or Valkey snapshots. | M | M | IDs-only rule for caches (02 D14). | None. | M0-13 |
| VK-5 | D | Memory full: with `noeviction`, writes fail and jobs stop. | M | M | `noeviction` policy (01 §12 #3). | Memory alarms; queue length limits. | Task 16 (M1) |

### 4.8 Local stack, CI and supply chain (SC)

| ID | STRIDE | Threat | L | I | Existing control | Gap | Owner |
|---|---|---|---|---|---|---|---|
| SC-1 | T | A malicious or hijacked npm package (SEC-13). | H | H | `minimumReleaseAge` 1440 min strict, `blockExoticSubdeps`, `strictDepBuilds`, only `@swc/core` may run install scripts, exact versions (decision log 2026-12-16); `trustPolicy: no-downgrade`, frozen lockfile, `pnpm audit`, SBOM (ci.md and PR #4 decisions, pending merge). | SBOM is not signed; no egress limits on CI runners. | M0-2; M1 deploy |
| SC-2 | T | A compromised GitHub Action or scanner image. | M | H | Actions pinned to commit SHAs; images pinned by digest; read-only workflow token; Semgrep instead of CodeQL (ci.md and PR #4 decisions, pending merge). | Semgrep rules fetched unpinned; Semgrep digest and gitleaks version reviewed only quarterly by hand. | M0-2 |
| SC-3 | I | A secret is committed. | M | H | Pre-commit guardrail; gitleaks over full history with inline allows ignored; Claude deny rules (AGENTS.md §9; ci.md). | Turn on GitHub push protection when the plan allows. | M0-2 |
| SC-4 | E, T | Code reaches `main` without green checks, because branch protection is not enforced on the private repository. | M | H | Branch protection not enforced for now (PR #4 decisions, pending merge); the agent merges only after green checks; a nightly run on `main` catches anything that slipped (ci.md). Current control: the local-CI merge gate: the owner or the lead agent reruns `main`'s copy of `scripts/ci/local-ci.sh` on the exact head commit before merging (`CONTRIBUTING.md` section 2). The owner decided on 2026-12-19 to buy the GitHub plan later (Q-7). | Accepted risk until the owner buys the plan (owner decision 2026-12-19). | Owner, when the plan is bought |
| SC-5 | T, I | The local stack uses unpinned images or default credentials (Keycloak admin, OpenFGA without auth, the app connecting as the PostgreSQL superuser). | M | M | Ports on `127.0.0.1`; images pinned by digest; no secrets in `docker/` (M0-3); OpenFGA authentication and Valkey ACL users on (M0-3); application roles from migrations (M0-7). | The app must connect with the D17 login roles even locally, so tests prove RLS. | M0-3, M0-7 |
| SC-6 | E | A developer machine or an AI coding agent is compromised and runs commands or pushes code. | M | H | Claude settings deny and ask rules (not a sandbox, AGENTS.md §9); reviewer agents; pull-request flow. | Use Claude Code's sandbox; no long-lived cloud credentials on developer machines. | Ongoing; task 15 (M1) |
| SC-7 | R | No proof of what was built and deployed (SEC-13 "signed builds"). | M | M | SBOM per run (ci.md). | Image signing and build provenance when deploys start. | Task 16 (M1) |
| SC-8 | I | Real personal data in tests, fixtures or non-production (SRS §2). | M | H | AGENTS.md §6: clearly fake data only; synthetic data outside production (01 §7). | No automated check. | Ongoing |

### 4.9 AI gateway boundary: placeholder (AIB)

The gateway is built in Phase 2 (01 §10). These threats are listed now because the foundation must not block the controls: roles, policies and the tenant context are designed for them already.

| ID | STRIDE | Threat | L | I | Existing control (design) | Gap | Owner |
|---|---|---|---|---|---|---|---|
| AIB-1 | T, E | Prompt injection through student input or retrieved content makes an agent ignore its rules, reveal its prompt or call a tool (SEC-09). | H | H | Retrieved content treated as untrusted; red-team injection suite on every agent or model change (01 §8). | Everything; built with the gateway. | Phase 2 |
| AIB-2 | I | Retrieval or memory returns another tenant's or another student's data (TEN-03, AI-TEACH-06). | M | H | Retrieval filtered by tenant, course version and permission **before** the model (01 §8 step 2); `content_chunks` read and write policies (03 §2.19.2; 04 PR3-B1); kind `M` policies on runs and conversations (03 §2.19.9); `learner_memory` per student, encrypted. | Depends on M0-8 RLS; adversarial tests in Phase 2. | M0-8; Phase 2 |
| AIB-3 | I | A tutor agent reaches active exam items or answer keys (AI-TEACH-08, AI-ASSESS-02). | M | H | `app_ai_tutor` has no `USAGE` on `assessment` or `assessment_secure`; IAM deny on the item prefix; CI allowlist test as every login role (02 D17; 04 PR3-S8). | The `assessment_secure` schema is not built in M0, so the allowlist test belongs to Phase 3; M0-7 builds the per-role test harness it will use. | M0-7 (harness); Phase 3 |
| AIB-4 | E, T | Tool abuse: an agent writes grades, fees or records, or widens its own permissions (SEC-10, SRS §18, ADR-006). | M | H | No AI role has write grants on grade, result, award or money tables (02 D4, D17); tools allow-listed in `agent_config_tools`, consequential ones need approval; kill switch per agent, course and tenant (03 §2.10). | Built with the gateway. | Phase 2, Phase 3 |
| AIB-5 | I | The model provider keeps, trains on, or processes data outside the allowed geography (SEC-11, TEN-06). | M | H | Zero data retention, data processing agreement, an organisation-wide SCP allowing only non-retaining models, residency-aware routing, provider and geography on every AgentRun (01 §12 #8, #9). | The SCP is an acceptance criterion of the AWS foundation task. | Task 15 (M1); Phase 2 |
| AIB-6 | T | A compromised or changed model returns manipulated scores or unsafe content (AI-ASSESS-06, AI-ASSESS-07). | L | H | Frozen grading configs; deterministic validator; calibration gate; human moderation; grading never falls back to another model (01 §6.3, §8). | Built with assessment. | Phase 3 |
| AIB-7 | I | Traces leak personal data across tenants. | M | M | Traces written only after masking, tenant-tagged, regional, limited operator role, retention limit; Langfuse is not the audit log (01 §12 #11). | Built with the gateway. | Phase 2 |
| AIB-8 | D | Cost exhaustion ("denial of wallet") by one learner or tenant (TEN-08). | M | M | Per-learner and per-tenant token budgets (01 §8). | Built with the gateway. | Phase 2 |

### 4.10 Integrations: payment webhooks and LTI (INT)

Not built in Milestone 0. Listed so that the module tasks that build them inherit the controls.

| ID | STRIDE | Threat | L | I | Existing control (design) | Gap | Owner |
|---|---|---|---|---|---|---|---|
| INT-1 | S, D | Forged or flooding payment webhooks: fake events, or a flood that fills the audit log with denied events (CMS-FIN-02, FINF-04). | H | M | Signature verified before insert; tenant only from the provider account matched by `finance.lookup_provider_account()`, never from the URL; idempotency on the provider event ID (02 D6; 04 PR3-S13; 01 §6.3 C). | Rate limit before `lookup_provider_account()`; denied webhook events aggregated with a count (AUD-7). Test: a replayed webhook posts one ledger entry; a bad signature is refused before any lookup. | Phase 1 (payments, finance module) |
| INT-2 | I, E | Server-side request forgery through LTI: a tool's JWKS URL, deep-link or score-service URL points at internal addresses or cloud metadata. | M | H | None yet. | Egress allowlist for tool hosts; block private and metadata address ranges; timeouts and response size caps. Test: a tool URL on a private or metadata address is refused. | Integrations module (LTI, with Phase 2 learning) |
| INT-3 | S, T | LTI launch or score abuse: a launch claims another tenant, or a tool posts grades directly (LMS-COURSE, AI-ASSESS-07). | M | H | LTI and OneRoster tables (03 §2.16); release gates on grades (LMS-EXAM-06). | The registered `deployment_id` decides the tenant, never a launch claim; a tool's score becomes a `grade_revisions` row with source `lti` that still passes moderation and release. Tests: a launch with a mismatched deployment is refused; a score for a learner outside the tool's delivery is refused. | Integrations module (LTI) |

---

## 5. Abuse cases for a franchise model

Each case lists what the attacker tries and what stops it. "Test" names the proof.

### 5.1 A franchise admin attacks another franchise

| Attempt | What stops it | Test |
|---|---|---|
| Sends another franchise's tenant ID in a header or body. | Scope comes only from server-side memberships (API-1). | M0-12 forged-header test. |
| Requests another franchise's records by ID. | OpenFGA object check, then RLS returns nothing; 404 (API-2). | M0-8 kit and M0-14 cross-tenant tests. |
| Invites a student of franchise B as "staff" to read their personal data. | Membership only through `core.accept_invitation()` in the invitee's own session, or `core.create_staff_person()` (PG-6; 04 V-N1). | M0-12: direct insert, direct link call, accepting someone else's invitation and a forged event are all refused, and `person_pii` stays hidden. |
| Creates a child "centre" to enlarge their scope. | `core.create_tenant()` needs an approved `centre_requests` row; one tenant per source (02 D13; 04 V-N5). | M0-8 unauthorized child-type test; M0-14. |
| Probes the duplicate-lead check to learn franchise B's leads (OPS-02). | Own lead only, yes/no and a dispute ID, rate caps, daily cap, first-contact evidence, alert on create-then-check (PG-12). | Phase 1 (admissions); acceptance: "duplicate lead flagged without exposing another tenant's personal data". |
| Grants themselves an HQ role or a role in franchise B. | `role_grantability` and the granter's scope; privileged roles need an approver who is not the grantee (02 D16). | M0-12 self-approval and NULL-approver tests; M0-13 escalation tests. |
| Edits a grade or issues a degree locally (FMS-09, HEF-04). | No franchise role holds those permissions; no `INSERT` policy for `app_api` on grade and award tables (02 D4). | Phase 3 acceptance "franchise admin grade or degree override denied". |

### 5.2 A franchise insider exports their own franchise's leads and students

| Attempt | What stops it | Test |
|---|---|---|
| Pages through every lead or student with personal data. | Page-size caps and rate caps on routes that return personal data (M0-14); every export is a permission and an audit event; more than 500 people or more than one tenant needs a second approver and raises an alert (Q-6). | M0-14 rate-cap test; the export test with the first export feature. |
| Decrypts many records through the API in a short time. | Decrypt calls metered per principal at the key-store interface, with an outlier alert (M0-12 interface; alerting with the SIEM). | M0-12 metering counter test. |

### 5.3 A student attacks grades

| Attempt | What stops it | Test |
|---|---|---|
| Writes a grade or result row directly. | Grade tables have no `app_api` insert policy; only `app_scoring`, `app_ai_grader`, `app_api_hq` under named policies (02 D4). | Phase 3 per-role tests; M0-7 role-check harness. |
| Changes answers after submission or after the deadline. | Self scope may update responses only while `in_progress` and before `deadline_at`; submission through `assessment.submit_attempt()` (02 D4). | Phase 3. |
| Reads another student's grades by ID. | Academic policy via `app.scope_students` (02 D4). | M0-8 prototype on fixture tables; Phase 3 tests. |
| Asks the tutor for the exam answers (AI-TEACH-08). | Tutor role cannot reach item tables or the item S3 prefix (AIB-3). | Phase 3 allowlist test; Phase 2 acceptance "attempt to retrieve protected exam bank from tutor". |
| Hides instructions in an essay to raise the AI grade. | Structured output, deterministic validator, calibration, moderation for high-stakes or anomalous scores (AIB-1, AIB-6). | Phase 3 red-team and "force disagreement" tests (AI-ASSESS-07). |
| Persuades a local centre to "fix" a mark (HEF-09). | Local operators have no grade permissions; grade change needs independent authorization and an immutable revision. | Phase 3. |

### 5.4 An insider at HQ

| Attempt | What stops it | Test |
|---|---|---|
| A staff member with an HQ role browses every franchise's data. | `scope_all` only on routes marked `requires_global_scope`, only with an approved HQ-root grant on a role with `allows_global_scope`, and audited (02 D3); OpenFGA still decides each action. | M0-8, M0-13. |
| Uses break-glass for curiosity (TEN-05). | Purpose, `valid_to`, two distinct approvers, step-up login, narrow scope on `app_api`, audit (02 D3, D16; IDN-10). | M0-12 approver tests. The expiry and independent-review alert: Milestone 1 task 57 (TEN-05). |
| Bulk-exports student data. | Second approver and alert above 500 people or across tenants (Q-6). | Milestone 1 task 57 (bulk-export limits) and task 52 (offboarding export through `core.data_exports`). |
| A platform administrator or DBA edits rows or audit directly, or ships a migration that weakens RLS. | `platform_admin` has no academic or finance permissions (03 §4.4); `app_migrator` never at runtime; migration-safety checks (PG-13); signed seals with a key DBAs cannot use (AUD-3, Q-5). | M0-7 migration checks; M0-9 verifier test; database activity logging ("Left for later"). |
| Reads safeguarding notes without an assignment. | Sensitive reads only through audited definer functions with assignment-based access (02 D15). | Milestone 1 tasks 45 and 55. |

### 5.5 A compromised AI provider

| Attempt | What stops it | Test |
|---|---|---|
| Keeps or trains on prompts with personal data (SEC-11). | Redaction before the call; zero retention; data processing agreement; SCP on Bedrock models (AIB-5). | Task 15 SCP acceptance; vendor evidence review. |
| Returns manipulated scores. | Validator, calibration gate, moderation; grading never switches provider (AIB-6). | Phase 3 calibration and moderation tests. |
| Returns output that tries to call tools or inject into later prompts. | Output is untrusted; tools allow-listed, schema-validated, approval for consequential actions; kill switch (AIB-4). | Phase 2 "attempt unauthorized grade write and disable agent" (SEC-10). |
| Serves a tenant from a disallowed geography. | Residency-aware routing; Claude Platform on AWS never for residency-bound tenants; AgentRun logs geography (01 §12 #8). | Phase 2. |

---

## 6. Mapping: threats to requirements, tasks and tests

| Top threat | Component threats | SRS requirements | Task or milestone | Test that proves the control |
|---|---|---|---|---|
| TOP-1 cross-tenant data | API-2, PG-1, PG-7, VK-3 | TEN-01, TEN-02, OPS-01 | M0-7, M0-8, M0-13, M0-14 | Cross-tenant negative test kit run **as each login role** on every table and endpoint; a cross-tenant object ID returns 404; CI manifest check fails a table without RLS or `FORCE`; child-partition grant check. |
| TOP-2 forged or leaked context | API-1, PG-3, PG-4, FGA-4, VK-1 | TEN-01, SEC-05 | M0-3, M0-7, M0-8, M0-12, M0-13 | Forged tenant header ignored; helper throws on quotes, semicolons, comments and long arrays; context gone after rollback and after an error; pinning tests on both `SET LOCAL` forms; a tampered cache entry is rejected and reloaded. |
| TOP-3 scope injection | PG-5, PG-6, OBX-1, IDN-12 | TEN-01, FMS-01, OPS-06 | M0-8, M0-12 | No app role writes scope-defining tables; concurrent re-parent cycle rejected; unauthorized child type rejected; V-N1 cases refused and `person_pii` hidden; `pg_proc` definer check. |
| TOP-4 account takeover | IDN-1, IDN-2, IDN-3, IDN-5, IDN-9, IDN-10 | SEC-01, TEN-04 | M0-11 | Invalid, expired, revoked, wrong-issuer, wrong-audience and ID tokens get 401; service token on a person route refused; privileged role without MFA refused; privileged approval without a fresh step-up refused. |
| TOP-5 stale access | IDN-4, FGA-3, OBX-3, VK-1 | TEN-04, OPS-05, FMS-09, FMS-10 | M0-11, M0-12, M0-13 | Disabled account refused on its next request; expired membership loses access with a live session; revoked grant denied within 60 s; injected OpenFGA drift repaired; late-committing outbox event still published. |
| TOP-6 HQ insider | PG-2, PG-13, AUD-3, FGA-1, FGA-2 | TEN-05, SEC-02, HEF-04 | M0-7, M0-8, M0-12, M0-13; task 15 (M1) | No login role is superuser, owner or `BYPASSRLS`; a migration with `NO FORCE` fails CI; `scope_all` refused without the required grant and for break-glass; grantee cannot approve own grant; break-glass needs a distinct second approver; model-diff test fails on an unreviewed model change. |
| TOP-7 audit tampering | AUD-1, AUD-2, AUD-3, AUD-4 | SEC-07, NFR-10 | M0-9; anchors later | Update or delete of an event or seal refused; forged `writer_xid` or back-dated `id` refused; verifier detects a tampered or deleted event; rolled-back transaction leaves no sequence gap. |
| TOP-8 personal data leaks | API-5, API-6, AUD-5, OBX-2, VK-4, PG-10 | SEC-08, NFR-10, TEN-02 | M0-6, M0-7, M0-9, M0-10, M0-12, M0-14 | Log redaction test; plain `details` for an unregistered action refused; event schemas hold IDs only; 500 response carries only a correlation ID; CI fails on an unclassified column. |
| TOP-9 supply chain | SC-1 to SC-5 | SEC-04, SEC-13, NFR-07 | M0-2, M0-3; branch protection when the owner buys the plan (accepted risk until then) | A pull request with a failing test, a type error or a fake secret is blocked; supply-chain settings script fails on a missing or extra setting. |
| TOP-10 AI walls | AIB-1 to AIB-8 | SEC-09, SEC-10, SEC-11, TEN-03, AI-TEACH-06, AI-TEACH-08 | M0-7 (role-test harness); Phase 2, Phase 3 | Phase 3: every login role except `app_ai_grader` and `app_scoring` gets `permission denied` on `assessment_secure.item_keys`. Phase 2: the SRS acceptance tests (injection suite, adversarial retrieval of another tenant's records, unauthorized grade write, kill switch). |

Threats not in the top 10 (IDN-6 to IDN-8, IDN-11, API-3, API-4, API-7, API-8, FGA-5, FGA-6, PG-8, PG-9, PG-11, PG-12, AUD-6, AUD-7, OBX-4 to OBX-6, VK-2, VK-5, SC-6 to SC-8, INT-1 to INT-3) keep the owner named in their row in section 4.

---

## 7. Residual risks and open questions

### 7.1 Residual risks

**Accepted by the owner on 2026-12-17**, each with its target milestone.

| # | Risk that remains after the planned controls | Why it is accepted now | Target |
|---|---|---|---|
| RR-1 | Anyone with database superuser or AWS account root can bypass RLS. Controls only detect this, and only once the signing key sits outside the database administrators' reach. | Prevention at that level is not possible inside the database; the KMS key in the security/log account limits it (Q-5). | Task 15 (M1) |
| RR-2 | Up to 60 s of access after a grant is revoked or expires. | Bounded by design (02 D16). `accounts.status` is read from the database on every request, never from the cache, so disabling an account takes effect on the next request; a test in M0-12 proves it (Q-2). | M0-12, M0-13 |
| RR-3 | Until M1: fake audit signer, no S3 anchors, no database activity logging, no WAF. | M0 is local only, with fake data. | M1 ("Left for later", tasks 15–16) |
| RR-4 | Branch protection is not enforced; a manual merge could skip checks. | Accepted risk until the owner buys the GitHub plan (owner decision 2026-12-19). Current control: the local-CI merge gate on the exact head commit (`CONTRIBUTING.md` section 2); the nightly run catches a slip after the fact. | When the owner buys the plan (Q-7) |
| RR-5 | Erasure by crypto-shredding completes only when the last key-store backup expires (up to 7 days); its legal status is not settled. | Stated in the privacy impact assessment (02 D14). | Privacy module |
| RR-6 | All AI controls are design-only. | No AI runs before Phase 2. | Phase 2 |
| RR-7 | Self-hosting Keycloak and OpenFGA means IVU owns patching; a slow patch leaves a known hole. | ADR-004; managed fallback exists. | M1 (`m0-foundation.md` Q-4) |
| RR-8 | One HQ staff administrator (or a hijacked session of one) can sign out an HQ privileged holder at once by asking for their removal, and with `suspected_takeover` suspend every non-learner grant of a non-approver for up to 24 hours, without a second person (Milestone 1 task 4). A suspected-takeover request names (and, once a second approver confirms it, freezes) one approver. | Signing out at once is the point of the request (a takeover must stop now). Limits: a fresh MFA step-up to ask; one open request per requester and one suspected-takeover request per requester per 24 hours; 24 hours before the same requester asks again about the same person; no request while the requester's own removal is open; suspending an approver needs a second approver's confirmation; every request emails all security auditors, a person named again within 7 days and a named approver are flagged in the email and the audit trail; any eligible approver can refuse at once, which restores the grants; an unanswered suspected takeover raises an alert when it expires. A decider under someone else's unconfirmed request can still decide, so no single request freezes the approvers. Lead decision under standing authority (decision log 2026-12-21), not yet reviewed by the owner. | M1-4 |
| RR-9 | Uploaded files (Milestone 1 task 6): downloads are S3 presigned GETs without `X-Content-Type-Options: nosniff` (S3 cannot add it), and a file that passes every check can still be active content within its type: a clean PDF may carry JavaScript or launch actions, and the malware scanner and magic-byte check do not remove them. | Downloads are attachments with the signed stored type, from the S3 origin (never the app's origin), 60 s, uploader only; only PDF, PNG and JPEG are accepted and their magic bytes checked. Owner decision 2026-12-21 (PR #42): nosniff through the task 12 CloudFront response-headers policy before production and before any route serves a file to someone other than its uploader; the bucket is never served from a custom domain under the IVU app domain without it (decision log 2026-12-21). | Task 12; content disarm (PDF sanitising) is not planned |

### 7.2 Owner decisions on the review questions (2026-12-17)

| # | Question | Decision |
|---|---|---|
| Q-1 | Phishing-resistant MFA for HQ privileged roles? | **Yes:** passkeys or security keys for `registrar`, `hq_staff_admin` (added 2026-12-19), `hq_network_admin` (added 2026-12-19, task 14), `academic_board`, `privacy_officer`, `security_auditor`, `platform_admin` and break-glass approvers; one-time codes allowed for franchise staff at the start. |
| Q-2 | Is up to 60 s acceptable for grant revocation, given "immediately" in OPS-05? | **Yes for grant changes.** Offboarding disables the account and ends Keycloak sessions at once; `accounts.status` is read on every request, not from the cache. |
| Q-3 | Franchise identity providers in the first pilot? | **No.** When added: never link by email; issuer bound to its tenant (IDN-11). |
| Q-4 | Add `exam_content` to `core.files.classification`? | **Yes**, when the assessment module adds item uploads. |
| Q-5 | Who holds the audit signing key? | A KMS key in the security/log account; database administrators have no signing rights on it. |
| Q-6 | What is a bulk export (TEN-05)? | More than 500 people or more than one tenant: needs a second approver and raises an alert. |
| Q-7 | Pay for a GitHub plan that enforces branch protection? | **Yes** (2026-12-17). **Updated on 2026-12-19 by the owner:** bought later, not before Milestone 1; until then branch protection is an accepted risk and the local-CI merge gate is the control. |
| Q-8 | Classification of payout bank account details? | Confidential, with application-level encryption and two approvers for a change. |

### 7.3 Open questions

| # | Question | Recommendation |
|---|---|---|
| Q-9 | Is financial-aid evidence (income documents, hardship statements) **sensitive** (special category, separate KMS key, audited reads) or confidential? 02 D15 does not list it; CMS-FIN-04 asks for "restricted documents". | **Decided 2026-12-20 (owner):** sensitive (own KMS key, audited reads, assignment-based access), since it holds income and hardship data. |
| Q-10 | Which task runs the Phase 0 academic RLS load test (DB-9, 02 D4)? Task 8 only records `EXPLAIN` plans on fixture tables. | **Done 2026-12-21 (Milestone 1 task 8, under standing authority):** `pnpm --filter @ivu/api test:load` (about 2 million attempts, pgbench, not in CI). The first D4 form kept a full scan, so the D4 fallback is built: the in-scope students as an array, used as an index condition (`db/templates/student-keyed-table.sql`); every gated query has p95 under 11 ms. Results in `apps/api/db/explain/academic-rls-load.md` and the decision log. |
