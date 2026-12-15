# Architecture review checklist

Go through each area. Note findings as: **Must fix** (blocks build/go-live), **Should fix**, **Nice to have**. Skip areas that don't apply.

## 1. Requirements fit
- Does every major component trace to a requirement or quality target?
- Are any requirements not covered by any component?
- Are quality targets (availability, latency, scale, RPO/RTO) given as numbers, with a way to test them?

## 2. Team and cost fit
- Can the current/hireable team build and run this? What skills are missing?
- Is operational complexity matched to team size (number of services, clusters, databases)?
- Rough monthly running cost at launch and at target scale? Main cost drivers (AI tokens, video, storage, egress)?

## 3. Structure
- Clear module/service boundaries, each owning its own data?
- Is the deployment style (monolith / services) justified?
- Sync vs async used appropriately? Are long or unreliable operations moved to queues?
- Any shared database tables written by multiple modules?

## 4. Data
- Is the data model sound for the core entities? Versioning where history matters?
- Money: decimal types, double-entry where required, currency + rounding rules?
- Consistency: transactions, outbox pattern for events, idempotency keys?
- Retention, deletion, legal hold, backups, restore tested?
- Data residency: where is each data class stored and replicated?

## 5. Multi-tenancy (if applicable)
- Tenant derived server-side from verified identity (never from client input)?
- Isolation enforced at DB (e.g. row-level security), storage, cache, search, queues, logs, analytics, AI retrieval?
- Noisy-neighbour controls (quotas, rate limits)?
- Tenant onboarding/offboarding automated and reversible?

## 6. Security
- AuthN: SSO (OIDC/SAML), MFA for privileged users, session revocation?
- AuthZ: deny-by-default, checked at every API and object, not only in the UI?
- Secrets in a vault, short-lived credentials, no secrets in code or logs?
- Encryption in transit and at rest; key management?
- Tamper-evident audit log for sensitive actions?
- Input validation, file upload scanning, OWASP ASVS coverage?
- Secure SDLC: SAST, DAST, dependency scanning, SBOM, signed builds?

## 7. AI / LLM components (if applicable)
- Model access goes through one gateway (routing, version pinning, redaction, quotas, audit)?
- Retrieval filtered by tenant and permissions *before* the model sees it?
- Prompt-injection and data-leak defences; retrieved content treated as untrusted?
- Tool calls scoped, schema-validated, and approved for consequential actions? Kill switch?
- AI never writes official records directly — a deterministic service validates and a human gate exists where needed?
- Evaluation: offline test sets, calibration, bias monitoring, regression tests on model change?
- Fallback when the provider is down or slow; cost ceiling per user/tenant?

## 8. Reliability and operations
- Single points of failure? Multi-AZ? Regional failover where needed?
- Timeouts, retries with backoff, circuit breakers, dead-letter queues?
- Observability: logs, metrics, traces with correlation IDs; alerts on user-facing symptoms?
- Runbooks, incident process, DR drill, load test plan?

## 9. Delivery
- Is there a thin, end-to-end first slice that proves the riskiest assumptions?
- Environments separated (dev/test/prod), no real personal data in non-prod?
- CI/CD with automated tests and security gates? Infrastructure as code?

## 10. Decisions
- Are hard-to-reverse decisions recorded as ADRs with alternatives and consequences?
- Are open questions listed with an owner and a deadline?
