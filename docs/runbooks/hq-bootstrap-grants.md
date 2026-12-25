# Runbook: first holders of HQ privileged roles

**Status:** Required before the Milestone 1 staging environment (decision log 2026-12-19, task 12 open question Q1).
**Who:** two people together (four-eyes), both named in the decision log for each run. The owner names the first holders; this runbook only carries out that decision.

## Why this exists

Every role grant needs an approver who may grant that role (`core.role_grantability`, data model 4.4). In the starter catalog no role may grant the HQ privileged roles (`registrar`, `hq_staff_admin`, `hq_network_admin`, `franchise_director`, `academic_board`, `privacy_officer`, `security_auditor`, `platform_admin`, from Milestone 1 task 65 `hq_finance_approver`, `safeguarding_officer`, `safeguarding_lead` and `support_specialist`, and from Milestone 2 task 12 `ai_governance_lead` and `settlement_approver`), so their first holders cannot come from the application. A cell starts with nobody who could approve them. This runbook creates those first grants once, through the same database guards the application uses, and leaves evidence.

Afterwards every further grant goes through `core.request_role_grant()` and `core.approve_role_grant()`.

## Rules

- Never for break-glass access: break-glass grants are always requested and approved in the application (two approvers, at most 24 hours, never on an inheriting HQ role).
- Never more holders than the owner named. Never two conflicting roles for one person (for example `platform_admin` and `security_auditor`, or `hq_staff_admin` and `registrar` or `security_auditor`, or `hq_network_admin` and `hq_staff_admin`, `registrar`, `security_auditor`, `franchise_admin` or `finance_approver`, or `franchise_director` and `franchise_admin`, `finance_approver`, `due_diligence_reviewer`, `security_auditor`, `hq_network_admin` or `hq_finance_approver`, or `hq_finance_approver` and `hq_finance_officer`, `finance_officer`, `hq_staff_admin` or `hq_network_admin`, or `safeguarding_officer` and `safeguarding_lead`, or `safeguarding_officer`, `safeguarding_lead` or `support_specialist` and any franchise or centre role, or `privacy_officer` and `hq_network_admin` or `hq_finance_officer`); the guard refuses it anyway. Every HQ privileged role counts as authority for a second approver of `franchise_director` (`core.role_grants_catalog_guard()`), so from task 65 a safeguarding or support-specialist holder qualifies too; pick the second approver from the roles the owner names for the run. Milestone 2 task 12 adds `settlement_approver` with `settlement_preparer`, `hq_finance_officer`, `hq_staff_admin`, `hq_network_admin`, `franchise_director` and the franchise money roles, and `ai_governance_lead` with `ai_agent_author`; task 46 needs at least two `settlement_approver` holders (two different approvers per settlement).
- The two people running it may not be among the new holders, and the requester and approver recorded in each grant must be two different people from the grantee.
- Only `app_migrator` can act as the owner roles (`SET ROLE`), and its credentials live in the approval-gated migration environment. Use it only for this runbook.

## Steps

1. **Record the decision first.** Add a decision-log row naming the owner's decision (which person gets which role) and the two operators. Personal names go only where the decision log already allows them; the database gets person ids only.
2. **Make sure every person exists** with a verified account (self-registration with a verified email, or staff provisioning). Note their person ids. Note the person ids of the two operators (requester and approver).
3. **Open one transaction** as `app_migrator`, in READ COMMITTED (the role-grant guard refuses other levels). Set the acting person for the audit events with the transaction-local setting `app.person_id` (`set_config('app.person_id', '<person id>', true)`), as the API's context helper does; set it again before each step below so every event names the right operator.
4. **Seed membership on the HQ tenant**, as the memberships owner, with `app.person_id` = operator 1:
   - `SET ROLE fn_core_memberships;`
   - insert one `core.memberships` row per person: tenant `app.hq_tenant_id()`, `kind = 'staff'`, `origin = 'seed'`, `valid_from = now()`;
   - write one `audit.events` row per membership through `core.write_identity_audit()` (HQ stream, category `admin`, action `core.membership.created`, target the membership, subject the person, reason code `seed`).
   No person link is opened: `core.apply_person_link()` accepts only memberships from an invitation or a new staff person. Only holders of a role with `allows_global_scope` (today only `registrar`) read personal data through the HQ pool's all-tenant scope; every other holder sees only what their links allow, and joins a franchise by invitation if they need its personal-data view. A holder without a staff link cannot be signed out by an administrator in the application (sign-out needs a staff link in a permitted tenant): end their access with the section "Remove or emergency-lock an HQ privileged holder" below.
5. **Request the grant**, as the grants owner, with `app.person_id` = operator 1:
   - `SET ROLE fn_core_grants;`
   - insert the `core.role_grants` row with `status = 'requested'`, `requested_by` = operator 1, `valid_from = now()`;
   - write the `core.role_grant.requested` audit event (category `authorization`, target the grant, subject the person, reason code `bootstrap_runbook`).
6. **Approve the grant**, still as `fn_core_grants`, with `app.person_id` = operator 2:
   - update it to `status = 'approved'`, `approved_by` = operator 2, `approved_at = now()`;
   - write the `core.role_grant.approved` audit event the same way. The actor is a person (operator 2), never `system`.
   The guard trigger still checks the approver, the role and separation of duties; if it refuses, stop and roll back. Codes and ids only in every event.
   - **Roles that need a second approver** (`grant_needs_second_approver` in the role catalog; today `franchise_director`, owner decision 2026-12-19): the same update also sets `second_approver_id` to a third person who is neither operator 1 nor operator 2 and not the grantee, who is present for the run, and who **already holds a bootstrapped HQ privileged grant**: an active HQ membership with a current, approved, unrevoked grant of an active HQ privileged role, and no role in conflict with the role being granted (for `franchise_director`: not `franchise_admin`, `finance_approver`, `due_diligence_reviewer`, `security_auditor` or `hq_network_admin`). Without it the guard `core.role_grants_catalog_guard()` refuses the approval (Milestone 1 task 1).
7. **Commit**, then `RESET ROLE` and close the connection.
8. **Queue the MFA enrolment job** for each grant with the HQ tenant id and the grant id, exactly as an approval in the application does. When it has run, check in the Keycloak admin console (read only) that the person has the login-policy roles `ivu-mfa-required` and `ivu-mfa-phishing-resistant` and no second factor yet.
9. **Check:** each new holder enrols a security key through the emailed link and signs in, and the audit verifier reports the events as sealed.
10. **Complete the decision-log row** with the grant ids and the time of the commit.

## Object-scoped roles: not before task 22

`examiner` (granted on a course offering) and `marker` (granted on a section) are object-scoped roles. They cannot be granted until Milestone 1 task 22 lets the API grant object-scoped roles with every check (step-up, OpenFGA, account status, token revocation and the database guards). Until then there is **no manual or database path** for them: this runbook does not cover them, and no appointment of an examiner or a marker happens before task 22 (decision log 2026-12-20).

Never use the `app_api` or `app_api_hq` credentials by hand, for this or anything else: they act as any person in any tenant, and the audit log could not tell such a write from an API request.

## If something goes wrong

Roll back the transaction; nothing is written. A wrong grant that was committed is removed with the in-app two-person removal (next section), or, when the application cannot be used, with the written fallback there; never by deleting or editing the row.

## Remove or emergency-lock an HQ privileged holder

**Use the application first** (Milestone 1 task 4). The normal staff routes cannot remove the holder of an HQ privileged role (target protection, `core.role_removability`); the two-person removal can:

1. A holder of `core.person.offboard` on HQ (today `hq_staff_admin`) asks, right after signing in again with a second factor: `POST /v1/privileged-removals` with `{ "personId": "<person id>", "reasonCode": "<code>" }` and an `Idempotency-Key`. The person is signed out at once (token cut-off; the worker's sign-out job ends their Keycloak sessions) and every `security_auditor` holder gets one email, which also counts the requests naming this person in the last 7 days. The request expires after 24 hours. A requester has one open request at a time, waits 24 hours after a refusal or expiry before asking again about the same person, and cannot ask while their own removal is open.
2. A second person who holds `privacy_officer` or `security_auditor` on HQ (not through break-glass) approves within 24 hours, right after signing in again with a security key or passkey: `POST /v1/privileged-removals/{requestId}/approve`. Never the requester or the target; never someone who also holds `core.person.offboard` on HQ or a role the catalog pairs with their approving role (the database refuses with `identity.removal_approver_*`); and only while the requester still holds `core.person.offboard`. Approval does steps 3 to 6 below in one transaction, each with its audit event: memberships locked, every current grant revoked and the grants the person started rejected, accounts locked (a person with a student, applicant or guardian link keeps an active account, FMS-08) and the token cut-off moved, every membership ended with staff links closed and pending invitations revoked, and every open removal request the person filed closed (`requester_removed`).
3. Or the same people refuse it, with the same step-up: `POST /v1/privileged-removals/{requestId}/reject`. The person signs in again.
4. Record the request id in the decision log, as in step 1 below.

The application leaves the Keycloak user enabled: the API refuses a locked account on every request.

**For a suspected takeover** (`reasonCode` `suspected_takeover`):

- While the request is pending, every grant of the person except learner grants (student, applicant: role scope `self`) gives no authority, HQ and franchise, privileged or not. When the person is themselves a privacy officer or security auditor, that suspension starts only once a second approver (not the requester, not the target) confirms it with the same security-key step-up: `POST /v1/privileged-removals/{requestId}/confirm-suspension`, which also signs the person out again; until then only the sign-out applies, and the email to the auditors says an approver was named.
- A requester files at most one suspected-takeover request per 24 hours. A request nobody decides expires after 24 hours; the worker raises `identity-privileged-removal-unanswered` for an unanswered suspected takeover (also when a new request expires it first): find out why nobody decided.
- Disable the user in Keycloak (step 2 below), for an approver target (privacy officer or security auditor) only after `confirm-suspension` or the approval, so one requester alone never locks an approver out. If the person is also a student, applicant or guardian, this is temporary while the account is secured: enable the user again and restore their learning access once it is (FMS-08, REG-06).
- after the approval, list what the person did since the suspected start and have both people review each item: the grants they approved (`approved_by` or `second_approver_id`), the invitations they sent (`core.invitations.invited_by`), the staff persons they created (`core.membership.created` audit events with them as actor, origin `new_person`), and the offboardings and sign-outs they ran (`core.offboarding.requested` and `core.account.tokens_revoked` audit events with them as actor). Revoke the suspicious grants and invitations through the routes, or with step 4 below where no route can, end the memberships created without cause, and restore people who were offboarded or signed out without cause; record each in the decision-log row.

**Written fallback**, only when the application path cannot be used (the API or the database functions are down, or no eligible approver can sign in): use these steps, for example when a holder leaves or an account is suspected to be taken over. Two operators, as above, with one more rule (owner decision 2026-12-19): the second operator (operator 2) must hold `privacy_officer` or `security_auditor`, and is never the person who asked for the removal. Neither operator is the person being removed. The decision-log row names both operators and operator 2's role, and why the application path was not used.

1. **Record the decision first** in the decision log: who is removed, why (a reason code such as `left_hq` or `suspected_takeover`), who asked, and the two operators, with operator 2's role (`privacy_officer` or `security_auditor`, owner decision 2026-12-19); the row shows that neither operator is the person removed and operator 2 is not the person who asked. In an emergency (suspected takeover), do step 2 at once and write the row right after.
2. **Stop the person at Keycloak** (operator 1, admin console or the identity admin client): disable the user and end all their sessions. New sign-ins and refresh tokens stop at once. Steps 3 to 7 follow at once, without a pause.
3. **Open one transaction** as `app_migrator`, READ COMMITTED, and set `app.person_id` to the acting operator before each step, as in the bootstrap steps. As `fn_core_memberships`, first lock every live membership of the person with `SELECT ... FROM core.memberships WHERE person_id = <person> AND status <> 'ended' FOR UPDATE`, so no grant can be approved on them while the removal runs (the role-grant guard waits on this lock).
4. **Revoke and reject grants**, as `fn_core_grants`, with `app.person_id` = operator 2:
   - update each current grant of the person to `status = 'revoked'`, `revoked_at = now()`, `revoked_by` = operator 2, `revoke_reason` = the reason code, and write one `core.role_grant.revoked` audit event per grant through `core.write_identity_audit()` (category `authorization`, target the grant, subject the person, the reason code);
   - set every grant still `requested` that the person requested or first-approved (break-glass `approved_by`), and every grant still `requested` for the person (on their memberships), to `status = 'rejected'`, with one `core.role_grant.rejected` audit event each (reason code `approver_removed`), so nothing they started can be finished later;
   - for `suspected_takeover`: list the grants the person approved (`approved_by` or `second_approver_id`) since the suspected start, and hand the list to both operators, who review each one and revoke the suspicious ones in this transaction the same way.
5. **Lock the account and refuse its tokens**, as `fn_core_identity`, with `app.person_id` = operator 1: set the person's accounts to `status = 'locked'` and `tokens_revoked_before = now()`; write the `core.account.locked` audit event (HQ stream, category `account_change`, target and subject the person, the reason code). For a holder who stays at HQ in another role, skip the lock and only move `tokens_revoked_before`.
6. **End every live membership** if the person leaves, the way `core.end_membership()` does, as `fn_core_memberships`, with `app.person_id` = operator 2, for each membership locked in step 3:
   - set `status = 'ended'`, `valid_to = now()` (or keep an earlier end) and `ended_reason`;
   - only for a membership with `origin` `invitation` or `new_person`: call `core.apply_person_link(<tenant>, <person>, 'staff', <membership>, NULL, NULL, NULL)` to close the staff person link (it writes `core.person_link.closed`). A `seed` membership has no person link and gets only the status update and the audit event; calling the function for it would fail with `core.link_source_invalid` and abort the whole removal;
   - set the pending invitations the person sent in that tenant (`invited_by = <person>`) to `status = 'revoked'`, with one `core.invitation.revoked` audit event each (reason code `inviter_left`);
   - write the `core.membership.ended` audit event (category `admin`, target the membership, subject the person, the reason code).
7. **Commit**, `RESET ROLE`, close the connection.
8. **Check:** the person's tokens are refused by the API (`account_not_active` or `session_revoked` in the sign-in guard logs); no open staff link remains (`SELECT ... FROM core.person_tenant_links WHERE person_id = <person> AND reason = 'staff' AND (valid_to IS NULL OR valid_to > now())` returns nothing); and the audit verifier reports the events as sealed. The revocations write `core.role_grant.revoked` outbox events, so the worker's login-policy sync jobs follow by themselves (task 14); check the worker log for them.
9. **Complete the decision-log row** with the grant ids and the commit time.
