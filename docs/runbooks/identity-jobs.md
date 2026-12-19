# Runbook: identity jobs that used up their retries

The worker runs three identity jobs from outbox events (Milestone 0 task 14; decision log 2026-12-19): MFA enrolment after a grant approval, the login-policy sync after a revocation, and offboarding from a request row. Each job has 10 attempts: the first run and 9 retries with exponential backoff from 1 second (1, 2, 4, ... 256 s), about 8.5 minutes of waiting in all. When the last attempt fails, the worker raises one alert with the job name and its source id only. Jobs of one person never overlap (a per-person lock, advisory key 7).

| Alert | What it means | What to do |
|---|---|---|
| `jobs.identity-offboarding-pending` | The offboarding failed before its database step (for example the database was down): the request is still pending and nothing changed for the person. | First check the state with `SELECT * FROM core.offboarding_request('<request id>')` as `app_worker`: if it says `consumed`, treat it as `identity-offboarding-incomplete` (below). If `pending`: fix the cause, then the same administrator asks for the offboarding again. After 10 minutes (the retry window plus a margin) `core.request_offboarding()` publishes the pending request again, with the reason stored in the request, and the worker runs a new job for it; earlier it only returns the pending request. Should an old job still run, the double run is harmless: the request is consumed once and the Keycloak step is idempotent. |
| `jobs.identity-offboarding-incomplete` | The database step of the offboarding ran (memberships ended, accounts locked, tokens refused by the API), but disabling the Keycloak user or ending its sessions failed. The person cannot use the API, but may still sign in to Keycloak or use a refresh token there. | Owner only, steps below. |
| `jobs.identity-mfa-enrolment-failed` | A grant raised the person's needed sign-in level, but the login-policy role, the factor clean-up or the enrolment email did not finish. The API refuses the person's weaker sign-ins (fail closed); they cannot work until enrolled. | Fix the cause (Keycloak reachable, SMTP configured). Then a new approval event must start a new job. Milestone 0 has no grant routes, so the owner revokes the grant and grants the role again with the two-person steps of `docs/runbooks/hq-bootstrap-grants.md` (owner roles, audit events, decision-log line); from Milestone 1 an administrator does it through the grant routes. |
| `jobs.identity-login-policy-sync-failed` | A revocation lowered the person's level, but Keycloak still asks for the stronger factor. Stricter, not weaker: no access is gained. | Fix the cause; the next grant change of the person syncs again. |
| `identity.identity-offboarding-rehired` | The person was rehired (a live membership that started after the offboarding) before the Keycloak step could be repeated. Expected; nothing to do: the person works again and is never disabled again. The job is not retried. | None. If the rehire itself was wrong, offboard the person again with a new request. |
| `identity.identity-offboarding-refused` | The database refused the offboarding when the job ran (the asking administrator lost the permission, or the person is a learner or works for another tenant). Nothing changed; it is not retried. | Ask an administrator who holds `core.person.offboard` for every tenant of the person to request it again. |

## Finish an incomplete offboarding (owner only)

1. Read the request id from the alert subject (`identity-jobs/identity.offboarding/<request id>`).
2. Find and fix why Keycloak failed (reachable from the worker, the `ivu-api-identity-admin` client secret current).
3. On a machine with the worker's settings and `/.env.identity-jobs`, run:

   ```sh
   pnpm --filter @ivu/api build
   pnpm --filter @ivu/api identity:finish-offboarding <request id>
   ```

   The command takes the person's identity-job lock (it waits for no running job: if one holds the lock it stops, and you run it again later), then repeats only the Keycloak step (disable the user, end every session) for the person's accounts that are still locked. It refuses a request whose database step has not run (that step belongs to the worker job, as the administrator who asked) and a person who was rehired after the offboarding (a live membership that started since). It prints IDs and counts only.
4. Check in the Keycloak admin console that the user is disabled and has no sessions.
5. Check the evidence: one `audit.events` row with action `core.offboarding.finished`, the request id as `target_id`, actor `system`, reason `owner_command` and outcome `success` (or `failure`, then repeat from step 2). Add a dated line to `docs/00-decision-log.md` (request id, date, who ran it).
