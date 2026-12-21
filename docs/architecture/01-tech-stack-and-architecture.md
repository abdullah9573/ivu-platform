# Imperial Virtual University (IVU) — Tech Stack & Architecture Proposal

**Version:** 1.1 (approved, amended 2026-12-16) · **Date:** 2026-12-11 · **Based on:** SRS v2.0 (8 Dec 2026), sections 1–30
**Status:** Approved on 2026-12-14. ADR-001 to ADR-008 are Accepted. Open questions in section 3 remain open and do not block Phase 0.

---

## Decisions

| # | Decision | Date |
|---|---|---|
| 4 | The SRS wins wherever the plan differs from its text (owner decision 5); go-live gates widened to every SRS item the pilot ships, including renewal, exit and offboarding in full (decision 6); section 10 updated. | 2026-12-20 |
| 3 | Phase order follows SRS §27: settlements and quality dashboards in Phase 2, master franchise, regional deployments, localization and more countries in Phase 3; each phase exit needs academic, legal, security and operational sign-off. Requirements that had no phase are placed, and go-live gates are added (section 10; SRS coverage audit, `docs/traceability/`). | 2026-12-20 |
| 2 | All 17 stack changes from the research reports accepted (section 12). UI kit is now shadcn/ui on Base UI + Tailwind instead of MUI. | 2026-12-16 |
| 1 | Architecture approved as written: ADR-001 to ADR-008 accepted (NestJS modular monolith, PostgreSQL with RLS and regional cells, AWS, Keycloak + OpenFGA, AI gateway with Bedrock first, AI proposes / services decide, LiveKit + Mux, TypeScript for AI runtime services). | 2026-12-14 |

## 1. Summary

- **Build one TypeScript platform**, organized as a **modular monolith** (one main backend app with strict internal modules), plus a few **separately deployed services** only where the SRS demands isolation: the AI gateway, the AI grading workers, the code-execution sandbox, and live classrooms.
- **Backend:** NestJS (Node.js, TypeScript). **Frontend:** Next.js (React) for the public site and all portals. **Mobile:** responsive web/PWA first, React Native (Expo) later.
- **Data:** PostgreSQL as the single source of truth, with **row-level security** for tenant (franchise) isolation, **pgvector** for AI retrieval, and **Valkey** for cache and job queues.
- **Cloud:** **AWS** (recommended). It has the most regions for a worldwide franchise, and through **Amazon Bedrock** it offers several AI model families (including Claude) inside AWS, under AWS data terms and region controls.
- **Buy, don't build** commodity parts: identity (Keycloak, open source), live video (LiveKit), video on demand (Mux), payments (Stripe plus regional gateways), e-signature, email/SMS, and the website CMS (Payload).
- **AI is fenced in.** All model calls go through one AI gateway. AI can *propose* grades and content, but only a deterministic service, with human moderation where required, can write official grades, money or records.
- **Design for regions from day one** ("regional cells") so data residency (TEN-06) is possible later without a rewrite, but **launch in one region**.
- **Biggest risk is scope, not technology.** ~148 requirements. Start with the foundation (identity, tenancy, audit, data model) and a thin end-to-end slice, as in SRS §20 and §27.

---

## 2. What drives the design

### 2.1 Key functional drivers
| Driver | SRS refs | Why it shapes the architecture |
|---|---|---|
| Multi-tenant franchise hierarchy (HQ → region → country/master → franchise → centre) | FMS-01, TEN-01..09 | Tenancy model, authorization model and data isolation touch every table and query. |
| AI professors, tutors and graders with strict limits | AI-TEACH-*, AI-ASSESS-*, SEC-09/10, §18 | Needs an AI gateway, scoped retrieval, tool permissions, full audit, human moderation gates. |
| Grade ledger, immutable revisions, appeals | AI-ASSESS-07/08, LMS-EXAM-06, HEF-09 | Append-only data design; release only through an authorized service. |
| Money: double-entry ledger, royalties, multi-currency settlement | CMS-FIN-03, FINF-01..07 | Exact decimal math, idempotent payments, reproducible historical settlements. |
| Timed exams with autosave and recovery | LMS-EXAM-01/02, NFR-05 | 2,000 concurrent exams, autosave ≤ 15 s, higher availability (99.95%) during exam windows. |
| Code grading and virtual labs | AI-ASSESS-04, LMS-LAB-01 | Untrusted code must run in a strongly isolated sandbox, outside the main system. |
| Live AI-led classes with voice | LMS-CLASS-01/02 | Real-time media (WebRTC), recording, captions. |
| Data residency and country rules | TEN-06, REG-01..03 | Data may need to stay in specific regions. |
| Long, multi-step approval workflows | CMS-ADM-04, FMS-05..08, CMS-AWARD-01 | Explicit state machines with audit of each transition. |

### 2.2 Quality targets (from SRS §17 and §27)
| Attribute | Target |
|---|---|
| Availability | 99.9% monthly; 99.95% in exam windows |
| API latency | p95 ≤ 500 ms; page load ≤ 3 s |
| AI first token | p95 ≤ 5 s |
| Scale | 10,000 concurrent learners, 2,000 concurrent exams, ~100 franchises |
| Recovery | RPO ≤ 15 min, RTO ≤ 4 h, exam autosave ≤ 15 s |
| Accessibility | WCAG 2.2 AA on critical journeys |
| Security | OWASP ASVS, no open critical/high vulns at release |

These are **moderate** numbers. 10,000 concurrent users is well within reach of a well-built modular monolith on managed PostgreSQL. **We do not need microservices or Kubernetes for scale.**

### 2.3 Constraints
- Regulated education data; minors are possible (REG-04).
- Vendors must not train on IVU personal data (SEC-11).
- Standards: OIDC/SAML, LTI 1.3, SCORM/xAPI/QTI/Common Cartridge, Open Badges 3.0, WCAG 2.2.
- Legal and accreditation approval is not yet confirmed. The platform must be able to **block** countries and programs (REG-01, HEF-01).

---

## 3. Assumptions and open questions

| # | Assumption | If wrong, what changes |
|---|---|---|
| A1 | Team's main language is **TypeScript/Node.js** (confirmed). | — |
| A2 | Team size for release 1 is **6–10 engineers** (not yet known). | With 2–5 engineers: cut scope harder, buy more (e.g. managed Keycloak hosting or WorkOS instead of self-hosted Keycloak). With 15+: split into squads along module lines. |
| A3 | **AWS** is the cloud. Decided on 2026-12-14: approved with ADR-003. | Azure or GCP: same architecture, swap managed services (see ADR-003). |
| A4 | First launch is **one region**, with others added in Phase 3. | If day one needs several residency zones, the regional-cell work moves into Phase 1. |
| A5 | AI provider is **not locked in**; we keep it swappable behind a gateway. | — |
| A6 | Team has limited Kubernetes experience. | If strong K8s skills exist, EKS becomes a reasonable choice for the sandbox/labs tier. |

**Open questions for the owners** (they change cost and plan, not the core architecture):
1. Team size and target date for the first pilot.
2. First launch country, which sets the first hosting region. **Decided 2026-12-21:** Pakistan, first region `me-central-1` (decision log; M1 Q-2).
3. Monthly budget ceiling, especially for AI inference per learner. **Planning assumption 2026-12-21:** USD 5 per active student per month, 500 students in year one, peak 200 concurrent users (decision log; M1 Q-38).
4. Whether physical centres and exams at centres are in the first release.

---

## 4. Architecture style

### 4.1 Modular monolith + a few isolated services
**One NestJS application** contains the business modules (admissions, SIS, finance, LMS, exams, franchise, etc.). It is deployed as two process types from the same code:
- **API** processes (handle web requests)
- **Worker** processes (run background jobs from queues)

**Separate services**, only where there is a real isolation or scaling reason:

| Service | Why separate |
|---|---|
| **AI Gateway & Agent Runtime** | Different scaling (long streaming calls), its own credentials and quotas, single audit point for all model use (SEC-09/10, NFR-03). |
| **AI Grading Workers** | Must be isolated from the tutor (AI-TEACH-08), with frozen configurations (§18 gates). Can read the item bank; tutors cannot. |
| **Code Sandbox** | Runs untrusted student code (AI-ASSESS-04, LMS-LAB-01). Placed in a **separate AWS account** with no network access by default. |
| **Live Classroom** | Real-time media through LiveKit (bought), with a small AI voice agent service. |
| **Website CMS** | Payload CMS for public pages and news (CMS-AWARD-04). Kept apart from academic data. |

**Module rules (enforced from day one):**
- Each module owns its tables. No module writes another module's tables.
- Modules talk through **public TypeScript interfaces** (in-process) or **events** (async). Lint rules block deep imports.
- This makes it cheap to split a module out later if it ever needs to scale or ship separately.

### 4.2 Tenancy model
- **Shared database, shared schema, `tenant_id` on every tenant-owned row**, enforced by **PostgreSQL row-level security (RLS)**. The tenant is set per transaction from the verified identity, never from a client header (TEN-01).
- **Two layers of protection:** application authorization (policy check) and database RLS. A bug in one is caught by the other.
- **Global vs tenant data.** The **student identity and academic record are global** (owned by HQ). Franchises get **scoped access through memberships**, not ownership (§25, OPS-06). Transfers between franchises change memberships; they never copy academic records.
- **Escape hatch.** A very large master franchise, or a country with strict residency, can get a **dedicated database or a dedicated regional cell** with the same code (see 4.3).

### 4.3 Regional cells (for data residency)
- A **cell** is a full copy of the stack (app, database, storage) in one region.
- A small **global control plane** holds only what must be global: the franchise and territory registry, country policy registry, the global student ID index (minimal data), and the credential verification index.
- Every tenant has a `home_cell`. Requests are routed to it. No queries join across cells.
- **Launch with one cell.** Building the routing and `home_cell` field now costs little. Adding it later would cost a lot.

### 4.4 Communication
- **Synchronous:** REST + JSON with OpenAPI, versioned `/v1` (SRS §19). Idempotency keys on all writes that create things.
- **Asynchronous:** a **transactional outbox** in PostgreSQL. Events are written in the same transaction as the data, then published to queues (BullMQ on Valkey for jobs; Amazon SNS/SQS or EventBridge for domain events such as `EnrollmentCreated` and `GradeReleased`).
- **Workflows:** explicit **state machines stored in the database** (application, offer, franchise lifecycle, grade moderation). Every transition is checked against allowed transitions and written to the audit log (FMS-08, CMS-ADM-04).

---

## 5. Tech stack by layer

Legend: **Build** = we write it · **OSS** = open source we run · **Buy** = managed/SaaS · **Reversible?** = how expensive it is to change later.

| Layer | Choice | Alternatives | Why | Type | Reversible? |
|---|---|---|---|---|---|
| Language | **TypeScript** everywhere | — | Team skill; one language front to back; shared types and validation schemas. | — | Hard |
| Monorepo | **pnpm workspaces + Turborepo** | Nx | Simple, fast builds, shared packages (types, UI, policies). | OSS | Easy |
| Backend framework | **NestJS** (Fastify adapter) | Fastify alone; Hono | Strong module system that fits a modular monolith; built-in DI, guards and interceptors (good for authz and audit); large hiring pool. Trade-off: more boilerplate. | OSS | Hard |
| Validation / API contracts | **Zod** schemas → OpenAPI | class-validator | One schema for runtime validation, types and API docs (SEC-05). | OSS | Medium |
| Web frontend | **Next.js (React)** | Remix / React Router; plain React + Vite | Public website needs SEO and server rendering; portals share one framework. | OSS | Hard |
| UI components | **shadcn/ui on Base UI + Tailwind CSS**; **TanStack Table** for ordinary tables, **AG Grid Community** for heavy grids (Enterprise only if needed) | MUI + MUI X; Mantine | Owned component code, no per-app licence, build-time CSS, design tokens shareable with React Native later; strongest developer sentiment (+45.5 vs MUI −0.8, State of React 2025). Trade-off: we assemble and maintain our own component set. *Changed on 2026-12-16 (change 15).* | OSS | Easy now, hard after Phase 1 |
| Mobile | **Responsive web / PWA first**, then **React Native (Expo)** | Flutter | Reuses TS skills and shared code. PWA covers offline reading (LMS-CLASS-03) at first. | OSS | Medium |
| Main database | **Newest Aurora PostgreSQL major with pgvector, chosen in Phase 0** (or RDS) | Cloud SQL / Azure Flexible Server | ACID for money and grades; RLS for tenants; JSONB; pgvector; mature backups and point-in-time restore (RPO 15 min). | Buy (managed) | **Very hard** |
| ORM / SQL | **Drizzle ORM** | Prisma; Kysely | Close to SQL; supports defining PostgreSQL RLS policies in schema (`pgPolicy`, `withRLS`); works well with per-transaction tenant context. Trade-off: younger than Prisma. | OSS | Medium |
| Money math | **`bigint` minor units + currency code** (decided 2026-12-17, database design DB-5); exchange rates `numeric(20,10)` | — | Never floating point. Double-entry ledger tables with balance checks (CMS-FIN-03, FINF-05). | Build | Hard |
| Cache + job queue | **Amazon ElastiCache for Valkey** (node-based, `noeviction`) + **BullMQ** | SQS-only queues | Retries, delays, rate limits, scheduled jobs; native NestJS integration (`@nestjs/bullmq`). | Buy + OSS | Easy |
| Domain events | **Outbox → Amazon SNS/SQS** (or EventBridge) | Kafka | Enough for our event volume. Kafka adds heavy ops with no SRS need. | Buy | Medium |
| Vector search (AI retrieval) | **pgvector inside PostgreSQL** | OpenSearch; Pinecone | **Same RLS tenant isolation applies to embeddings** (TEN-03). One less system. Move out only if volume demands. | OSS | Medium |
| Full-text search | **PostgreSQL full-text** first, **OpenSearch** later | Typesense; Meilisearch | Program catalog, transcripts and library search are small at first. | OSS / Buy | Easy |
| File storage | **Amazon S3** with KMS encryption, per-tenant prefixes, **malware scanning on upload** | — | Course assets, submissions, documents. S3 Object Lock for audit archives. | Buy | Medium |
| Identity (login, SSO, MFA) | **Keycloak** (OSS) | Auth0 / Okta; Zitadel; AWS Cognito | OIDC + SAML, MFA, per-franchise federation, no per-user fees (students make per-user pricing costly). Trade-off: we must run and patch it. **If the team is small: managed Keycloak hosting first, then WorkOS, then Auth0** (change 13). | OSS | Hard |
| Authorization | **OpenFGA** (relationship-based) + **PostgreSQL RLS** | Cerbos; Casbin; hand-written | The franchise hierarchy and time-bound delegations (FMS-09, TEN-05) are relationships ("staff of centre X, which belongs to franchise Y"). OpenFGA models this well and supports conditions such as expiry. | OSS | Hard |
| AI gateway | **Build a thin gateway** (TypeScript); **Vercel AI SDK core** as the provider-adapter layer (change 10) | LiteLLM proxy; Portkey | We need custom audit, tenant quotas, redaction, version pinning and kill switch (SEC-10, NFR-03). | Build | Medium |
| AI models | **Amazon Bedrock** as primary access (Claude and other families); **Claude Platform on AWS** as the second Claude path; Bedrock zero data retention enforced; inference geography logged per AgentRun (change 8) | Azure OpenAI; Vertex AI | Data stays in the AWS account/region; no training on our data under Bedrock terms (SEC-11); several model families behind one API; second provider for outages. | Buy | Easy (behind gateway) |
| Agent orchestration | **Own lightweight agent runtime** (tool registry, scoped tools, step limits) | LangGraph.js; Mastra; Vercel AI SDK agent features (its core is used only for adapters) | Heavy frameworks hide prompts and tool calls that we must audit (AI-ASSESS-08). Keep control. | Build | Medium |
| AI evaluation | **promptfoo** + own golden datasets; self-hosted **Langfuse** per region for traces, not the audit log (change 11) | Braintrust; LangSmith | Offline evals, red-team tests, regression on model change (§18). | OSS | Easy |
| Code sandbox | **Separate AWS account**, Firecracker-based isolation (AWS Fargate tasks or Lambda), no network by default | Judge0 (self-hosted); E2B (managed) | AI-ASSESS-04 and LMS-LAB-01 need strong isolation and resource limits. Start with Judge0 for code grading; add full labs later. | OSS/Buy | Medium |
| Live classes | **LiveKit** (Cloud first, self-host later if cost requires) | Daily; Agora; Zoom SDK | WebRTC rooms, recording, and an **Agents framework for AI voice participants**. Fits AI-led classes. | Buy | Medium |
| Video on demand | **Mux** | AWS IVS/MediaConvert + CloudFront | Upload, encode, captions, signed playback URLs for restricted recordings (LMS-CLASS-02). | Buy | Easy |
| Website CMS | **Payload CMS** (TypeScript, runs with Next.js) | Strapi; Sanity | Same language and stack; drafts, versions, roles and editorial approval (CMS-AWARD-04). | OSS | Easy |
| Payments | **Stripe** + **regional gateway adapters** (one interface, many providers) | Adyen; local providers | Hosted checkout, signed webhooks, refunds and chargebacks (CMS-FIN-02, FINF-04). Some markets need local gateways. | Buy | Medium |
| Accounting | **Own franchise subledger** + integration with an accounting system (Xero / NetSuite / Odoo) | Build full GL | Royalty and settlement logic is specific to us; the general ledger and tax filing are not. | Build + Buy | Medium |
| E-signature | **Dropbox Sign or DocuSign** API | — | Franchise agreements (FMS-06). | Buy | Easy |
| Notifications | **Amazon SES** (email), **Twilio** (SMS), in-app via WebSocket | Novu | Delivery status, retries without duplicates (CMS-AWARD-05). | Buy | Easy |
| Credentials | **W3C Verifiable Credentials / Open Badges 3.0**, signed with **AWS KMS** keys | — | Signed transcripts and degrees, revocation, public verification (CMS-AWARD-02/03). | Build on standards | Hard |
| LMS standards | **LTI 1.3 (ltijs)**, SCORM/xAPI/cmi5 player, QTI import | — | SRS §19 interoperability. | OSS + Build | Medium |
| Compute | **AWS ECS on Fargate** (containers, no servers to manage) | EKS (Kubernetes); ECS Express Mode to start | Runs the API, workers and AI services without the ops cost of Kubernetes. App Runner is closed to new customers. **Move to EKS when:** a non-AWS sovereign cell needs one platform, self-hosted GPU or labs at scale, or a platform engineer with Kubernetes skills joins (change 17). | Buy | Medium |
| Edge / security | **CloudFront + AWS WAF + Shield**, API Gateway or ALB | Cloudflare | WAF, DDoS, rate limits (SEC-06). | Buy | Easy |
| Infra as code | **OpenTofu**, kept Terraform-compatible | Terraform; AWS CDK; Pulumi | Open governance (Linux Foundation), no BUSL licence risk, works across clouds and regional cells. Terraform is the larger market (18.3% vs 3.6%), so we hire for Terraform/HCL skills and use no OpenTofu-only features without an ADR (change 4). | OSS | Medium |
| Accounts & secrets | **AWS Organizations** (separate accounts: prod, staging, dev, sandbox, security/logs), **Secrets Manager**, KMS | — | Separation of environments (SEC-04, §2). | Buy | Hard |
| CI/CD & supply chain | **GitHub Actions**, CodeQL/Semgrep (SAST), Dependabot/Snyk (SCA), Syft (SBOM), cosign (signed images), OWASP ZAP (DAST) | GitLab CI | SEC-13 release gates. | Buy/OSS | Easy |
| Observability | **OpenTelemetry** → Grafana Cloud (logs, metrics, traces) + **Sentry** (errors) | Datadog (faster to set up, costs more) | Correlation IDs end to end (NFR-10). | Buy | Easy |
| Security monitoring | **GuardDuty, Security Hub, CloudTrail**, later a SIEM | — | SEC-12, TEN-07. | Buy | Easy |
| Analytics / reporting | **Read replica** first, then a warehouse (ClickHouse or Redshift) | BigQuery | Tenant-tagged, small cohorts hidden (OPS-11, HEF-11). | Buy | Easy |
| Testing | **Vitest** (unit), **Testcontainers** (integration with real Postgres), **Playwright** (E2E and accessibility via axe), **k6** (load) | Jest; Cypress | NFR and SRS §20 test types. | OSS | Easy |

---

## 6. Architecture diagram and key flows

### 6.1 Component view

```mermaid
flowchart TB
  subgraph Clients
    WEB[Next.js Web: public site, student, staff, franchise portals]
    MOB[PWA / React Native]
  end

  subgraph Edge
    CDN[CloudFront + WAF + Shield]
  end

  subgraph Global_Control_Plane[Global control plane]
    IDP[Keycloak: OIDC/SAML, MFA]
    FGA[OpenFGA: authorization]
    REG[Franchise & country registry, global student index, credential verifier]
  end

  subgraph Regional_Cell[Regional cell - one per residency zone]
    API[NestJS modular monolith - API]
    WRK[NestJS workers - BullMQ]
    AIGW[AI Gateway + Agent Runtime]
    GRD[AI Grading Workers]
    PG[(Aurora PostgreSQL + RLS + pgvector)]
    RDS[(Valkey / BullMQ)]
    S3[(S3 encrypted objects)]
    BUS[[Outbox -> SNS/SQS events]]
    AUD[(Audit log: hash chain + S3 Object Lock)]
  end

  subgraph Isolated[Separate AWS account]
    SBX[Code sandbox / virtual labs]
  end

  subgraph External[Bought services]
    LLM[Amazon Bedrock + fallback provider]
    LK[LiveKit: live classes]
    MUX[Mux: video on demand]
    PAY[Stripe + regional gateways]
    SIGN[E-signature]
    MSG[SES email / Twilio SMS]
    CMS[Payload website CMS]
  end

  WEB --> CDN --> API
  MOB --> CDN
  API --> IDP
  API --> FGA
  API --> PG
  API --> RDS
  API --> S3
  API --> BUS --> WRK
  API --> AIGW
  WRK --> GRD
  GRD --> AIGW
  GRD --> SBX
  AIGW --> LLM
  AIGW --> PG
  API --> LK
  API --> MUX
  API --> PAY
  API --> SIGN
  WRK --> MSG
  API --> AUD
  API --> REG
  WEB --> CMS
```

### 6.2 Main business modules (inside the monolith)
| Module | Owns | Key SRS |
|---|---|---|
| `identity-access` | persons, accounts, memberships, roles, delegations | SEC-01/02, TEN-04/05 |
| `franchise` | territories, applications, due diligence, agreements, tenants, centres, lifecycle | FMS-01..10, OPS-04/05 |
| `admissions` | catalog, applications, offers, eligibility rules | CMS-ADM-*, OPS-02/03 |
| `sis` | students, enrollments, curricula versions, GPA, progression | CMS-SIS-*, OPS-06 |
| `finance` | fee schedules, invoices, payments, ledger, royalties, settlements | CMS-FIN-*, FINF-* |
| `curriculum` | programs, courses, outcomes, content versions, licenses | LMS-COURSE-* |
| `classroom` | sessions, recordings, forums, calendar, attendance | LMS-CLASS-* |
| `assessment` | blueprints, item bank, attempts, submissions, grade revisions, moderation, appeals | AI-ASSESS-*, LMS-EXAM-*, HEF-09 |
| `ai-teaching` | agent configs (versioned), learner memory, escalations | AI-TEACH-* |
| `services` | helpdesk, advising, library links, research/ethics, careers | CMS-SVC-*, HEF-05/06 |
| `credentials` | awards, signed credentials, revocation | CMS-AWARD-01..03, HEF-10 |
| `compliance` | country launch gates, program authorizations, audits, corrective actions, teach-out plans | REG-*, HEF-01/03/12/15 |
| `audit` | append-only audit events | SEC-07, NFR-10 |
| `notifications` | templates, preferences, deliveries | CMS-AWARD-05 |

### 6.3 Riskiest flows

**A. AI grading → released grade** (AI-ASSESS-03..08, §18)
1. Student submits → stored in S3 → malware scan → `SubmissionReceived` event.
2. Grading worker loads a **frozen** rubric, item version and model configuration.
3. AI gateway calls the model → **structured score output** (JSON schema).
4. Deterministic validator checks mark bounds, evidence links and recomputes totals.
5. Moderation policy decides: auto-hold if high-stakes, low confidence, anomaly or failed calibration → **human moderator**.
6. `assessment` module writes an **immutable grade revision** (status: provisional).
7. Authorized release by a registrar role → `GradeReleased` event → student notified.
8. Every step is linked by correlation ID in the audit log, so the decision can be fully reconstructed later.

**AI never calls a "write grade" API.** Only step 6 writes grades, and only from validated input.

**B. Tenant-scoped request** (TEN-01/02)
1. Request arrives with an access token from Keycloak.
2. Guard verifies the token, loads memberships from the server (never from headers), and checks OpenFGA.
3. Each database transaction sets `app.tenant_ids` (allowed scope) with `SET LOCAL`; RLS policies filter every row.
4. Response passes through, and access to sensitive data is written to the audit log.

**C. Payment webhook** (CMS-FIN-02, FINF-04)
Signed webhook → verify signature → **idempotency key = provider event ID** (unique constraint) → post a balanced journal in one transaction → outbox event. Replays do nothing.

---

## 7. Security, tenancy and compliance design

- **Defense in depth for tenants:** policy check (OpenFGA) **plus** PostgreSQL RLS **plus** tenant-prefixed S3 keys **plus** tenant-tagged cache keys, queues and logs. Automated **cross-tenant negative tests** run in CI for every new endpoint (TEN-02 acceptance).
- **HQ break-glass access:** time-limited (at most 24 hours), purpose-bound grants with two approvers, stored as OpenFGA tuples with expiry. A break-glass grant covers only its own tenant and is never on an inheriting HQ role: HQ emergency access to a franchise is a break-glass grant of a franchise-level role on a temporary membership in that franchise (decision log 2026-12-19, flagged for owner review). They raise an alert and an independent review (TEN-05).
- **Audit log:** append-only table. Each row includes a hash of the previous row (hash chain) and is exported continuously to S3 with **Object Lock** (cannot be changed or deleted). Any break in the chain raises an alert (SEC-07).
- **Encryption:** TLS 1.3 at the edge; KMS-encrypted database, S3 and backups. **Separate KMS keys** for sensitive data classes (biometric, counseling, safeguarding) per §16.
- **Secrets:** AWS Secrets Manager; short-lived IAM roles for services; no long-lived keys.
- **Privacy:** data classification tags on columns; retention jobs; legal hold flag; deletion workflow that respects lawful retention (SEC-08). A country policy registry drives residency and consent (TEN-06).
- **Environments:** prod, staging and dev in separate AWS accounts. Synthetic data only outside prod.
- **Release gate:** pipeline blocks deploys on critical SAST/SCA/DAST findings (SEC-13, NFR-07).

---

## 8. AI architecture

```
Student / staff UI
   → NestJS API (authz, tenant scope, rate limit)
      → AI Gateway
           1. Load agent config (versioned, approved)          AI-TEACH-01
           2. Retrieve from pgvector, filtered by tenant,
              course version and permissions BEFORE the model   TEN-03, AI-TEACH-03
           3. Redact personal data not needed                   SEC-09
           4. Call model (pinned version, timeout, quota)       NFR-03
           5. Tool calls: allow-listed, schema-validated,
              consequential ones need approval                  SEC-10
           6. Output checks: citations present, safety,
              confidence → escalate to human if low             AI-TEACH-07
           7. Write AgentRun record (model, prompt template,
              retrieval refs, tools, output)                    AI-ASSESS-08
      ← streamed response with citations
```

Key rules:
- **Separate agents, separate permissions.** Tutor agents cannot reach the item bank or active exams (AI-TEACH-08). Grader agents run in a separate worker with their own credentials.
- **Configuration is versioned and frozen** for assessments (§18 "Assessment" gate). A model update never silently changes an active exam.
- **Kill switch** per agent, per course and per tenant (SEC-10).
- **Fallback:** if the primary model is down or slow, switch to the secondary provider for tutoring, or show text-only "AI temporarily unavailable, here are the course materials, ask a human" (AI-TEACH-05). **Grading waits**; it never falls back to a different, uncalibrated model.
- **Cost control:** per-learner and per-tenant token budgets, caching of repeated content, smaller models for simple tasks (quiz checks, summaries), larger models only for teaching dialogue and essay grading.
- **Evaluation pipeline:** golden datasets per course, calibration against expert marks (NFR-08: ≥ 90% within tolerance), fairness checks by subgroup, red-team prompt-injection suite (SEC-09). Runs on every agent or model change.
- **Live voice classes:** LiveKit room + an AI voice agent that uses the same gateway (so the same audit and limits apply), with captions and a text alternative.

---

## 9. Risks and mitigations

| # | Risk | Likelihood | Impact | Mitigation |
|---|---|---|---|---|
| R1 | **Scope too big** for the team and timeline (~148 requirements) | High | High | Strict phasing (section 10); thin end-to-end slices; buy commodity parts. |
| R2 | **Regulators or accreditors reject AI-led delivery** | Medium | Very high | Platform keeps humans in every award decision; country/program gates (REG-01, HEF-01); legal review before each launch. Architecture also supports human instructors. |
| R3 | **Cross-tenant data leak** | Medium | Very high | Two-layer isolation (authz + RLS); CI negative tests; pen tests (§27). |
| R4 | **AI grading not accurate or fair enough** | Medium | High | Calibration gate blocks release (≥ 90% within tolerance); 100% human moderation of summative and high-stakes marks and a 10% human sample of formative marks in the first exam pilot; every low-confidence, anomalous or disputed score, whatever the assessment type, to independent human moderation (AI-ASSESS-07); appeals to an independent human (owner decision 2026-12-21, M1 Q-32). |
| R5 | **AI inference cost grows faster than revenue** | Medium | High | Quotas, model tiering, caching, cost dashboards per learner and franchise; cost ceiling set before pilot. |
| R6 | **AI provider outage or behavior change** | Medium | Medium | Gateway with version pinning, second provider, frozen grading configs, text fallback. |
| R7 | **Running Keycloak/OpenFGA is too much ops work** for a small team | Medium | Medium | Managed Keycloak hosting first, then WorkOS, then Auth0 (+ Auth0 FGA) (change 13, ADR-004 "revisit when"). |
| R8 | **Data residency demanded earlier than planned** | Low–Medium | High | Regional-cell design and `home_cell` from day one; no cross-cell joins. |
| R9 | **Exam-time spike or outage** | Medium | High | Autosave to Valkey + Postgres every ≤ 15 s; pre-scale before exam windows; load test at 2,000 concurrent exams; exam continuity runbook. |
| R10 | **Untrusted code escapes the sandbox** | Low | Very high | Separate AWS account, microVM isolation, no network, resource limits, regular pen tests. |

**What would make us change direction:**
- Team has strong Java or .NET experience → still keep the same architecture, but change the language (ADR-001).
- Must launch in 3+ residency zones at once → move cell work to Phase 1.
- Main customers or partners are Microsoft-centric or come with Azure credits → Azure (ADR-003).

---

## 10. Phased delivery plan

Aligned with SRS §20 and follows the SRS §27 delivery order (owner decision 2026-12-20): settlements and quality dashboards come with learning and AI delivery (Phase 2); master franchise hierarchy, regional deployments, localization and more countries come with assessment and exams (Phase 3). **The SRS wins** wherever this plan differs from its text (owner decision 5, 2026-12-20); only the SRS's own open decisions (§21, §28) stay open. Each phase ends with a working, tested slice, and **each phase exit needs academic, legal, security and operational sign-off** (SRS §27) by named signatories (owner question M1 Q-31).

Three SRS rules sit over every phase:

- **Acceptance evidence before production** (SRS §1): a requirement that ships in a release has its acceptance evidence before that release reaches production. Hence the go-live gates in 10.1.
- **HEF before activation** (SRS §29): each HEF requirement is mandatory before the program or territory it applies to is activated, and §30 asks to validate HEF-01..15. The phases below say when each is built; activation of a program or territory waits for every HEF item that applies to it. For the pilot (owner decision 2026-12-21, recommended solution interpreting §29 and §20 against §30, M1 Q-30): HEF-01, HEF-02, HEF-03 (publication before payment; partner agreements only with a partner), HEF-04 and HEF-12 must be validated before it activates for real students, plus HEF-15 if the legal review finds Pakistan requires enrolment reporting; HEF-05, HEF-06, HEF-07 and HEF-13 do not apply to the pilot program; HEF-08 and HEF-09 gate the exam pilot, HEF-10 the first award, HEF-11 the Phase 2 quality dashboards and HEF-14 the AI pilot.
- **Franchise release acceptance** (SRS §27): FMS-01..10, OPS-01..11, FINF-01..07, TEN-01..09 and REG-01..06 verified, with cross-tenant penetration tests, royalty reconciliation, country launch denial, student transfer and franchise closure drills, and no unresolved critical security or safeguarding defect at go-live (scope against the pilot: M1 Q-30).

Task lists: Phase 0 → [`docs/milestones/m0-foundation.md`](../milestones/m0-foundation.md); Phase 1 → [`docs/milestones/m1-pilot.md`](../milestones/m1-pilot.md) (approved on 2026-12-19, amended 2026-12-20). Placements of requirements that had no phase come from the SRS coverage audit (`docs/traceability/`) and the owner's decisions of 2026-12-20; each is a dated row in `docs/00-decision-log.md`, and lead placements are marked there as taken under standing authority.

| Phase | Goal | Scope (SRS IDs) | Exit criteria |
|---|---|---|---|
| **0. Foundation** (≈ 6–8 weeks) | Prove the hardest parts | Monorepo, CI/CD with security gates, AWS accounts, Keycloak, OpenFGA, tenant RLS, audit log, data model core, outbox, observability. SEC-01..05, SEC-07, TEN-01/02, TEN-04 (identity, MFA, scoped access, revocation) | Cross-tenant negative tests pass; audit chain verified; threat model done. |
| **1. HQ + direct franchise pilot** (SRS §27 Phase 1, §20 CMS pilot) | Recruit and admit students through one franchise, safely | FMS-01..09 (FMS-04 without the centre directory until centres exist), OPS-01..03, OPS-06 (a transfer moves no money while HQ collects), CMS-ADM-01..06, HEF-02, CMS-SIS-01..03 (CMS-SIS-01 with academic history and accommodations), CMS-SIS-06 (enrolment letters), CMS-FIN-01..03 (refunds with dual approval), CMS-FIN-06 (pilot financial reports with export controls; SRS §20 CMS pilot, M1 Q-34), CMS-SVC-02 (helpdesk, accessibility requests, complaints, counselling referrals, sensitive routing), CMS-AWARD-04, CMS-AWARD-05 (email and in-app; SMS optional), REG-01/02, REG-06, HEF-01, HEF-03 (awarding body and recognition limits before payment), HEF-12, public website (Payload; only HQ publishes until OPS-10), plus everything in 10.1. Curriculum through reviewed reference-data files (CMS-SIS-02). | One franchise onboarded end to end; an applicant becomes an enrolled student; payment reconciled; closure drill passed; four-way sign-off. Real students and real personal data only after every go-live gate. |
| **2. Learning, AI teaching, franchise finance and quality dashboards** (SRS §27 Phase 2, §20 LMS and AI pilots) | Deliver courses with AI tutors; settle with franchises; quality dashboards | Learning: LMS-COURSE-01..03/05, LMS-COURSE-04 (SCORM, cmi5, Common Cartridge import and export with a round trip), LMS-COURSE-06, LMS-CLASS-01..06, AI-TEACH-01..08 (text first; speech and avatar optional), AI gateway, evaluation pipeline, SEC-09/10, curriculum authoring service (LMS-COURSE-02). AI governance (SRS §18, §20): AI incident reporting, red-team tests, model cards, dataset provenance, bias monitoring, cost quotas, provider outage fallback, AI identity label, correction and escalation channel, model-rollback runbook. Services: CMS-SVC-01 (AI adviser), CMS-SVC-03 (library behind a `LibraryProvider` port). Finance after the pilot: FINF-01..07 (royalties, settlements, payouts with dual approval, arrears policy flag, `AccountingExport` port), CMS-FIN-04, CMS-FIN-05 and the statutory reports of CMS-FIN-06 (owner decision 2026-12-21, M1 Q-34: not on the CMS pilot path). Quality: OPS-11 and HEF-11 dashboards with small-cohort suppression and corrective-action escalation; operational metrics first (enrolment, support, complaints, finance, AI tutor use), outcome comparisons as Phase 3 data arrive. | Expert review of AI lessons; adversarial test suite passes; fallback works; royalty reconciliation; four-way sign-off. |
| **3. Assessment, exams and scale-out** (SRS §27 Phase 3, §20 exam pilot) | AI-assisted grading with human moderation; more franchises, regions, languages and countries | AI-ASSESS-01..09 (objective items deterministic; essays, projects and oral answers by rubric-based AI; independent moderation of high-stakes, low-confidence, anomalous or disputed scores; oversight model decided 2026-12-21, M1 Q-32: 10% human sample of formative marks, 100% moderation of summative and high-stakes marks, every low-confidence, anomalous or disputed score to independent human moderation (AI-ASSESS-07), release only at ≥ 90% calibration, a second human marker beyond the course tolerance, appeals to an independent human), LMS-EXAM-01..06 (server autosave ≤ 15 s; proportionate identity checks; proctoring optional and off unless decided per country with notice, lawful basis and an alternative route), grade ledger, appeals, code sandbox (Judge0), examination-continuity runbook. Records: CMS-SIS-04, CMS-SIS-05 (without graduation clearance), CMS-SIS-06 (transcripts, standing reports). LMS-COURSE-04 (QTI import and export). HEF-03 (partner agreements), HEF-13 (mobility). Scale-out: master franchise hierarchy with regional and master users in the HQ portal filtered by subtree, second regional cell, localization/RTL (REG-03), additional country launches. | Calibration ≥ target (NFR-08); load test with 2,000 exams; interruption recovery; appeal flow; second region live; four-way sign-off. |
| **4. Operations and quality assurance** | Centres, local support and audits | OPS-04 (centres; earlier if the second franchise is a support centre), FMS-04 verified centre directory, OPS-09 (appointments, service-level timers, academic escalation; the safeguarding route is in Phase 1), OPS-10 (brand management), REG-05 (audits), HEF-15 (regulatory reporting), HEF-08 (examination centres). | Audit and corrective-action cycle; four-way sign-off. |
| **5. Credentials and growth** | Graduation and further growth | CMS-AWARD-01..03, CMS-SIS-05 (graduation clearance), HEF-10, HEF-07 (placements), virtual labs (LMS-LAB-*), research (CMS-SVC-04, HEF-05/06), CMS-SVC-05 (careers, alumni, surveys), franchise identity federation (TEN-04 "where approved": issuer bound to its tenant, never linked by email), mobile app | Signed credential verification; DR drill passed; four-way sign-off. |

**Honest consequences of the SRS order:** quality dashboards in Phase 2 show operational metrics first; academic-outcome metrics wait for Phase 3 data. Settlements in Phase 2 come after the pilot: Milestone 1 keeps HQ collecting tuition (M1 Q-8), so the pilot needs no settlement.

### 10.1 Go-live gates

These must exist before any real student or any real personal data (owner decisions 3, 5 and 6, 2026-12-20). They are Milestone 1 tasks (lead decision, flagged): the staging exit uses synthetic data only (M1 Q-6) and may pass before them, but **Milestone 1 closes only when every gate task is done.**

| Gate | What must exist | SRS | Milestone 1 tasks |
|---|---|---|---|
| (a) Teach-out plan | A funded, approved teach-out plan per franchise (plan document, successor HQ, approver not the requester), checked before activation | HEF-12, REG-06 | 21, 42 |
| (b) Safeguarding route | A safeguarding report route to a designated HQ officer (and a named alternate) through assignment-based access, with its own permission | OPS-09, REG-04 | 45, 47 |
| (c) Privacy module | Data-subject requests, retention jobs, legal holds, correction and deletion, privacy-officer screens | SEC-08, TEN-06 | 46, 47 |
| (d) Security operations and subprocessors | Incident runbook and tabletop drill with notification evidence, an affected-tenant query over the audit log, SIEM, vulnerability management, encrypted backups and a restore drill, segmentation and egress allow-lists; a subprocessor register with data-processing agreements | SEC-06, SEC-11, SEC-12, TEN-07, NFR-05 | 48, 49, 60 |
| (e) Renewal, exit and offboarding, in full | Renewal reminders and remediation; exit and termination with removal of franchise access, students staying with HQ or an approved successor, fund reconciliation and refund obligations; tenant offboarding with export and deletion evidence reviewed independently; the closure and teach-out drill | FMS-10, TEN-09, REG-06, HEF-12 | 50–53, 62 |
| (f) Other SRS items the pilot ships | Refunds with dual approval and franchise refund rules; the full helpdesk with complaints and sensitive routing; the equivalence and transfer-credit workflow; HQ emergency access review and bulk-export limits; enrolment letters; in-app notifications; the requirement-to-test evidence register | CMS-FIN-03, REG-06, CMS-SVC-02, NFR-06, CMS-ADM-06, HEF-02, TEN-05, CMS-SIS-06, CMS-AWARD-05, SRS §20 | 54–59, 61, 63 |

Also before go-live (SRS §20 Production, §27 release acceptance): security assessment and penetration test (SEC-13), restore drill, support training, regulatory approval (the legal country approval, M1 Q-14), no unresolved critical security or safeguarding defect, the 10,000-learner load test with tenant fairness (NFR-04, TEN-08), Drizzle 1.0 GA (section 12 #2), and the production environment. HEF-01, HEF-02, HEF-03, HEF-04 and HEF-12 (and HEF-15 if Pakistan requires it) must also be validated first (owner decision 2026-12-21, M1 Q-30).

**Deferred on purpose:** full virtual labs, a native mobile app, a data warehouse (until the Phase 2 dashboards need one, 02 D22), Kubernetes, Kafka, and regions beyond the second regional cell of Phase 3. Each has a "revisit when" trigger.

---

## 11. Architecture decision records

### ADR-001: Modular monolith in TypeScript (NestJS)
**Status:** Accepted (2026-12-14) · **Related:** §2, NFR-02, NFR-04
**Context:** Large functional scope, moderate scale (10k concurrent), team skilled in TypeScript, team size unknown.
**Decision:** One NestJS modular monolith (API and worker processes), plus separate services only for the AI gateway, grading workers, code sandbox and live classes.
**Alternatives:** Microservices from day one (too much ops and consistency work for the team; no scale need). Python backend (better ML ecosystem, but the team knows TS, and we call models over APIs rather than training them).
**Consequences:** Faster delivery and simple transactions across modules. Module boundaries need discipline (lint rules, ownership of tables).
**Revisit when:** More than 3 squads work on the backend, or one module needs very different scaling.

### ADR-002: PostgreSQL with shared schema, row-level security and regional cells
**Status:** Accepted (2026-12-14) · **Related:** TEN-01/02/03/06, §16, §25
**Context:** Many franchises; strict isolation; global student record; possible data residency.
**Decision:** Aurora PostgreSQL; `tenant_id` + RLS on tenant-owned tables; global academic record with membership-based access; `home_cell` on every tenant to support regional cells later. pgvector in the same database for AI retrieval.
**Alternatives:** Database-per-tenant (strong isolation, but 100+ databases to migrate and operate; hard cross-franchise transfers). Schema-per-tenant (migration pain at scale).
**Consequences:** Cheap to operate; transfers are simple. RLS must be tested thoroughly; one noisy tenant can affect others (mitigate with quotas, TEN-08).
**Revisit when:** A tenant or country needs dedicated infrastructure → give it a dedicated cell with the same code.

### ADR-003: AWS as the cloud provider
**Status:** Accepted (2026-12-14) · **Related:** TEN-06, SEC-11, NFR-01
**Context:** Worldwide franchise; residency needs; AI provider still open.
**Decision:** AWS, using managed services (Aurora, ECS Fargate, S3, ElastiCache, SNS/SQS, KMS, Bedrock).
**Alternatives:** Azure (strong if partners are Microsoft-centric; Azure OpenAI). Google Cloud (strong AI/data tooling; fewer regions in some target markets).
**Consequences:** Broad region choice; several model families through Bedrock. Some AWS lock-in; limited by using containers, PostgreSQL and OpenTofu.
**Revisit when:** A key launch country has no suitable AWS region, or a partner brings major credits on another cloud. Confirm region availability for each target country before Phase 1.

### ADR-004: Keycloak for identity, OpenFGA + RLS for authorization
**Status:** Accepted (2026-12-14) · **Related:** SEC-01/02, TEN-04/05, FMS-09
**Context:** SSO (OIDC/SAML), MFA, per-franchise federation, a deep hierarchy and time-bound delegations; possibly hundreds of thousands of student accounts.
**Decision:** Self-hosted Keycloak (or managed Keycloak hosting) and OpenFGA for relationship-based permissions, backed by PostgreSQL RLS.
**Alternatives:** Auth0/Okta (less ops, but per-user pricing at student scale). Cerbos (simpler attribute-based policies, weaker for hierarchies).
**Consequences:** No per-user fees; full control. We own patching, upgrades and HA for two more systems.
**Revisit when:** The team is fewer than 5 engineers or has no ops capacity → managed Keycloak hosting, then WorkOS, then Auth0 (+ Auth0 FGA). *Updated on 2026-12-16 (change 13).*

### ADR-005: Single AI gateway, multi-provider, Bedrock first
**Status:** Accepted (2026-12-14) · **Related:** AI-TEACH-*, AI-ASSESS-08, SEC-09/10/11, NFR-03, §18
**Context:** Many AI features; strict audit and safety rules; provider not chosen; outages must not stop learning.
**Decision:** All model calls go through an in-house AI gateway (version pinning, tenant quotas, redaction, audit, kill switch). Primary access through Amazon Bedrock; a second provider as fallback for tutoring. The exact models are chosen in the Phase 2 AI pilot by evaluation on IVU course data, not up front.
**Alternatives:** Calling provider SDKs directly from modules (no central audit or quotas). Off-the-shelf proxy such as LiteLLM (good start, but we still need custom audit and policy).
**Consequences:** Providers can be swapped cheaply; one place to enforce rules. We must build and maintain the gateway.
**Revisit when:** A managed gateway covers our audit and policy needs.

### ADR-006: AI proposes, deterministic services decide
**Status:** Accepted (2026-12-14) · **Related:** §2 ("No model may directly write official grades or financial records"), AI-ASSESS-07, HEF-04/09
**Decision:** AI output is always treated as untrusted input. Only domain services can write grades, money or records, and only after schema validation, rule checks and (where required) human moderation. AI agents have no write access to these tables.
**Consequences:** Some extra latency in grade release; full traceability for appeals and regulators.

### ADR-007: Buy real-time and video infrastructure
**Status:** Accepted (2026-12-14) · **Related:** LMS-CLASS-01/02/06
**Decision:** LiveKit for live classes (including AI voice agents); Mux for recordings and on-demand video.
**Alternatives:** Build on raw WebRTC (months of work, hard to run worldwide). Zoom SDK (less control over AI participants).
**Consequences:** Faster delivery and global media networks; usage-based cost. LiveKit can be self-hosted later to cut cost.

### ADR-008: Language for AI services — TypeScript for runtime, Python only for offline data work
**Status:** Accepted (2026-12-14) · **Related:** ADR-001, ADR-005, AI-ASSESS-06, NFR-08
**Context:** IVU calls hosted models over APIs; it does not train or host its own models. AI services are mostly network and streaming work: retrieval, prompt building, tool calls, validation, audit. The team knows TypeScript.
**Decision:**
- **TypeScript/Node.js** for everything that runs in production: AI gateway, agent runtime, tutor agents, grading workers, retrieval/embeddings calls, and the LiveKit voice agent (LiveKit has a Node.js Agents SDK).
- **Python** only for **offline** work: grader calibration and fairness statistics, evaluation analysis, and heavy document parsing/OCR for course ingestion if the TypeScript tools are not good enough. It runs as batch jobs or notebooks, not in the request path.
- Shared contracts (score schemas, AgentRun records) are defined once as JSON Schema / OpenAPI, so both languages use the same shapes.
**Alternatives:** A full Python AI service (FastAPI). Rejected for now because it adds a second production language, a second set of auth/tenant/audit code that must match exactly, and needs hiring, with no real gain for API-based model calls.
**Consequences:** One language in production; tenant isolation and audit code are written once. Some Python AI libraries are richer, so we accept a small gap in tooling.
**Revisit when:** IVU hosts or fine-tunes its own models, needs GPU inference, or a needed AI library exists only in Python and cannot be called as a separate tool.

### ADR-009: Repository and code folder structure
**Status:** Accepted (2026-12-17) · **Related:** ADR-001, ADR-002, `02-database-design.md` D9 (module boundaries), D17 (database roles), D20 (migrations), NFR-04
**Context:** The code base must stay easy to change and scale: modules may later move to their own service and database, and several teams may work in parallel. The local stack has many services (PostgreSQL, Valkey, Keycloak, OpenFGA, an AWS emulator, later LiveKit and the AI gateway).
**Decision:**
- **Repository (Turborepo/Nx convention):** `apps/` holds deployable apps (`api`, later `web`, `ai-gateway`); `packages/` holds shared code (`tsconfig`, `contracts`, later `ui`); plus `docker/` (local development only), `infra/` (OpenTofu), `authz/` (OpenFGA model and tests), `scripts/` and `docs/`.
- **Backend: module first, then feature.** `apps/api/src/modules/<module>/` is one business area and owns its database schema(s) as listed in `02-database-design.md` D9 (for example `assessment` also owns `assessment_secure`, and each module owns its own tables in `sensitive`). Inside a module, code is grouped by feature (`modules/admissions/applications/`, `.../offers/`). Each feature uses light layers where it has real rules: `api/` (controllers, request and response schemas), `application/` (use cases), `domain/` (rules and status machines, no framework code), `infrastructure/` (Drizzle table definitions, database queries and outside adapters). Simple features may use only `api/` and `infrastructure/`. A module's `index.ts` is its only public entry point; it exposes an interface (not concrete classes), so the implementation can later become an HTTP client when the module moves out.
- **Shared technical code** lives in `apps/api/src/platform/` (config, logging, tracing, db, auth, authz, outbox, idempotency, http). It holds no business rules, never imports from `modules/`, and depends on nothing app-specific, so it can move to `packages/` when the first module moves out. `platform/auth`, `platform/authz` and `platform/db` are the only places for login, permission and tenant-context code: modules use them and never call Keycloak, OpenFGA or `set_config` directly. `platform/outbox` and `platform/idempotency` are generic code that takes a module's schema; the per-module `outbox`, `idempotency_keys` and `status_history` tables (D9) are defined in each module's `infrastructure/`. The `audit`, `ref` and `app` schemas are owned by `platform/` (audit writer and sealer, reference data, context functions).
- **Contracts:** API request and response schemas and the event schemas a module publishes live in `packages/contracts/<module>/` from the start, so callers and later services share them without importing module code.
- **Migrations:** `apps/api/db/migrations/<schema>/`, one folder per schema, with one global order across folders and the schema-snapshot diff from D20, so one module's migration history can move with it.
- **No top-level technical-layer folders** (`controllers/`, `services/`, `repositories/`) anywhere. **Tests sit next to the code** (`*.spec.ts`); end-to-end tests of the whole app go in `apps/api/test/`.
- **Docker:** one multi-stage `Dockerfile` per deployable app, inside the app folder: base images pinned by `@sha256:` digest (updated by Dependabot's docker ecosystem); the final stage runs as a non-root `USER` without a package manager or dev dependencies; build-time secrets only through BuildKit `--mount=type=secret`, never `ARG`, `ENV` or `COPY`; every app has a `.dockerignore` excluding `.env*`, `.git` and `node_modules`.
- **Local Docker Compose** is for development only and is split per service: `docker/compose.yaml` only `include`s `docker/<service>/compose.yaml`; each service folder keeps its own config and init files; optional services use Compose profiles; service images are pinned by digest. Ports are published on `127.0.0.1` only; services reach each other on the Compose network. Files under `docker/` contain no secrets: values come from a git-ignored `.env` with placeholders in `.env.example`; realm imports use `${ENV}` placeholders and fake users only; local credentials are never reused in any AWS environment. PostgreSQL init scripts only create extensions, databases, the migrator login and the Keycloak and OpenFGA service logins for their own databases: application login roles come only from migrations (task 7), so they match production, and the local API connects as `app_api`, never as `postgres` or `app_migrator`. Production runs on ECS, defined in `infra/`, never with Compose.
- **Code owners:** `.github/`, `scripts/ci/`, `pnpm-workspace.yaml`, `package.json`, `infra/`, `authz/`, `docker/`, `apps/api/db/`, `apps/api/src/platform/auth/`, `apps/api/src/platform/authz/`, `apps/api/src/platform/db/`, `.githooks/` and `.claude/` need the owner's review (`.github/CODEOWNERS`; enforced when branch protection is turned on).
**Alternatives:** Layer-first folders (simple at first, but every business area mixes and modules cannot be extracted cleanly); full DDD/hexagonal layout in every module (too much ceremony for simple modules); one large Compose file (grows hard to read and review); `platform/` in `packages/` from day one (extra build wiring before any module has moved).
**Consequences:** When a module moves to `apps/<service>`, the changes are limited to that module's wiring, moving `platform/` to `packages/`, and replacing in-process calls behind the module's `index.ts` interface with an HTTP or event client; other modules' code does not change. Teams can own modules; the local stack grows one folder at a time. Lint rules enforce that `platform/` never imports `modules/` (task 6).
**Revisit when:** a second team needs its own deployable app before a module is extracted, or Turborepo is replaced.

---

## 12. Accepted stack changes (2026-12-16)

Accepted by the owner on 2026-12-16. Sources: `docs/research/reports/IVU tech stack alternatives.md` (changes 1–14) and `docs/research/reports/IVU tech stack market adoption.md` (changes 15–17, and the modified change 4). Where these rules and earlier text disagree, this section wins.

| # | Change | Reversibility |
|---|---|---|
| 1 | Toolchain pins: TypeScript `~6.0.3` (typescript-eslint supports only TS <6.1); NestJS 12 as an ESM project; pnpm minimum-release-age stays on with **no exceptions**. Revisit TS 7 when TS 7.1 and typescript-eslint support ship. | Easy |
| 2 | Drizzle: write against the 1.0 API only (no `db._query`); pinned 1.0 RC in Phase 0, 1.0 GA before Phase 1 goes live. Kysely is the named fallback. | Medium |
| 3 | Cache and queues on **ElastiCache for Valkey**, node-based, `noeviction`. | Easy |
| 4 | **OpenTofu**, Terraform-compatible; hire for Terraform/HCL skills; no OpenTofu-only features without an ADR. | Easy |
| 5 | App Runner removed (closed to new customers); ECS Express Mode allowed to start. | Easy |
| 6 | Newest Aurora PostgreSQL major with pgvector, chosen in Phase 0. Set `hnsw.iterative_scan` until pgvector 1.0 is on Aurora. | Hard after launch, easy now |
| 7 | "Sovereign cell" rule: a country whose law requires in-country data gets its own cell, on another cloud or local provider if AWS has no region there. Written Saudi fallback: GCP Dammam (or Oracle). Pakistan: nearest AWS region now; local provider if the draft data law passes. | Medium |
| 8 | Claude Platform on AWS as the second Claude path, **for tutoring capacity failover only** (grading never falls back). It is run by Anthropic and processes only in `us` or `global`, so it is **never used for a tenant or cell whose residency rule needs AWS-only processing or a non-US geography**; the gateway picks the allowed path from the tenant's residency policy. Before it receives live data: zero data retention and Anthropic's data processing agreement in place. Bedrock zero data retention is enforced by an organization-wide SCP (service control policy) that allows only model IDs / Bedrock projects that do not retain data and denies all others (acceptance criterion of the Milestone 1 AWS foundation task). Every AgentRun logs the provider, inference profile and geography. | Easy |
| 9 | Franchise contracts promise "AI processing within [geography]", not within a country; AI budgets include about +10% for residency-pinned inference. | Easy |
| 10 | Vercel AI SDK core as the provider-adapter layer inside our gateway. LiteLLM and Portkey are not in the production path. | Easy |
| 11 | Keep promptfoo with datasets in our own format; add self-hosted Langfuse per region for traces. Langfuse is not the audit log. Traces are written only after the gateway's personal-data masking, carry `tenant_id`, stay in their region, are visible only to a limited operator role, and have a retention limit. | Easy |
| 12 | Next.js security rules: no authorization in middleware alone; 48-hour patch target for critical advisories (the clock starts when a critical GitHub / Next.js advisory is published, as raised by Dependabot security alerts; the engineering lead owns it; the 24-hour pnpm release-age wait counts inside the 48 hours and gets no exception, even for security patches); `next upgrade --ci` in security-only mode; Payload admin deployed separately from the public site; shared cache handler. | Easy |
| 13 | Identity fallback for a small team: managed Keycloak hosting, then WorkOS, then Auth0. | Easy |
| 14 | RLS rules: `FORCE ROW LEVEL SECURITY` on tenant tables; the app role does not own tables, has no `BYPASSRLS`, is not a superuser, is not a member of `rds_superuser` and is not a member of any table-owner role; RLS enforces only coarse walls (tenant, residency); OpenFGA makes fine-grained decisions; FGA tuples sync through the outbox; column protection by views created `WITH (security_invoker = true)` (otherwise a view runs with its owner's rights and skips RLS). A CI test fails if any tenant table lacks `relforcerowsecurity`, if any view over tenant tables lacks `security_invoker`, or if the app role has `rolsuper` / `rolbypassrls`; cross-tenant tests run as the app role. | Easy |
| 15 | UI kit: **shadcn/ui on Base UI + Tailwind CSS**, replacing MUI + MUI X. TanStack Table for ordinary tables, AG Grid Community for heavy grids, Enterprise only if needed. Fallback: Mantine, then MUI. The planned Urdu RTL spike is dropped: the owner decided on 2026-12-16 that an Urdu translation is not needed. Right-to-left support stays an SRS requirement (REG-03); it is checked on shadcn/ui + Base UI when Arabic or another RTL language is added. An accessibility check (WCAG 2.2 AA) of the first screens still applies. | Easy now, hard after Phase 1 |
| 16 | Next.js as a thin layer: portals are mostly client components calling the NestJS API through TanStack Query; server actions and route handlers hold no business logic; every authorization decision is made in the NestJS API, and a check in Next.js is only an extra layer; no Next-only caching for portal data. Review TanStack Start and React Router at the end of Phase 1. | Easy |
| 17 | EKS triggers written into the compute row (see section 5). | Easy (document) |

### 12.1 Changes from database design v2 (approved on 2026-12-17)

`docs/architecture/02-database-design.md` v2 changes these stated rules. Approved on 2026-12-17; where they differ from the text above, these win.

| # | Rule changed | v2 rule | Replaces |
|---|---|---|---|
| 18 | Transfers between franchises | A transfer closes and opens rows in `sis.student_tenant_links`; staff memberships are not student links; academic rows never change (DB-9). Delegations are `core.role_grants` rows with `kind = 'delegation'`, not a separate store | §4.2 "Transfers … change memberships"; ADR-002 "global academic record with membership-based access"; §6.2 `identity-access` "delegations" (now grants of kind `delegation`) |
| 19 | Audit log | Events are inserted without hashes in the business transaction; a sealer job assigns a gap-free sequence and writes signed, chained seals; hourly anchors to S3 Object Lock; no raw personal data; one `audit` schema and sealer per database cluster (DB-10, decided 2026-12-17) | §7 "Each row includes a hash of the previous row" |
| 20 | Module boundaries in the database | No foreign keys across module schemas (including `core`); a test guard blocks cross-module joins and transactions; each module has its own outbox and idempotency table; `INSERT INTO audit.events` is the one allowed cross-schema write in a business transaction (DB-4) | §4.1 module rules (extends) |
| 21 | RLS (extends #14) | `PRIMARY KEY (tenant_id, id)`; HQ is a tenant row; policies use `(SELECT …)` wrappers and `TO <role>`; one login role and pool per service; an `app_api_hq` role for all-tenant scope; a CI manifest of every table's kind and scope columns; per-command policies; scope-defining tables written only through `SECURITY DEFINER` functions. The #14 role checks (no superuser, no `BYPASSRLS`, no `rds_superuser` or table-owner membership) apply to **every login role** in database design D17, not only the API role, and cross-tenant tests run as each of them (DB-1, DB-3, DB-17) | #14 "the app role" (extends to every login role) |
| 22 | AI records retention | AgentRun metadata kept 13 months; AI grading evidence kept permanently with S3 Object Lock (DB-16) | — (new rule) |

First launch country and AWS region decided on 2026-12-21: Pakistan, `me-central-1` (UAE), the closest suitable region since AWS has no region in Pakistan; Bedrock in the nearest region that offers the chosen models, with the data-processing terms recorded; data residency reviewed against Pakistan's data law before go-live (rule 7 applies if that law requires in-country data); by TEN-06, the Bedrock region used for AI must be approved in the country policy before Phase 2 sends personal data to it. The AWS account is still to be created by the owner; Saudi in-Kingdom commitments wait for AWS Saudi general availability.
