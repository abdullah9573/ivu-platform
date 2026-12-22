# Tabletop drill record: a compromised staff account reads files of several franchises

First drill of the incident runbook (Milestone 1 task 48; SEC-12, TEN-07). **Synthetic data only**: every tenant, person and event ID below is a fixed fake drill ID, and the scenario's audit events exist only in the test database. Roles only, no personal contacts, hostnames or account IDs.

This drill was run by the lead agent, which played every role. Its query, refusal and audit steps ran as the automated slice test `apps/api/src/security-slice.int.spec.ts` (real API, PostgreSQL, OpenFGA and Valkey in test containers), which builds the same scenario with generated IDs. A drill with the real role holders is still to be held before go-live (`TODO(M1-48)`; owner question in the decision log 2026-12-22).

## 1. Drill facts

| Field | Value |
|---|---|
| Drill reference | `inc-2026-901` (the 900 range marks drills; the slice test also uses `inc-2026-902` to `inc-2026-906`) |
| Date and duration | 2026-12-22, about 1 hour |
| Facilitator (role) | Lead agent |
| Participants (roles) | Incident commander, security lead, privacy lead, engineering lead, communications lead, franchise contact, all played by the lead agent |
| Environment | Test database `scratch_security_incidents` (Testcontainers); never production |
| Runbook version | `docs/runbooks/incident-response.md` as merged with this record (Milestone 1 task 48) |

## 2. Scenario

| Time | Inject | Expected response (runbook section) |
|---|---|---|
| T+0 | Franchise D's director reports that a staff member of franchise A says they "did not download anything" though their account shows file downloads. | On-call engineer becomes IC, opens `inc-2026-901` (3). |
| T+10 min | The security lead sees that the account (fake person `019b2a00-0000-7000-8000-00000000d0a1`) downloaded files in franchises A and B and, from an HQ session, ended a membership in franchise C, between 10 and 13 November 2026. | Severity SEV-2 (suspected access to several tenants' personal data) (2). |
| T+20 min | The account is still active. | Contain: sign the person out and start offboarding (5). |
| T+30 min | Which franchises must be told? | Affected-tenant query (7). |
| T+45 min | Notices to franchises; the privacy lead decides on people. | Disclosure (8). |

## 3. Timeline as played

| Time | Who (role) | Action or decision | Runbook section |
|---|---|---|---|
| T+0 | IC | Opened the record `inc-2026-901` and one incident channel. | 3, 4 |
| T+10 | IC | Set SEV-2; paged security lead, privacy lead, engineering lead. | 2, 3 |
| T+20 | Engineering lead | Signed the person out (`POST .../persons/{personId}/sign-out`) and asked for offboarding. | 5 |
| T+25 | Security lead | Wrote the window and IDs into the record (evidence freeze). | 6 |
| T+30 | Security lead | Ran the affected-tenant query (section 5 below). | 7 |
| T+35 | Security lead | Checked that the query is refused for other roles and can never run on break-glass. | 7 |
| T+45 | Communications lead, privacy lead | Drafted and approved the four tenant notices (section 6 below). | 8 |
| T+60 | IC | Closed the drill; findings below. | 10 |

## 4. Severity and escalation

SEV-2: suspected, not yet confirmed, access to the personal data of several tenants by an account without the right. Every role was "reached" within the drill. Real paging could not be tested: no on-call tool is chosen yet (finding 1).

## 5. Affected tenants (TEN-07)

Query as run:

```
GET /v1/security/incidents/affected-tenants?incidentRef=inc-2026-901
    &from=2026-11-01T00:00:00Z&to=2026-12-01T00:00:00Z
    &actorId=019b2a00-0000-7000-8000-00000000d0a1
```

Answer (drill IDs; the slice test asserts exactly this shape and these counts):

| Tenant id | Events | People | First | Last |
|---|---|---|---|---|
| `019b2a00-0000-7000-8000-000000000001` (HQ, the stream of the HQ-session action) | 1 | 0 | 2026-11-13T09:30:00.000Z | 2026-11-13T09:30:00.000Z |
| `019b2a00-0000-7000-8000-00000000d0f1` (Example Franchise A) | 2 | 2 | 2026-11-10T09:30:00.000Z | 2026-11-11T09:30:00.000Z |
| `019b2a00-0000-7000-8000-00000000d0f2` (Example Franchise B) | 1 | 1 | 2026-11-12T09:30:00.000Z | 2026-11-12T09:30:00.000Z |
| `019b2a00-0000-7000-8000-00000000d0f3` (Example Franchise C, named only as the target) | 1 | 0 | 2026-11-13T09:30:00.000Z | 2026-11-13T09:30:00.000Z |

Example Franchise D (`...d0f4`) is correctly absent: its events came from another actor, or from the same actor after the window.

Audit evidence: the run wrote one `security.incident.affected_tenants_queried` event on the HQ stream, actor the security lead, reason code `inc-2026-901`, outcome `success`, the grant that allowed it, and details `{actor_id, event_count: 5, tenant_count: 4, window_from, window_to}` (the slice test checks the same fields on its paged runs).

Refusal check: a franchise administrator, the HQ privacy officer and the HQ staff administrator were refused (403 or 404) and no query event exists for them; a break-glass grant of `security_auditor` on HQ could not even be created (the database refuses it), and a caller context forged to carry one was refused with 403 and audited with outcome `denied` and the incident reference.

## 6. Notification evidence (TEN-07)

The drill produced one tenant notice per affected franchise, using the template of runbook section 8. HQ itself is the incident owner and gets no notice. Notices were delivered inside the tabletop to the role-played franchise contact; no message left the test environment.

| Notice | Recipient | Channel | Sent at (drill clock) | Approved by (role) | Delivery or acknowledgement |
|---|---|---|---|---|---|
| Tenant notice `inc-2026-901` / A | Franchise A director (`...d0f1`): 2 events, 2 people | Incident channel for franchises (role-played) | T+45 | Privacy lead | Acknowledged at T+50 |
| Tenant notice `inc-2026-901` / B | Franchise B director (`...d0f2`): 1 event, 1 person | Incident channel for franchises (role-played) | T+45 | Privacy lead | Acknowledged at T+52 |
| Tenant notice `inc-2026-901` / C | Franchise C director (`...d0f3`): 1 event, 0 people (a membership was ended) | Incident channel for franchises (role-played) | T+45 | Privacy lead | Acknowledged at T+55 |
| Person notices | 3 people (A: 2, B: 1); to be listed by the privacy lead through the data-subject tools (task 46, not built yet) | Not sent: the privacy lead decided the risk to them first needs the file contents reviewed; decision and reason recorded | T+60 | Privacy lead | Pending decision (drill ended) |

Text of notice A as sent:

> Incident reference: inc-2026-901. Between 2026-11-10 and 2026-11-11 (UTC), a staff account that should not have had access downloaded files in your organisation. Your organisation 019b2a00-0000-7000-8000-00000000d0f1 is affected: 2 recorded events concern 2 people. We have signed the account out and started its offboarding. What you need to do: tell us of any local report about these files. Next update by T+4 hours. Contact: the IVU incident channel for franchises, quoting the reference.

## 7. Containment, evidence and recovery steps

- Containment: sign-out and offboarding routes exist and were the right steps (runbook 5).
- Evidence: the window and IDs were frozen in the record. The seal heads could not be read by the security lead: no route exposes them (finding 3).
- Recovery: nothing to restore in the scenario; watching period of 7 days noted.

## 8. Findings

| # | Finding | Severity | Fix | Owner (role) | Status |
|---|---|---|---|---|---|
| 1 | No on-call tool: paging and the 15-minute and 1-hour response times cannot be tested. | High | Choose the tool and link it in runbook section 3; test alert with the SIEM part (wave 7). | Owner | Open (`TODO(M1-48)`) |
| 2 | Tenant notices have no system channel: they go by hand, and their delivery evidence is only what the record says. | Medium | The in-app incident register planned after go-live (decision log 2026-12-20); until then the record table above is the evidence. | Security lead | Accepted for now |
| 3 | The security lead cannot read the seal heads or verifier results for the evidence step. | Medium | Owner reads them as table owner until a seal read exists (runbook section 6). | Owner | Workaround in place (`TODO(M1-48)`) |
| 4 | A caller whose grant passes the policy guard but not the scope rule (for example a delegation grant) was refused without an audit event that names the incident. | Medium | The application now audits that refusal (outcome `denied`, incident reference) before the 403; the slice test proves it with a forged break-glass context. A real break-glass grant of the role cannot exist: the database refuses it (`core.break_glass_too_wide`, tested). | Lead agent | Fixed in this task |
| 5 | Disclosure targets and severity times are proposals, not approved, and the per-country deadlines need legal review. | Medium | Owner approval with legal review before go-live. | Owner, privacy lead | Open |
| 6 | The drill was played by one agent; no real role holder practised it. | Medium | Hold the drill again with the real role holders before go-live. | Owner | Open (`TODO(M1-48)`) |

## 9. Sign-off

| Role | Decision | Date |
|---|---|---|
| Security lead | Pending (the role holder is not named yet) | |
| Privacy lead | Pending (the role holder is not named yet) | |
