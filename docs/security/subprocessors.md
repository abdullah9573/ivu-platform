# Subprocessor register

**Status:** Draft register for legal review · **Date:** 2026-12-24 · **Task:** Milestone 1 task 49, go-live gate (d) (`docs/milestones/m1-pilot.md`)
**Requirement:** SEC-11 "Prohibit vendor training on IVU personal data by default; contractually control subprocessors and transfers", acceptance "Review vendor configuration and agreement evidence". Also TEN-06 (residency and transfer restrictions, lawful basis) and SEC-08 (minimization, retention).
**Owners:** engineering keeps this register; legal prepares the data-processing agreements (owner decision 2026-12-20, go-live gate (d)); the owner approves each new subprocessor.

## 1. Answer first

- **No outside company processes IVU personal data today.** Nothing runs in the cloud yet (the AWS account does not exist, M1 Q-1), and staging will only ever hold synthetic data (M1 Q-6, Q-26).
- **No data-processing agreement is signed.** Every row below says "Not signed: needed before go-live". The register never says an agreement is signed, a vendor is approved for real data, or a transfer is lawful unless the decision log records it.
- **Every legal point is open for the owner's legal review** (section 6). This document is an engineering inventory, not legal advice, and makes no claim about any vendor's terms that legal has not checked.
- **The gate:** no environment may receive real personal data while any outside company it uses has no row here with status `in use` and a signed agreement reference. A unit test (section 4) keeps the provider settings of the API and worker config and this register in step; it does not see every possible outside destination (section 4 says what it covers).

## 2. How this register is kept

1. **Before a real adapter merges.** A pull request that adds a real (non-fake) value to a provider setting adds or updates the matching row here and the provider-settings table in section 4. The unit test fails otherwise. Any other change that sends personal data to a new company (a new setting, endpoint, SDK or managed service) adds its row in the same pull request; reviewers check this, since the test cannot.
2. **Before real data.** Legal signs the data-processing agreement and confirms the region and transfer basis; engineering records the agreement reference in the form ``Signed: `<document ID>` `` (a document ID or contract number only, never a copy of the contract or a personal contact) and changes the status to `in use`. The unit test refuses an `in use` row without that form. Changing a status to `in use`, or recording an agreement reference, needs the owner's approval on the pull request, like the sensitive reference data rule (AGENTS.md section 6).
3. **No training on IVU data.** Each row records how "no training on IVU personal data" is enforced: by agreement, by a setting, or both. Legal confirms the agreement side; engineering keeps the evidence of the setting (SEC-11).
4. **Region.** The data's region must be approved in the country policy of each country whose people's data it holds (TEN-06; for AI processing, Decisions 47 of the Milestone 1 list).
5. **Review.** Re-check the register at every phase exit (SRS §27) and whenever a provider changes its terms, region or own subprocessors.

**Status values** (checked by the unit test):

| Status | Meaning |
|---|---|
| `in use` | Processes IVU personal data in some environment. Needs a signed agreement reference. No row has this status today. |
| `chosen, not in use` | Named by a recorded decision; no environment sends it personal data yet. |
| `planned, not chosen` | The decision log names the kind of service or candidates, but the company is not chosen. |
| `not used` | A recorded decision says the pilot does not use this kind of service. |

## 3. Register

Region abbreviation: `me-central-1` is the AWS Middle East (UAE) region, the first region (Decisions 41). "Transfer basis" is what makes it lawful to process a Pakistani person's data outside Pakistan; legal decides it (section 6).

| ID | Company and service | Personal data it would process | Purpose | Region and transfer basis | Port in our code | Today in code | Status | Data-processing agreement | No training on IVU data |
|---|---|---|---|---|---|---|---|---|---|
| SP-01 | Amazon Web Services: core hosting (ECS Fargate, Aurora PostgreSQL, S3, ElastiCache for Valkey, SNS and SQS, KMS, Secrets Manager, CloudWatch, CloudTrail) | All personal data the platform holds: identity and contact data, applications and documents, student records, finance records, audit evidence; sensitive fields encrypted with IVU-controlled KMS keys | Run the platform (ADR-003) | `me-central-1` (Decisions 41); transfer basis: legal review (Q-2 residency review) | `ObjectStorage`, `EventPublisher`, `PersonalDataKeyStore`, `AuditSigner`, `AuditAnchor`; database and Valkey through settings | Real: `S3ObjectStorage`, `SnsEventPublisher`. Fakes: `InMemoryObjectStorage`, `InMemoryEventPublisher`, `LocalKeyStore` (production gets the fail-closed `UnconfiguredKeyStore` until task 14), development signer and `InMemoryAuditAnchor` until task 13. Locally the Floci emulator, synthetic data | `chosen, not in use` | Not signed: needed before go-live | To confirm in the agreement (legal) |
| SP-02 | Amazon Web Services: Amazon SES (email) | Recipient email address; message text rendered at send time (may hold names and notices); delivery and bounce status | Notifications (CMS-AWARD-05, task 7); recommended also as the SMTP relay for Keycloak's account emails (set-up and reset links), which no task names yet (open engineering point, flagged with task 10) | Same region as SP-01: the code has one `AWS_REGION` setting for S3, SNS, SQS, SES and GuardDuty, so a different SES region needs a code change and a decision (availability checked in task 9); transfer basis: legal review | `EmailSender` | Real: `SesEmailSender` (`EMAIL_PROVIDER=ses`). Fake: `LocalMailSinkSender` to Mailpit (local only) | `chosen, not in use` | Not signed: needed before go-live (same AWS agreement as SP-01) | To confirm in the agreement (legal) |
| SP-03 | Amazon Web Services: GuardDuty Malware Protection for S3 | Content of uploaded files (application documents, identity evidence), scanned in place | Upload scanning (SEC-05, task 6) | Same region as SP-01 (one `AWS_REGION` setting; availability checked in task 9); transfer basis: legal review | `MalwareScanner` | Real: `GuardDutyMalwareScanner` (`MALWARE_SCANNER=guardduty`). Fake: `LocalFakeMalwareScanner` (local only) | `chosen, not in use` | Not signed: needed before go-live (same AWS agreement as SP-01) | To confirm in the agreement (legal) |
| SP-04 | Amazon Web Services: CloudFront, AWS WAF (with WAF CAPTCHA) and Shield | IP address, user agent, request paths, CAPTCHA tokens; WAF logs | Edge protection, rate limits, CAPTCHA on registration (SEC-06, task 12, Q-12) | Global edge locations; WAF log region decided in task 12; transfer basis: legal review (section 6, question 3) | None (infrastructure in task 12) | Not built | `chosen, not in use` | Not signed: needed before go-live (same AWS agreement as SP-01) | To confirm in the agreement (legal) |
| SP-05 | Amazon Web Services: Amazon Bedrock (AI models) | Learner prompts and AI outputs after the AI gateway's personal-data masking; none in Milestone 1 (AI delivery is Phase 2) | AI teaching and grading through the AI gateway (ADR-005, Decisions 39) | Nearest region that offers the chosen models (Decisions 41). A cross-region inference profile can route a request to other regions within its geography, so Phase 2 must pin the profile type and its destination regions, every one approved in the pilot country policy before personal data is sent (Decisions 47); the inference geography is logged on every AgentRun (architecture section 12 #8); transfer basis: legal review | AI gateway (Phase 2; not built) | Not built | `chosen, not in use` | Not signed: needed before Phase 2 sends personal data; data-processing terms to be recorded (Decisions 41) | Service control policy allowing only models that keep no data (task 9, architecture section 12 #8); agreement side to confirm (legal) |
| SP-06 | Anthropic: Claude Platform on AWS (second Claude path) | Tutoring prompts and outputs, on capacity failover only; grading never falls back | Tutoring failover (architecture section 12 #8) | Processes only in `us` or `global` (architecture section 12 #8), so never for a tenant whose residency rule needs AWS-only or non-US processing; transfer basis: legal review | AI gateway (Phase 2; not built) | Not built | `chosen, not in use` | Not signed: a data-processing agreement and zero data retention are required first (decision log 2026-12-16) | Zero data retention required before use (decision log 2026-12-16); agreement side to confirm (legal) |
| SP-07 | Payment provider: Stripe Checkout where it serves Pakistan and the legal entity, otherwise a regional gateway with hosted checkout | Payer name and email, amounts, invoice references, refund details; card data only on the provider's hosted page (IVU never receives card numbers) | Fees and refunds (CMS-FIN-02, FINF-04, tasks 31 and 54) | Unknown until chosen; transfer basis: legal review | `PaymentProvider`, `StatementParser` | Fakes only: `FakePaymentProvider`, `FakeStatementParser` (local only). Production setting `none`: checkout answers 503 | `planned, not chosen` (chosen once the Pakistan legal entity is set, Decisions 39) | Not signed: needed before go-live | To confirm in the agreement (legal) |
| SP-08 | E-signature: Dropbox Sign or DocuSign (Q-19) | Franchise signatories' names, emails and signatures; agreement documents | Signed franchise agreements (FMS-06, task 20) | Unknown until chosen; transfer basis: legal review | `ESignatureProvider` | Fake only: `LocalFakeESignatureProvider` (local only). Production setting `none`: the pilot uses an uploaded signed agreement with two HQ approvals (Q-19) | `planned, not chosen` | Not signed: needed before go-live of the provider | To confirm in the agreement (legal) |
| SP-09 | Accounting system, for example Xero or QuickBooks (Decisions 39) | Payer names, invoice and payment amounts | Accounting (CMS-FIN-03, FINF-06); the pilot uses CSV export to finance staff, so no outside company until a system is chosen | Unknown until chosen; transfer basis: legal review | `AccountingExport` | Fake only: `csv-fake` (local only). Production setting `none` | `planned, not chosen` (before Phase 2 settlements) | Not signed: needed before the system receives data | To confirm in the agreement (legal) |
| SP-10 | SMS: Twilio, only if a pilot country needs SMS (Decisions 39) | Phone number and message text | Optional SMS notices (CMS-AWARD-05) | Unknown; transfer basis: legal review | None yet | Not built | `planned, not chosen` | Not signed: needed before use | To confirm in the agreement (legal) |
| SP-11 | LiveKit Cloud (live classes) | Live audio and video of students and staff, display names, IP addresses; recordings (with consent, LMS-CLASS-02) | Live and AI-led classes (ADR-007, Phase 2) | Unknown; transfer basis: legal review | None yet | Not built | `chosen, not in use` | Not signed: needed before Phase 2 sends personal data | To confirm in the agreement (legal) |
| SP-12 | Mux (video on demand) | Class recordings (faces, voices), viewer playback data | Recordings and on-demand video (ADR-007, LMS-CLASS-02, Phase 2) | Unknown; transfer basis: legal review | None yet | Not built | `chosen, not in use` | Not signed: needed before Phase 2 sends personal data | To confirm in the agreement (legal) |
| SP-13 | Grafana Cloud (logs, metrics, traces) | By rule no IP addresses or user agents (decision log 2026-12-17) and no unnecessary personal data (SRS NFR-10 logging rule); redaction today is by key name (log keys and span attributes), not by value, so error messages, stack traces and URL paths could still carry personal data; pseudonymous IDs (person and tenant UUIDs) and correlation IDs appear | Observability (NFR-10) | Unknown until the account is set up; transfer basis: legal review | OpenTelemetry exporter to a collector (`OTEL_TRACES_EXPORTER=otlp`); the collector's destination is set in task 10 | Tracing off by default (`none`); no Grafana Cloud account | `chosen, not in use` | Not signed: needed before go-live | To confirm in the agreement (legal) |
| SP-14 | Sentry (error reports) | Same rule as SP-13; error reports (messages, stack traces, request data) must be scrubbed of personal data by value before sending | Error tracking (architecture section 5) | Unknown until the account is set up; transfer basis: legal review | None yet | Not built | `chosen, not in use` | Not signed: needed before go-live | To confirm in the agreement (legal) |
| SP-15 | Library content vendor (CMS-SVC-03) | Student identity for access (to be minimized) | Library services; the pilot uses open educational resources (Decisions 39) | Unknown; transfer basis: legal review | None yet | Not built | `planned, not chosen` (Phase 2) | Not signed: needed before use | To confirm in the agreement (legal) |
| SP-16 | Identity-verification vendor (CMS-ADM-02) | Would be identity documents and face images | Applicant identity checks | Not applicable | None | None | `not used` (Decisions 39: manual video-call or postal route in the pilot) | Not applicable | Not applicable |
| SP-17 | Managed Keycloak hosting, company not named (Q-4) | Every identity: usernames, emails, password hashes, second factors, sessions, sign-in IP addresses | Identity for production if the owner chooses managed hosting (ADR-004: managed hosting if the team has fewer than 5 engineers) | Unknown; transfer basis: legal review | None (a deployment choice; no provider setting) | Keycloak self-hosted in Docker locally; staging self-hosts on ECS (Q-4) | `planned, not chosen` (production hosting decided before go-live, Q-4) | Not signed: needed before go-live if chosen | To confirm in the agreement (legal) |

## 4. Provider settings (machine-checked)

Every value of every provider setting in `apps/api/src/platform/config/config.ts` (`*_PROVIDER`, `*_SCANNER`, `*_EXPORTER`) is listed here. `off` sends nothing to anyone. `local` is a fake that production refuses to start with (the `LOCAL_*` lists in the config). Any other value names the register rows of the companies it sends data to. Only the value `none` may be `off`, and `none` is always `off`. New provider settings must keep this naming rule (noted in `config.ts`) so the test sees them. The unit test `apps/api/src/platform/config/subprocessor-register.spec.ts` fails when a setting or value is missing here, when a `local` value is not refused in production, or when a row ID does not exist in section 3. It does not check free-text settings that also decide where data goes: `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` (any HTTPS collector), `AWS_REGION` (the AWS region of SP-01 to SP-03), or settings of apps other than the API and worker (the future AI gateway). Those are checked in review and in the go-live check (section 7).

| Setting | Value | Register rows |
|---|---|---|
| `EMAIL_PROVIDER` | `ses` | SP-02 |
| `EMAIL_PROVIDER` | `local-sink` | local |
| `MALWARE_SCANNER` | `guardduty` | SP-03 |
| `MALWARE_SCANNER` | `local-fake` | local |
| `PAYMENT_PROVIDER` | `none` | off |
| `PAYMENT_PROVIDER` | `fake` | local |
| `ESIGNATURE_PROVIDER` | `none` | off |
| `ESIGNATURE_PROVIDER` | `local-fake` | local |
| `ACCOUNTING_EXPORT_PROVIDER` | `none` | off |
| `ACCOUNTING_EXPORT_PROVIDER` | `csv-fake` | local |
| `VIDEO_PROVIDER` | `none` | off |
| `VIDEO_PROVIDER` | `local-fake` | local |
| `OTEL_TRACES_EXPORTER` | `none` | off |
| `OTEL_TRACES_EXPORTER` | `otlp` | SP-01, SP-13 |
| `OTEL_TRACES_EXPORTER` | `console` | SP-01 |

`console` prints spans to standard output, which goes to CloudWatch Logs in AWS (SP-01).

## 5. Not separate subprocessors

These run inside IVU's own AWS account (covered by SP-01) or never see real personal data:

- **Self-hosted on our AWS account:** Keycloak (identity) for staging; production hosting is open (Q-4, SP-17), OpenFGA (authorization), PostgreSQL and Valkey (as SP-01 managed services), Langfuse (AI traces, masked and regional, architecture section 12 #11), Payload CMS (website), the AI gateway and the code sandbox (separate AWS account, still AWS).
- **Local development only, synthetic data:** Floci (AWS emulator), Mailpit (mail sink), Testcontainers.
- **Engineering tools:** GitHub (source code, CI, Dependabot). The repository holds only clearly fake data (AGENTS.md section 6) and gitleaks scans for secrets, so GitHub receives no IVU personal data while those rules hold. Legal confirms this view (section 6, question 9).
- **Fallback not in use:** Keycloak's built-in reCAPTCHA (Google) is the written fallback for CAPTCHA (Q-12). Turning it on would add Google as a subprocessor and needs a row here first.

## 6. Open legal questions for the owner

Each needs the owner's legal adviser. Engineering does not answer them.

1. **Who contracts.** Which IVU legal entity signs the data-processing agreements, and what is each franchise's role (controller, joint controller or processor) for the data of its students? This decides who must list these subprocessors in which notice.
2. **AWS terms and hosting in the UAE.** Which AWS data-processing terms apply (record the reference in SP-01 to SP-05), and is hosting Pakistani students' data in `me-central-1` allowed, on what transfer basis (the residency review of Decisions 41 and architecture section 12 #7)?
3. **CloudFront edge locations.** Requests pass through edge locations outside the UAE. Acceptable, or should the edge be limited to certain locations (SP-04)?
4. **Bedrock region.** If the chosen models are not offered in `me-central-1`, which region, and which cross-region inference profile with which destination regions, is acceptable for AI processing, on what transfer basis, before the country policy approves it (Decisions 47; SP-05)?
5. **Anthropic fallback.** Claude Platform on AWS processes only in the US or globally. Recommendation: keep it off for the Pakistan pilot unless legal approves the transfer and the country policy allows it (SP-06).
6. **Payment provider.** Once the legal entity is set: the provider's data-processing terms, its own subprocessors, and the card-data (PCI) scope of a hosted checkout (SP-07).
7. **Notice and change control.** Must the public privacy notice list these subprocessors, and how much notice must franchises and students get before a new subprocessor is added?
8. **Pseudonymous IDs in observability.** Do person and tenant UUIDs in logs and traces count as personal data for SP-13 and SP-14, and which hosting region must those accounts use? Redaction today is by key name only; is value-level scrubbing required before those accounts receive data?
9. **Engineering tools.** Confirm that GitHub is not a subprocessor while the repository holds no real personal data.
10. **Vendor-side retention.** Confirm that each vendor's own retention fits the retention periods of Decisions 38 (for example SES message logs, WAF logs, GuardDuty findings).
11. **No training.** For each row, confirm the agreement forbids training on IVU personal data by default and record the clause reference (SEC-11).

## 7. Go-live check (gate (d))

Before any environment receives real personal data:

- [ ] Every outside company that environment sends data to has a row with status `in use` and a signed agreement reference (owner-approved pull request).
- [ ] Each row's region is approved in the country policy of every country whose people's data it holds (TEN-06, Decisions 47).
- [ ] Each row's "no training" evidence is recorded: the agreement clause and, where one exists, the setting (SEC-11).
- [ ] Every question in section 6 that applies to that environment has a recorded answer in `docs/00-decision-log.md`.
- [ ] Rows still `chosen, not in use` or `planned, not chosen` are not configured in that environment (provider settings `none`). `EMAIL_PROVIDER` and `MALWARE_SCANNER` have no `none` value and production refuses their local fakes, so a production worker always uses SES and GuardDuty: SP-02 and SP-03 must be `in use` before the worker runs with real data. Nothing in the code checks the register; this checkbox is the control.
- [ ] `AWS_REGION` is set explicitly to the approved region in that environment (the config default is `us-east-1`, and production does not refuse it yet: open engineering point, flagged with task 10), and the trace collector's destination (`OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` and the collector's own exporter) is a row that is `in use`.
