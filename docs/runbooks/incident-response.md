# Runbook: security incident response

What to do when a security or privacy incident is suspected, from the first alert to the postmortem. It covers everything SRS §20 lists for incident runbooks (severity, escalation, communication, containment, recovery, evidence preservation, postmortem) and the disclosure to affected tenants and people that TEN-07 asks for. Milestone 1 task 48, go-live gate (d) (decision log 2026-12-20 and 2026-12-22).

This runbook names **roles only**. It never holds a personal name, phone number, email address, internal hostname, IP address or cloud account ID: those live in the on-call tool and the access-controlled incident record, never in the repository.

Related runbooks: identity job alerts (`docs/runbooks/identity-jobs.md`), HQ privileged grants and the two-person removal fallback (`docs/runbooks/hq-bootstrap-grants.md`), the audit sealer's re-baseline after a restore (`apps/api/AGENTS.md`, "Audit runbook"). The drill record template is `docs/security/drills/tabletop-drill-template.md`; completed drills sit next to it.

## 1. Roles

| Role | Who holds it | What they do in an incident |
|---|---|---|
| Incident commander (IC) | The on-call engineer who takes the alert, until they hand over to the security lead | Declares the incident and its severity, opens the incident record, runs the timeline, decides containment steps, calls in the other roles. One IC at a time; the handover is written in the record. |
| Security lead | The person holding the HQ `security_auditor` role on duty | Owns the investigation and the evidence. Runs the affected-tenant query (section 7). Becomes IC for SEV-1 and SEV-2. |
| Privacy lead | The person holding the HQ `privacy_officer` role on duty | Decides whether personal data was affected and which disclosure rules apply; approves every notice to tenants, people and regulators. |
| Engineering lead | The lead of the affected service | Containment and recovery in the system; rollback and restore. |
| Communications lead | Named by the IC (HQ operations by default) | Drafts the notices from the templates in section 8; keeps one status channel up to date. |
| Franchise contact | Each affected franchise's `franchise_director` | Receives the tenant notice; tells HQ about local effects; passes nothing to students that the privacy lead has not approved. |
| Executive sponsor | The owner | Told within the times in section 2 for SEV-1 and SEV-2; decides on outside help, legal counsel and public statements. |

Two-person rule: any step that changes access for an HQ privileged holder uses the two-person removal (`/v1/privileged-removals`, Milestone 1 task 4), never a database edit.

## 2. Severity

Choose the highest level that fits. When unsure, choose the higher one: lowering it later is cheap.

| Level | Meaning (any one is enough) | Examples | Respond within | Tell the executive sponsor |
|---|---|---|---|---|
| SEV-1 | Confirmed access to another tenant's data or to personal data of many people; confirmed takeover of an HQ privileged account; audit log tampering detected; exam items or answers exposed during an open exam window; the platform is down for every tenant. | An audit verifier finding (for example `chain-entry-missing`); a franchise admin reading another franchise's students. | 15 minutes, around the clock | At once |
| SEV-2 | Suspected (not yet confirmed) SEV-1; confirmed access to one tenant's personal data by someone without the right; a leaked secret or key that can reach production data; an AI agent reaching data it must not (TEN-03, AI-TEACH-08). | A staff token used from an unexpected place; a secret found in a log. | 1 hour, around the clock | Within 4 hours |
| SEV-3 | A weakness or misuse with no sign of data access yet; one service degraded for some tenants; a failed control that another control covered. | Denied-access spike from one account; a dependency with a critical advisory. | Next working day | In the weekly report |
| SEV-4 | A minor finding or a false alarm worth recording. | One-off denied request; a scan finding with no exploit path. | Within a week | Not needed |

## 3. Detection and escalation

1. An alert arrives (worker alerts such as an audit verifier finding like `chain-entry-missing`, `identity-privileged-removal-unanswered` or `authz.authz-foreign-tuple`; the SIEM once it exists; a report from a franchise, a student or a researcher).
2. The on-call engineer acknowledges it in the on-call tool and becomes IC.
3. The IC opens an incident record with a new reference `inc-<year>-<number>` (for example `inc-2026-001`). Every query, notice and ticket of the incident carries this reference.
4. The IC sets the severity (section 2) and pages the roles the level needs: SEV-1 and SEV-2 page the security lead, the privacy lead and the engineering lead; SEV-3 and SEV-4 open a ticket for the security lead.
5. If the IC cannot reach a role within the response time, they page the next person in that role's rotation, then the executive sponsor.

**On-call tool:** not chosen yet (owner question, decision log 2026-12-22). Until it is, alerts go to the worker log and the lead agent's alert sink only. `TODO(M1-48)`: add the link to the on-call tool and its rotations here when the SIEM part lands (needs tasks 9 and 10).

**SIEM:** `TODO(M1-48)`: Security Hub findings and CloudWatch alarms on the tenant-tagged security events, routed to the on-call tool, and a test alert that reaches on-call (task 48 acceptance). This part waits for wave 7 (tasks 9 and 10: the AWS accounts and the deploy pipeline), see section 11.

## 4. Communication

- **One channel.** The IC opens one incident channel in the team chat, named after the reference. Nothing about the incident goes to other channels, email threads or personal messages.
- **No personal data in the channel or the record.** Use person, tenant and event IDs, never names, emails or student numbers. The record lives in the access-controlled incident store, not in the repository.
- **Status updates** every 30 minutes for SEV-1, every 2 hours for SEV-2, daily for SEV-3, written by the communications lead: what we know, what we did, what is next, when the next update comes.
- **Outside the team:** only the notices of section 8, approved by the privacy lead. No public statement without the executive sponsor.

## 5. Containment

Pick the smallest step that stops the harm; record each step with its time in the timeline.

| Situation | Step | How |
|---|---|---|
| A staff account is suspected of takeover | Sign the person out and lock them | A staff administrator calls `POST /v1/tenants/{tenantId}/persons/{personId}/sign-out`, then offboarding if needed (`docs/runbooks/identity-jobs.md`). |
| An HQ privileged holder is suspected of takeover | Two-person removal with the `suspected_takeover` reason | `POST /v1/privileged-removals`; their grants give no authority while the request is pending (Milestone 1 task 4). |
| A franchise acts against the rules | Suspend the franchise | The lifecycle routes (`core.set_tenant_status()`, task 15): new recruitment and enrollment stop; students keep their records and learning (FMS-08, REG-06). |
| A secret or key leaked | Rotate it | Rotate in the secret store and redeploy; for an audit signing key follow the re-baseline steps in `apps/api/AGENTS.md`. |
| A route or job leaks data | Turn it off | Deploy a fix or remove the route; never patch data by hand. |

Never delete or edit audit events, ledger entries or other append-only history to contain an incident (SEC-07): the tables refuse it, and the evidence is needed.

## 6. Evidence preservation

1. **Freeze the evidence before changing things**, where safety allows: note the time window, the IDs involved (person, account, session, grant, request, correlation), and the event IDs the security lead has seen.
2. **The audit log is the primary evidence.** It is append-only and sealed per tenant stream (D12), so later readers can prove nothing changed if the record names the seal heads at the time of the incident. No route exposes the seals or the verifier results yet: until one exists, the owner reads, as the table owner, the latest head of each affected stream (`audit.sealer_state`: last sequence and seal number) and the latest `audit.verifications` result, and the security lead copies them into the record with a line naming who read them and when. `TODO(M1-48)`: replace this owner step with a seal and verification read for the security auditor (the general audit read API, threat model AUD-6).
3. **Copies:** any export of evidence is made by the security lead, stored only in the incident store, and listed in the record (what, when, by whom, its SHA-256 hash). Copies hold IDs, not raw personal data, unless the privacy lead approves.
4. **Legal hold:** if the incident may lead to a claim or a regulator inquiry, the privacy lead places a legal hold on the affected records (task 46), so retention jobs keep them.
5. **Chain of custody:** every hand-over of evidence is a line in the record.

## 7. Finding the affected tenants and people (TEN-07)

The security lead lists the tenants the incident touched with the affected-tenant query. It reads the audit log across every tenant stream, so only the HQ `security_auditor` may run it, through a current standard grant (never break-glass or delegation); every other caller is refused. Every run writes an audit event with the incident reference. Refusals are audited as follows: a caller the policy guard refuses gets `core.authz.denied` (permission and reason, without the incident reference); a caller the guard lets through but the scope rule refuses (for example a delegation grant of the role; the database already refuses any break-glass grant of this inheriting HQ role) gets the query event with outcome `denied` and the incident reference; input refusals (400, 422) are not audited.

```
GET /v1/security/incidents/affected-tenants
    ?incidentRef=inc-2026-001
    &from=2026-11-01T00:00:00Z&to=2026-12-01T00:00:00Z
    &actorId=<the compromised person id>
```

- **Window:** `from` (inclusive) to `to` (exclusive), UTC, at most 92 days; split a longer incident into several runs.
- **Selectors** (at least one; all given must match): `actorId`, `actorSessionId`, `roleGrantId`, `requestId`, `correlationId`, `targetId`, `subjectPersonId`, `actionPrefix` (an action or its start, such as `core.file`).
- **Answer:** one row per affected tenant, ordered by tenant id, 50 per page (`limit` up to 100, then `cursor`): `tenantId`, `eventCount`, `personCount` (distinct people the events are about; for a tenant named only as a target these may be people of the stream's tenant, so the privacy lead checks the number before a notice states it), `firstOccurredAt`, `lastOccurredAt`. A tenant counts when the event is on its stream or names it as the target. No person ids and no event contents leave the query.
- **Refusals:** 403 for any caller who is not the HQ security auditor; 422 `security.window_invalid` or `security.window_too_long`; 400 for a query without a selector or with an unknown field; 503 `security.audit_reader_unavailable` when the API runs without the audit reader login (`DATABASE_AUDIT_READER_PASSWORD`).
- **Evidence:** each run writes `security.incident.affected_tenants_queried` on the HQ stream with the incident reference as reason code, the selectors, the window and the counts. Copy the answer and the event IDs into the record.

**Affected people:** the query counts them per tenant. Listing them for individual notices is done by the privacy lead through the data-subject tools (task 46) for each affected tenant, so person-level data never leaves the privacy workflow (decision log 2026-12-22).

## 8. Disclosure to tenants, people and regulators (TEN-07)

The privacy lead decides, for each affected tenant and its country, which rules apply (the country policy registry, TEN-06, and legal advice). These internal targets apply unless a stricter rule does:

| Who | When | What | Approved by |
|---|---|---|---|
| Each affected franchise (its `franchise_director`) | Within 24 hours of confirming that its tenant is affected (SEV-1, SEV-2) | Tenant notice (below) | Privacy lead |
| Affected people (students, applicants, staff) | Without undue delay once the privacy lead confirms a risk to them; through the franchise or directly, as the privacy lead decides | Person notice (below), in the person's language | Privacy lead |
| Regulators | Within the legal deadline of each country (for example 72 hours under GDPR-style laws); the privacy lead keeps the deadline list | The regulator's own form | Privacy lead and executive sponsor |
| Awarding and accreditation bodies | When exams, awards or academic records are affected | Short factual notice | Executive sponsor |

**Tenant notice template** (fill the brackets; no personal data):

> Incident reference: [inc-YYYY-NNN]. Between [from] and [to] (UTC), [what happened, in one sentence]. Your organisation [tenant id] is affected: [eventCount] recorded events concern [personCount] people. We have [containment steps]. What you need to do: [steps]. Next update by [time]. Contact: the IVU incident channel for franchises, quoting the reference.

**Person notice template:**

> We are writing about a security incident at Imperial Virtual University ([reference]). On [date], [what happened, plain words]. It may affect [kind of data]. We have [what we did]. We recommend that you [steps]. You can ask questions or exercise your data rights through [privacy contact route].

**Notification evidence** (kept in the incident record and summarised in the drill or postmortem): for each notice, the recipient tenant id or the count of people, the channel, the time sent, who approved it, and the acknowledgement or delivery result.

## 9. Recovery

1. Fix the cause (code, configuration, access) through a normal pull request with reviews; an emergency change gets its review afterwards, within one working day, and a decision-log line.
2. Restore data only from backups, through the restore procedure (SEC-12, task 60), tenant by tenant where possible (TEN-08). After a restore, follow the audit re-baseline steps in `apps/api/AGENTS.md`.
3. Restore access that containment removed only when the security lead agrees, through the normal grant routes.
4. Watch for the same signal for at least 7 days (SEV-1, SEV-2) before closing.

## 10. Postmortem

Within 5 working days of closing a SEV-1 or SEV-2 (10 for SEV-3), the IC writes a blameless postmortem in the incident store:

1. Summary, severity, reference, start, detection, containment and end times.
2. Timeline from the record.
3. Affected tenants and counts of people (from section 7), and the notification evidence (section 8).
4. Root cause and why the controls did not stop it earlier.
5. Findings and fixes: each fix is a task with an owner and a due date; security fixes get a decision-log line.
6. What went well, what to change in this runbook.

A summary without personal data may be added to `docs/security/` when it changes the threat model.

## 11. Exercises and what is not built yet

- **Tabletop drill:** at least once a year and before each go-live, using the template `docs/security/drills/tabletop-drill-template.md`. The first drill, `docs/security/drills/2026-12-22-tabletop-cross-tenant-access.md`, was run by the lead agent on synthetic data (its query and refusal steps are the automated slice test); a drill with the real role holders is still to be held before go-live (`TODO(M1-48)`, owner question in the decision log 2026-12-22).
- **Not built yet (wave 7, tasks 9 and 10):** the SIEM (Security Hub and CloudWatch alerts on tenant-tagged security events), the on-call tool and its rotations, and the test alert that reaches on-call. `TODO(M1-48)` marks each place to fill.
