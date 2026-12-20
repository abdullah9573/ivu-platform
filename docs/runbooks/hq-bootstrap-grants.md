# Runbook: first holders of HQ privileged roles

**Status:** Required before the Milestone 1 staging environment (decision log 2026-12-19, task 12 open question Q1).
**Who:** two people together (four-eyes), both named in the decision log for each run. The owner names the first holders; this runbook only carries out that decision.

## Why this exists

Every role grant needs an approver who may grant that role (`core.role_grantability`, data model 4.4). In the starter catalog no role may grant the HQ privileged roles (`registrar`, `hq_staff_admin`, `hq_network_admin`, `franchise_director`, `academic_board`, `privacy_officer`, `security_auditor`, `platform_admin`), so their first holders cannot come from the application. A cell starts with nobody who could approve them. This runbook creates those first grants once, through the same database guards the application uses, and leaves evidence.

Afterwards every further grant goes through `core.request_role_grant()` and `core.approve_role_grant()`.

## Rules

- Never for break-glass access: break-glass grants are always requested and approved in the application (two approvers, at most 24 hours, never on an inheriting HQ role).
- Never more holders than the owner named. Never two conflicting roles for one person (for example `platform_admin` and `security_auditor`, or `hq_staff_admin` and `registrar` or `security_auditor`, or `hq_network_admin` and `hq_staff_admin`, `registrar`, `security_auditor`, `franchise_admin` or `finance_approver`, or `franchise_director` and `franchise_admin`, `finance_approver`, `due_diligence_reviewer`, `security_auditor` or `hq_network_admin`); the guard refuses it anyway.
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

Roll back the transaction; nothing is written. A wrong grant that was committed cannot be revoked in the application (no role may remove an HQ privileged holder yet): revoke it with the next section, never by deleting or editing the row.

## Remove or emergency-lock an HQ privileged holder

No role may remove the holder of an HQ privileged role in the application yet (target protection, `core.role_removability`). Until the in-app two-person removal exists (a Milestone 1 requirement, decision log 2026-12-19), use these steps, for example when a holder leaves or an account is suspected to be taken over. Two operators, as above, with one more rule (owner decision 2026-12-19): the second operator (operator 2) must hold `privacy_officer` or `security_auditor`, and is never the person who asked for the removal. Neither operator is the person being removed. The decision-log row names both operators and operator 2's role. The in-app two-person removal of Milestone 1 follows the same rule.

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
