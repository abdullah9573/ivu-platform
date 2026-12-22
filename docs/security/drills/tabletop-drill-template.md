# Tabletop drill record: template

Copy this file to `docs/security/drills/<YYYY-MM-DD>-tabletop-<short-scenario>.md` and fill every section. A drill uses **synthetic data only**: fake tenant, person and event IDs, `example.com` addresses, no real names. Roles only, never personal contacts, internal hostnames or account IDs (runbook `docs/runbooks/incident-response.md`). Milestone 1 task 48; SEC-12 ("run incident tabletop"), TEN-07 ("incident drill identifies affected tenants and produces notification evidence").

## 1. Drill facts

| Field | Value |
|---|---|
| Drill reference | `inc-YYYY-9NN` (the 900 range marks drills) |
| Date and duration | |
| Facilitator (role) | |
| Participants (roles) | Incident commander, security lead, privacy lead, engineering lead, communications lead, franchise contact |
| Environment | Local stack or test database; never production |
| Runbook version | Commit of `docs/runbooks/incident-response.md` used |

## 2. Scenario

What happens, written as the injects the facilitator reads out, each with the drill clock time:

| Time | Inject | Expected response (runbook section) |
|---|---|---|
| T+0 | | |

## 3. Timeline as played

| Time | Who (role) | Action or decision | Runbook section |
|---|---|---|---|
| | | | |

## 4. Severity and escalation

Severity chosen, why, and whether each role was reached within the response time.

## 5. Affected tenants (TEN-07)

The affected-tenant query as run: the exact query (incident reference, window, selectors), the answer (tenant IDs, event and person counts, first and last times), and the ID of the `security.incident.affected_tenants_queried` audit event it wrote. Also the refusal check: a caller without the `security_auditor` role was refused.

| Tenant id | Events | People | First | Last |
|---|---|---|---|---|
| | | | | |

## 6. Notification evidence (TEN-07)

One row per notice that the drill produced (sent to a test inbox only):

| Notice | Recipient (tenant id or count of people) | Channel | Sent at | Approved by (role) | Delivery or acknowledgement |
|---|---|---|---|---|---|
| | | | | | |

## 7. Containment, evidence and recovery steps

What was done (or would be done) at each step, and whether the runbook told the team how.

## 8. Findings

| # | Finding | Severity (high, medium, low) | Fix | Owner (role) | Status |
|---|---|---|---|---|---|
| 1 | | | | | |

## 9. Sign-off

| Role | Decision | Date |
|---|---|---|
| Security lead | | |
| Privacy lead | | |
