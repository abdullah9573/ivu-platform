-- Two-person removal of HQ privileged holders (Milestone 1 task 4; decision
-- log 2026-12-19, task 12 review R3-4 and the owner decision "removing HQ
-- privileged holders"; OPS-05, SEC-02; threat model IDN-4, IDN-10, TOP-4,
-- TOP-5, TOP-6; data model 4.2, 4.4).
--
-- Nobody may remove the holder of an HQ privileged role through the normal
-- staff routes (target protection, core.role_removability). This is the
-- in-app path; the written runbook stays as fallback:
--
-- 1. core.request_privileged_removal(): a holder of `core.person.offboard`
--    on the HQ tenant asks for the removal of a person who holds a current
--    grant on an HQ privileged role (scope_level 'hq' and is_privileged in
--    the catalog). The target's token cut-off moves to now (the API refuses
--    their tokens at once and the sign-out job ends their Keycloak sessions
--    from `core.account.tokens_revoked`), and one alert row and outbox event
--    is written per current `security_auditor` holder, so each gets one
--    email per request. A request expires after 24 hours. Against one
--    person locking out every approver (PR #41 review S1): a requester has
--    at most one open request, waits 24 hours after a refusal or expiry
--    before asking again for the same person, and cannot ask while their
--    own removal is open; a person asked about again within 7 days is
--    flagged in the audit trail and the email, and a requester files at
--    most one `suspected_takeover` request per 24 hours. For
--    `suspected_takeover`, every grant of the target except learner grants
--    (role scope `self`: student, applicant; FMS-08, REG-06) gives no
--    authority while the request is pending (core.privileged_grants_suspended(),
--    review rounds 1 and 2, S4). When the target holds privacy_officer or
--    security_auditor on HQ (an approver), the suspension starts only when a
--    second eligible approver confirms it
--    (core.confirm_privileged_removal_suspension()); until then only the
--    cut-off applies, and the request is flagged in the audit trail and the
--    email, so one requester cannot freeze an approver alone.
-- 2. core.approve_privileged_removal(): a second person approves, never
--    the requester or the target, who holds `privacy_officer` or
--    `security_auditor` on the HQ tenant through a grant that is not
--    break-glass (owner decision 2026-12-19), with no role conflict: not a
--    holder of `core.person.offboard` on HQ (the requester's duty) and no
--    current grant that core.role_conflicts pairs with their approving
--    role. The route needs a fresh phishing-resistant step-up, and the
--    requester must still hold `core.person.offboard` on HQ (S3). Approval
--    locks the target's memberships, revokes every current grant and
--    rejects the grants the target started or would receive, locks the
--    accounts (a person with a student, applicant or guardian link keeps an
--    active account: FMS-08, REG-06) and moves the cut-off again, ends every
--    live membership, closing staff links and revoking the target's pending
--    invitations (the runbook steps 3 to 6), and closes every removal
--    request the target filed (S3), each with its audit event.
-- 3. core.reject_privileged_removal(): an eligible approver refuses, with
--    the same step-up. The cut-off is not moved back (it never moves
--    backwards); the target signs in again and a suspended grant counts
--    again.
--
-- The worker's expiry sweep (core.expire_privileged_removals()) marks
-- requests past their end expired and alerts on an unanswered suspected
-- takeover.
--
-- Requests and decisions take the advisory lock (738685, 12), so crossed
-- requests (A asks about B while B asks about A) and the per-requester
-- limits cannot race (review N1, N2).
--
-- The grant and membership writes run in two helper functions owned by
-- fn_core_grants and fn_core_memberships (the outbox triggers accept only
-- the owner of each table as writer), executable only by fn_core_identity
-- and only for a request this transaction approved (decided_xid).
--
-- The permissions `core.privileged_removal.approve` and
-- `core.privileged_removal.read` are role-catalog data in
-- apps/api/refdata/role-catalog.json (Milestone 1 task 1), applied by
-- app_refdata_sync after the owner's approval (Decision 12,
-- docs/milestones/m1-pilot.md); this migration only names them.
--
-- The request, decision, read and worker functions are SECURITY DEFINER,
-- owned by a NOLOGIN fn_core_* role (D3), with SET search_path and
-- schema-qualified names. The shared checks keep invoker rights and run as
-- the calling fn_core_* owner: the three replaced permission checks
-- (core.has_permission(), core.can_grant_role(), core.can_remove_role(),
-- owner unchanged), core.holds_hq_privileged_role(),
-- core.is_eligible_removal_approver(), core.removal_approver_conflicted()
-- and core.privileged_removal_refusal(). Messages start with a fixed code
-- and never echo a value; audit events carry codes and IDs only (AUD-5).
--
-- migration-safety: allow GRANT, SECURITY_DEFINER, OWNER_TO -- reason: definer functions owned by the NOLOGIN fn_core_identity, fn_core_grants and fn_core_memberships (D3), executable only by app_api, app_worker or the fn_core_* owners as FUNCTION_GRANTS lists, and the owners' grants on the two new tables, the request columns the helpers read and the role conflicts
-- migration-safety: allow AUDIT_SCHEMA -- reason: one insert policy on audit.events for fn_core_identity limited to the HQ stream and the removal actions (codes and IDs only, D12); no other statement touches the audit schema

-- ---------------------------------------------------------------------------
-- Requests and alerts (kind G: HQ-operational, IDs and codes only)
-- ---------------------------------------------------------------------------

CREATE TABLE core.privileged_removal_requests (
  id uuid PRIMARY KEY DEFAULT app.uuidv7(),
  -- The HQ privileged holder to remove, and the HQ staff administrator who asked.
  person_id uuid NOT NULL REFERENCES core.persons (id),
  requested_by uuid NOT NULL REFERENCES core.persons (id),
  reason_code text NOT NULL
    CONSTRAINT privileged_removal_requests_reason_format CHECK (reason_code ~ '^[a-z][a-z0-9_]{0,63}$'),
  -- `expired` is written by the worker's expiry sweep, or earlier when a new
  -- request names the same person or comes from the same requester after
  -- the end; until then a pending request past expires_at reads as expired.
  status text NOT NULL DEFAULT 'pending'
    CONSTRAINT privileged_removal_requests_status_known
    CHECK (status IN ('pending', 'approved', 'rejected', 'expired')),
  expires_at timestamptz NOT NULL,
  decided_by uuid REFERENCES core.persons (id),
  decided_at timestamptz,
  -- Why a request was closed without a decider: `requester_removed` when
  -- the approval of the requester's own removal closed it (S3).
  decision_reason text
    CONSTRAINT privileged_removal_requests_decision_reason_known
    CHECK (decision_reason IN ('requester_removed')),
  -- The transaction that approved the request: the helper functions act
  -- only inside it.
  decided_xid xid8,
  -- A suspected takeover of an approver (privacy_officer or
  -- security_auditor on HQ) suspends the target's grants only once a second
  -- eligible approver confirms it (review round 2).
  suspension_needs_confirmation boolean NOT NULL DEFAULT false,
  suspension_confirmed_by uuid REFERENCES core.persons (id),
  suspension_confirmed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  CONSTRAINT privileged_removal_requests_two_people CHECK (requested_by <> person_id),
  CONSTRAINT privileged_removal_requests_decided CHECK (
    (status IN ('approved', 'rejected')) = (decided_at IS NOT NULL)
    AND (status <> 'approved' OR decided_by IS NOT NULL)
    AND (status <> 'rejected' OR decided_by IS NOT NULL OR decision_reason IS NOT NULL)),
  CONSTRAINT privileged_removal_requests_decider CHECK (
    decided_by IS NULL OR (decided_by <> requested_by AND decided_by <> person_id)),
  CONSTRAINT privileged_removal_requests_xid CHECK ((status = 'approved') = (decided_xid IS NOT NULL)),
  CONSTRAINT privileged_removal_requests_confirmation CHECK (
    (NOT suspension_needs_confirmation OR reason_code = 'suspected_takeover')
    AND ((suspension_confirmed_by IS NULL) = (suspension_confirmed_at IS NULL))
    AND (suspension_confirmed_at IS NULL OR suspension_needs_confirmation)
    AND (suspension_confirmed_by IS NULL
         OR (suspension_confirmed_by <> requested_by AND suspension_confirmed_by <> person_id)))
);
COMMENT ON TABLE core.privileged_removal_requests IS
  'Two-person removal of HQ privileged holders (Milestone 1 task 4): written only by fn_core_identity functions.';
COMMENT ON COLUMN core.privileged_removal_requests.id IS 'class=internal';
COMMENT ON COLUMN core.privileged_removal_requests.person_id IS 'class=internal';
COMMENT ON COLUMN core.privileged_removal_requests.requested_by IS 'class=internal';
COMMENT ON COLUMN core.privileged_removal_requests.reason_code IS 'class=internal';
COMMENT ON COLUMN core.privileged_removal_requests.status IS 'class=internal';
COMMENT ON COLUMN core.privileged_removal_requests.expires_at IS 'class=internal';
COMMENT ON COLUMN core.privileged_removal_requests.decided_by IS 'class=internal';
COMMENT ON COLUMN core.privileged_removal_requests.decided_at IS 'class=internal';
COMMENT ON COLUMN core.privileged_removal_requests.decision_reason IS 'class=internal';
COMMENT ON COLUMN core.privileged_removal_requests.decided_xid IS 'class=internal';
COMMENT ON COLUMN core.privileged_removal_requests.created_at IS 'class=internal';
COMMENT ON COLUMN core.privileged_removal_requests.suspension_needs_confirmation IS 'class=internal';
COMMENT ON COLUMN core.privileged_removal_requests.suspension_confirmed_by IS 'class=internal';
COMMENT ON COLUMN core.privileged_removal_requests.suspension_confirmed_at IS 'class=internal';
-- One open request per target: a second one while it runs is refused.
CREATE UNIQUE INDEX privileged_removal_requests_one_pending
  ON core.privileged_removal_requests (person_id) WHERE status = 'pending';
CREATE INDEX privileged_removal_requests_requester_idx
  ON core.privileged_removal_requests (requested_by, status);
CREATE INDEX privileged_removal_requests_person_idx
  ON core.privileged_removal_requests (person_id, created_at);
CREATE INDEX privileged_removal_requests_decider_idx
  ON core.privileged_removal_requests (decided_by);
CREATE INDEX privileged_removal_requests_confirmer_idx
  ON core.privileged_removal_requests (suspension_confirmed_by);
-- The worker's expiry sweep reads pending requests by their end.
CREATE INDEX privileged_removal_requests_pending_end_idx
  ON core.privileged_removal_requests (expires_at) WHERE status = 'pending';

-- One row per security auditor alerted about a request: the source of the
-- email job, so each holder gets exactly one email per request.
CREATE TABLE core.privileged_removal_alerts (
  id uuid PRIMARY KEY DEFAULT app.uuidv7(),
  request_id uuid NOT NULL REFERENCES core.privileged_removal_requests (id),
  recipient_person_id uuid NOT NULL REFERENCES core.persons (id),
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  CONSTRAINT privileged_removal_alerts_once UNIQUE (request_id, recipient_person_id)
);
COMMENT ON TABLE core.privileged_removal_alerts IS
  'One alert per security auditor and removal request (Milestone 1 task 4); written only by fn_core_identity.';
COMMENT ON COLUMN core.privileged_removal_alerts.id IS 'class=internal';
COMMENT ON COLUMN core.privileged_removal_alerts.request_id IS 'class=internal';
COMMENT ON COLUMN core.privileged_removal_alerts.recipient_person_id IS 'class=internal';
COMMENT ON COLUMN core.privileged_removal_alerts.created_at IS 'class=internal';
CREATE INDEX privileged_removal_alerts_recipient_idx
  ON core.privileged_removal_alerts (recipient_person_id);

GRANT SELECT, INSERT ON core.privileged_removal_requests, core.privileged_removal_alerts
  TO fn_core_identity;
GRANT UPDATE (status, decided_by, decided_at, decision_reason, decided_xid,
              suspension_confirmed_by, suspension_confirmed_at)
  ON core.privileged_removal_requests TO fn_core_identity;
-- The helpers check that this transaction approved the request.
GRANT SELECT (id, person_id, reason_code, status, decided_xid) ON core.privileged_removal_requests
  TO fn_core_grants, fn_core_memberships;
-- The approver's conflict check reads the static conflicts (kind R).
GRANT SELECT ON core.role_conflicts TO fn_core_identity;

-- The requests' audit events and the alert events, as the owner, on the
-- HQ tenant (a person's access spans tenants; account events already go
-- there).
CREATE POLICY events_insert_privileged_removal ON audit.events FOR INSERT TO fn_core_identity
  WITH CHECK (tenant_id = app.hq_tenant_id()
              AND category = 'account_change'
              AND action IN ('core.privileged_removal.requested',
                             'core.privileged_removal.repeated',
                             'core.privileged_removal.approver_named',
                             'core.privileged_removal.suspension_confirmed',
                             'core.privileged_removal.approved',
                             'core.privileged_removal.rejected',
                             'core.privileged_removal.expired'));
CREATE POLICY outbox_insert_privileged_removal ON core.outbox FOR INSERT TO fn_core_identity
  WITH CHECK (tenant_id = app.hq_tenant_id()
              AND ((aggregate_type = 'core.privileged_removal_alert'
                    AND event_type = 'core.privileged_removal.alert')
                   OR (aggregate_type = 'core.privileged_removal_request'
                       AND event_type = 'core.privileged_removal.expired_unanswered')));

-- ---------------------------------------------------------------------------
-- Suspended grants under a suspected takeover (S4)
-- ---------------------------------------------------------------------------

-- True while a `suspected_takeover` removal of the person is pending and
-- unexpired, and, for a target who is an approver, confirmed by a second
-- approver: every grant of theirs except learner grants (role scope `self`)
-- then gives no authority (the permission checks below and
-- loadCallerAccess() in platform/authz leave them out; review round 2). A
-- refusal or expiry ends it; an approval revokes the grants. Other reasons
-- only move the cut-off. A definer function, so the checks and the API read
-- the request without a grant on its table.
CREATE FUNCTION core.privileged_grants_suspended(p_person_id uuid) RETURNS boolean
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  RETURN EXISTS (
    SELECT 1 FROM core.privileged_removal_requests r
     WHERE r.person_id = p_person_id
       AND r.status = 'pending'
       AND r.reason_code = 'suspected_takeover'
       AND r.expires_at > pg_catalog.now()
       AND (NOT r.suspension_needs_confirmation OR r.suspension_confirmed_at IS NOT NULL));
COMMENT ON FUNCTION core.privileged_grants_suspended(uuid) IS
  'True while a (confirmed) suspected-takeover removal of the person is pending: their non-learner grants give no authority (Milestone 1 task 4, S4).';

-- The three permission checks of 20261219001400 (owned by the migration
-- role, invoker rights), each now leaving out every non-learner grant of a
-- person under a pending (confirmed) suspected-takeover removal. Otherwise
-- unchanged.
CREATE OR REPLACE FUNCTION core.can_grant_role(p_person_id uuid, p_tenant_id uuid, p_role_id uuid)
  RETURNS boolean
  LANGUAGE sql
  STABLE
  RETURN EXISTS (
    SELECT 1
      FROM core.role_grants g
      JOIN core.memberships m ON m.tenant_id = g.tenant_id AND m.id = g.membership_id
      JOIN core.roles gr ON gr.id = g.role_id
      JOIN core.role_grantability x
        ON x.grantor_role_id = g.role_id AND x.grantable_role_id = p_role_id
     WHERE m.person_id = p_person_id
       AND m.status = 'active'
       AND m.valid_from <= pg_catalog.now()
       AND (m.valid_to IS NULL OR m.valid_to > pg_catalog.now())
       AND g.status = 'approved'
       AND g.revoked_at IS NULL
       AND g.valid_from <= pg_catalog.now()
       AND (g.valid_to IS NULL OR g.valid_to > pg_catalog.now())
       AND g.scope_object_id IS NULL
       AND gr.status = 'active'
       AND NOT (gr.scope_level <> 'self' AND core.privileged_grants_suspended(p_person_id))
       AND (g.tenant_id = p_tenant_id
            OR (gr.inherits_down AND g.kind <> 'break_glass' AND EXISTS (
                  SELECT 1 FROM core.tenant_closure c
                   WHERE c.ancestor_id = g.tenant_id AND c.descendant_id = p_tenant_id))));

CREATE OR REPLACE FUNCTION core.has_permission(p_person_id uuid, p_tenant_id uuid,
                                               p_permission_code text)
  RETURNS boolean
  LANGUAGE sql
  STABLE
  RETURN EXISTS (
    SELECT 1
      FROM core.role_grants g
      JOIN core.memberships m ON m.tenant_id = g.tenant_id AND m.id = g.membership_id
      JOIN core.roles r ON r.id = g.role_id
      JOIN core.role_permissions rp
        ON rp.role_id = g.role_id AND rp.permission_code = p_permission_code
     WHERE m.person_id = p_person_id
       AND m.status = 'active'
       AND m.valid_from <= pg_catalog.now()
       AND (m.valid_to IS NULL OR m.valid_to > pg_catalog.now())
       AND g.status = 'approved'
       AND g.revoked_at IS NULL
       AND g.valid_from <= pg_catalog.now()
       AND (g.valid_to IS NULL OR g.valid_to > pg_catalog.now())
       AND g.scope_object_id IS NULL
       AND r.status = 'active'
       AND NOT (r.scope_level <> 'self' AND core.privileged_grants_suspended(p_person_id))
       AND (g.tenant_id = p_tenant_id
            OR (r.inherits_down AND g.kind <> 'break_glass' AND EXISTS (
                  SELECT 1 FROM core.tenant_closure c
                   WHERE c.ancestor_id = g.tenant_id AND c.descendant_id = p_tenant_id))));

CREATE OR REPLACE FUNCTION core.can_remove_role(p_person_id uuid, p_tenant_id uuid, p_role_id uuid)
  RETURNS boolean
  LANGUAGE sql
  STABLE
  RETURN EXISTS (
    SELECT 1
      FROM core.role_grants g
      JOIN core.memberships m ON m.tenant_id = g.tenant_id AND m.id = g.membership_id
      JOIN core.roles gr ON gr.id = g.role_id
      JOIN core.role_removability x
        ON x.remover_role_id = g.role_id AND x.removable_role_id = p_role_id
     WHERE m.person_id = p_person_id
       AND m.status = 'active'
       AND m.valid_from <= pg_catalog.now()
       AND (m.valid_to IS NULL OR m.valid_to > pg_catalog.now())
       AND g.status = 'approved'
       AND g.revoked_at IS NULL
       AND g.valid_from <= pg_catalog.now()
       AND (g.valid_to IS NULL OR g.valid_to > pg_catalog.now())
       AND g.scope_object_id IS NULL
       AND gr.status = 'active'
       AND NOT (gr.scope_level <> 'self' AND core.privileged_grants_suspended(p_person_id))
       AND (g.tenant_id = p_tenant_id
            OR (gr.inherits_down AND g.kind <> 'break_glass' AND EXISTS (
                  SELECT 1 FROM core.tenant_closure c
                   WHERE c.ancestor_id = g.tenant_id AND c.descendant_id = p_tenant_id))));

-- ---------------------------------------------------------------------------
-- Shared checks (invoker rights: they run as the calling owner role)
-- ---------------------------------------------------------------------------

-- True when the person holds a current, approved grant on an HQ privileged
-- role (the catalog's flags, as core.authentication_level_for() reads them)
-- on a membership that has not ended.
CREATE FUNCTION core.holds_hq_privileged_role(p_person_id uuid) RETURNS boolean
  LANGUAGE sql
  STABLE
  RETURN EXISTS (
    SELECT 1
      FROM core.role_grants g
      JOIN core.memberships m ON m.tenant_id = g.tenant_id AND m.id = g.membership_id
      JOIN core.roles r ON r.id = g.role_id
     WHERE m.person_id = p_person_id
       AND m.status <> 'ended'
       AND g.status = 'approved'
       AND g.revoked_at IS NULL
       AND (g.valid_to IS NULL OR g.valid_to > pg_catalog.now())
       AND r.scope_level = 'hq'
       AND r.is_privileged);
COMMENT ON FUNCTION core.holds_hq_privileged_role(uuid) IS
  'True when the person holds a current grant on an HQ privileged role (Milestone 1 task 4).';

-- The one test of an eligible removal approver (owner decision 2026-12-19;
-- review round 3, P4): a current grant of privacy_officer or
-- security_auditor on the HQ tenant itself, on an active membership, valid
-- now (start and end), not break-glass, without object scope, on an active
-- role, and not suspended by a pending suspected-takeover removal. Used to
-- decide who may decide or confirm, and whether a suspected takeover names
-- an approver.
CREATE FUNCTION core.is_eligible_removal_approver(p_person_id uuid) RETURNS boolean
  LANGUAGE sql
  STABLE
  RETURN NOT core.privileged_grants_suspended(p_person_id) AND EXISTS (
    SELECT 1
      FROM core.role_grants g
      JOIN core.memberships m ON m.tenant_id = g.tenant_id AND m.id = g.membership_id
      JOIN core.roles r ON r.id = g.role_id
     WHERE m.person_id = p_person_id
       AND m.status = 'active'
       AND m.valid_from <= pg_catalog.now()
       AND (m.valid_to IS NULL OR m.valid_to > pg_catalog.now())
       AND g.tenant_id = app.hq_tenant_id()
       AND g.status = 'approved'
       AND g.revoked_at IS NULL
       AND g.kind <> 'break_glass'
       AND g.valid_from <= pg_catalog.now()
       AND (g.valid_to IS NULL OR g.valid_to > pg_catalog.now())
       AND g.scope_object_id IS NULL
       AND r.status = 'active'
       AND r.code IN ('privacy_officer', 'security_auditor'));
COMMENT ON FUNCTION core.is_eligible_removal_approver(uuid) IS
  'The eligible-approver test of the two-person removal of HQ privileged holders (Milestone 1 task 4).';

-- True when the person is in conflict as an approver: they hold
-- `core.person.offboard` on HQ (the requester's duty, never a second staff
-- administrator), or a current grant that core.role_conflicts pairs with
-- their privacy_officer or security_auditor grant. Such a person may not
-- decide, and a suspected takeover of them is not delayed (final review).
CREATE FUNCTION core.removal_approver_conflicted(p_person_id uuid) RETURNS boolean
  LANGUAGE sql
  STABLE
  RETURN core.has_permission(p_person_id, app.hq_tenant_id(), 'core.person.offboard')
    OR EXISTS (
      SELECT 1
        FROM core.role_grants a
        JOIN core.memberships am ON am.tenant_id = a.tenant_id AND am.id = a.membership_id
        JOIN core.roles ar ON ar.id = a.role_id
        JOIN core.role_grants o ON o.role_id <> a.role_id
        JOIN core.memberships om ON om.tenant_id = o.tenant_id AND om.id = o.membership_id
        JOIN core.role_conflicts c
          ON c.role_a_id = LEAST(a.role_id, o.role_id) AND c.role_b_id = GREATEST(a.role_id, o.role_id)
       WHERE am.person_id = p_person_id
         AND om.person_id = p_person_id
         AND ar.code IN ('privacy_officer', 'security_auditor')
         AND a.status = 'approved' AND a.revoked_at IS NULL
         AND (a.valid_to IS NULL OR a.valid_to > pg_catalog.now())
         AND o.status = 'approved' AND o.revoked_at IS NULL
         AND (o.valid_to IS NULL OR o.valid_to > pg_catalog.now())
         AND am.status <> 'ended' AND om.status <> 'ended');
COMMENT ON FUNCTION core.removal_approver_conflicted(uuid) IS
  'True when a person is in conflict as a removal approver (Milestone 1 task 4).';

-- Why the person may not decide a removal request, or NULL when they may
-- (owner decision 2026-12-19): never the requester or the target of this
-- request; a current grant of privacy_officer or security_auditor on the HQ
-- tenant itself that is not break-glass and not suspended; no
-- `core.person.offboard` on HQ (the requester's duty: never a second staff
-- administrator) and no current grant in conflict with an approving role.
-- An open request against the decider for someone else's request does not
-- refuse them (review S1: one requester must not freeze every approver).
CREATE FUNCTION core.privileged_removal_refusal(p_person_id uuid, p_request_id uuid)
  RETURNS text
  LANGUAGE plpgsql
  STABLE
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_request core.privileged_removal_requests%ROWTYPE;
BEGIN
  SELECT * INTO v_request FROM core.privileged_removal_requests r WHERE r.id = p_request_id;
  IF NOT FOUND THEN
    RETURN 'core.removal_not_found';
  END IF;
  IF p_person_id = v_request.person_id THEN
    RETURN 'core.removal_approver_is_target';
  END IF;
  IF p_person_id = v_request.requested_by THEN
    RETURN 'core.removal_approver_is_requester';
  END IF;
  IF NOT core.is_eligible_removal_approver(p_person_id) THEN
    RETURN 'core.removal_approver_not_allowed';
  END IF;
  IF core.removal_approver_conflicted(p_person_id) THEN
    RETURN 'core.removal_approver_conflict';
  END IF;
  RETURN NULL;
END
$fn$;
COMMENT ON FUNCTION core.privileged_removal_refusal(uuid, uuid) IS
  'Why a person may not decide a removal request, or NULL (owner decision 2026-12-19).';

-- ---------------------------------------------------------------------------
-- Request (owner fn_core_identity, app_api)
-- ---------------------------------------------------------------------------

-- Asks for the removal of an HQ privileged holder as the caller
-- (app.person_id()). Returns the request id.
CREATE FUNCTION core.request_privileged_removal(p_person_id uuid, p_reason_code text)
  RETURNS uuid
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_me uuid := app.person_id();
  v_hq uuid := app.hq_tenant_id();
  v_id uuid;
  v_row record;
  v_recent integer;
  v_names_approver boolean;
BEGIN
  IF v_me IS NULL THEN
    RAISE EXCEPTION 'core.sign_in_required: sign in first' USING ERRCODE = '42501';
  END IF;
  IF p_reason_code IS NULL OR p_reason_code !~ '^[a-z][a-z0-9_]{0,63}$' THEN
    RAISE EXCEPTION 'core.reason_invalid: a reason code is required' USING ERRCODE = '22023';
  END IF;
  IF NOT core.has_permission(v_me, v_hq, 'core.person.offboard') THEN
    RAISE EXCEPTION 'core.permission_denied: the caller may not ask for this removal'
      USING ERRCODE = '42501';
  END IF;
  IF p_person_id IS NULL OR p_person_id = v_me THEN
    RAISE EXCEPTION 'core.removal_self: nobody asks for their own removal' USING ERRCODE = '42501';
  END IF;
  -- Requests and decisions run one at a time (review N1, N2): crossed
  -- requests and the limits below cannot race. Two-key form, key 12
  -- (platform/db/advisory-locks.ts).
  PERFORM pg_catalog.pg_advisory_xact_lock(738685, 12);
  -- A person whose own removal is open asks for nobody's (S1 d).
  IF EXISTS (SELECT 1 FROM core.privileged_removal_requests r
              WHERE r.person_id = v_me AND r.status = 'pending'
                AND r.expires_at > pg_catalog.now()) THEN
    RAISE EXCEPTION 'core.removal_actor_under_removal: the caller is under an open removal request'
      USING ERRCODE = '42501';
  END IF;
  IF NOT core.holds_hq_privileged_role(p_person_id) THEN
    RAISE EXCEPTION 'core.removal_target_not_privileged: the person holds no HQ privileged role'
      USING ERRCODE = '22023';
  END IF;
  -- Requests past their end are marked expired, each with its audit event (N3).
  FOR v_row IN
    UPDATE core.privileged_removal_requests r
       SET status = 'expired'
     WHERE r.status = 'pending' AND r.expires_at <= pg_catalog.now()
       AND (r.person_id = p_person_id OR r.requested_by = v_me)
    RETURNING r.id, r.person_id, r.reason_code
  LOOP
    INSERT INTO audit.events (tenant_id, occurred_at, schema_version, category, action, outcome,
                              reason_code, actor_type, actor_id, target_type, target_id,
                              target_tenant_id, subject_person_id)
    VALUES (v_hq, pg_catalog.now(), 1, 'account_change', 'core.privileged_removal.expired',
            'success', 'expired_unanswered', 'person', v_me, 'core.privileged_removal_request',
            v_row.id, v_hq, v_row.person_id);
    -- An unanswered suspected takeover is never expired silently (review
    -- round 3, R2-S1): the worker turns this event into the same alert the
    -- expiry sweep raises.
    IF v_row.reason_code = 'suspected_takeover' THEN
      INSERT INTO core.outbox (tenant_id, actor_type, actor_id, event_type, schema_version,
                               aggregate_type, aggregate_id, payload)
      VALUES (v_hq, 'person', v_me, 'core.privileged_removal.expired_unanswered', 1,
              'core.privileged_removal_request', v_row.id,
              pg_catalog.jsonb_build_object('request_id', v_row.id));
    END IF;
  END LOOP;
  IF EXISTS (SELECT 1 FROM core.privileged_removal_requests r
              WHERE r.person_id = p_person_id AND r.status = 'pending') THEN
    RAISE EXCEPTION 'core.removal_already_requested: a removal of this person is already open'
      USING ERRCODE = '55000';
  END IF;
  -- At most one open request per requester (S1 b).
  IF EXISTS (SELECT 1 FROM core.privileged_removal_requests r
              WHERE r.requested_by = v_me AND r.status = 'pending') THEN
    RAISE EXCEPTION 'core.removal_requester_busy: the caller already has an open removal request'
      USING ERRCODE = '55000';
  END IF;
  -- At most one suspected-takeover request per requester per 24 hours,
  -- whoever it names (review round 2).
  IF p_reason_code = 'suspected_takeover' AND EXISTS (
       SELECT 1 FROM core.privileged_removal_requests r
        WHERE r.requested_by = v_me AND r.reason_code = 'suspected_takeover'
          AND r.created_at > pg_catalog.now() - interval '24 hours') THEN
    RAISE EXCEPTION 'core.removal_takeover_limit: one suspected-takeover request per 24 hours'
      USING ERRCODE = '55000';
  END IF;
  -- No new request about the same person from the same requester within
  -- 24 hours of a refusal or an expiry (S1 c).
  IF EXISTS (SELECT 1 FROM core.privileged_removal_requests r
              WHERE r.requested_by = v_me AND r.person_id = p_person_id
                AND ((r.status = 'rejected'
                      AND r.decided_at > pg_catalog.now() - interval '24 hours')
                     OR (r.status = 'expired'
                         AND r.expires_at > pg_catalog.now() - interval '24 hours'))) THEN
    RAISE EXCEPTION 'core.removal_cooling_down: wait 24 hours after a refused or expired request'
      USING ERRCODE = '55000';
  END IF;
  -- A suspected takeover of an approver waits for a second approver before
  -- it suspends anything (review round 2: no approver lockout by one person).
  -- Only a person who could actually decide (eligible and not in conflict)
  -- counts as an approver here (final review).
  v_names_approver := p_reason_code = 'suspected_takeover'
                      AND core.is_eligible_removal_approver(p_person_id)
                      AND NOT core.removal_approver_conflicted(p_person_id);
  INSERT INTO core.privileged_removal_requests (person_id, requested_by, reason_code, expires_at,
                                                suspension_needs_confirmation)
  VALUES (p_person_id, v_me, p_reason_code, pg_catalog.now() + interval '24 hours',
          v_names_approver)
  RETURNING id INTO v_id;
  INSERT INTO audit.events (tenant_id, occurred_at, schema_version, category, action, outcome,
                            reason_code, actor_type, actor_id, target_type, target_id,
                            target_tenant_id, subject_person_id)
  VALUES (v_hq, pg_catalog.now(), 1, 'account_change', 'core.privileged_removal.requested',
          'success', p_reason_code, 'person', v_me, 'core.privileged_removal_request', v_id, v_hq,
          p_person_id);
  -- A person asked about again within 7 days is flagged (S1 f); the alert
  -- email shows the same count.
  SELECT count(*) INTO v_recent FROM core.privileged_removal_requests r
   WHERE r.person_id = p_person_id AND r.created_at > pg_catalog.now() - interval '7 days';
  IF v_recent > 1 THEN
    INSERT INTO audit.events (tenant_id, occurred_at, schema_version, category, action, outcome,
                              reason_code, actor_type, actor_id, target_type, target_id,
                              target_tenant_id, subject_person_id, severity)
    VALUES (v_hq, pg_catalog.now(), 1, 'account_change', 'core.privileged_removal.repeated',
            'success', 'repeated_within_7_days', 'person', v_me,
            'core.privileged_removal_request', v_id, v_hq, p_person_id, 'high');
  END IF;
  IF v_names_approver THEN
    INSERT INTO audit.events (tenant_id, occurred_at, schema_version, category, action, outcome,
                              reason_code, actor_type, actor_id, target_type, target_id,
                              target_tenant_id, subject_person_id, severity)
    VALUES (v_hq, pg_catalog.now(), 1, 'account_change', 'core.privileged_removal.approver_named',
            'success', 'suspension_needs_confirmation', 'person', v_me,
            'core.privileged_removal_request', v_id, v_hq, p_person_id, 'high');
  END IF;
  -- The target is signed out at once: the API refuses every token from an
  -- earlier sign-in, and the account trigger's `core.account.tokens_revoked`
  -- event makes the sign-out job end their Keycloak sessions (IDN-4).
  UPDATE core.accounts a
     SET tokens_revoked_before = pg_catalog.now(), row_version = a.row_version + 1,
         updated_at = pg_catalog.now()
   WHERE a.person_id = p_person_id;
  PERFORM core.write_identity_audit(v_hq, 'account_change', 'core.account.tokens_revoked',
                                    'core.person', p_person_id, p_person_id,
                                    'privileged_removal_requested');
  -- One alert per current security auditor (never the target): the email
  -- job runs once per alert event.
  FOR v_row IN
    INSERT INTO core.privileged_removal_alerts (request_id, recipient_person_id)
    SELECT DISTINCT v_id, m.person_id
      FROM core.role_grants g
      JOIN core.memberships m ON m.tenant_id = g.tenant_id AND m.id = g.membership_id
      JOIN core.roles r ON r.id = g.role_id
     WHERE g.tenant_id = v_hq
       AND r.code = 'security_auditor'
       AND m.person_id <> p_person_id
       AND m.status = 'active'
       AND (m.valid_to IS NULL OR m.valid_to > pg_catalog.now())
       AND g.status = 'approved'
       AND g.revoked_at IS NULL
       AND g.valid_from <= pg_catalog.now()
       AND (g.valid_to IS NULL OR g.valid_to > pg_catalog.now())
    RETURNING id
  LOOP
    INSERT INTO core.outbox (tenant_id, actor_type, actor_id, event_type, schema_version,
                             aggregate_type, aggregate_id, payload)
    VALUES (v_hq, 'person', v_me, 'core.privileged_removal.alert', 1,
            'core.privileged_removal_alert', v_row.id,
            pg_catalog.jsonb_build_object('alert_id', v_row.id, 'request_id', v_id));
  END LOOP;
  RETURN v_id;
END
$fn$;
COMMENT ON FUNCTION core.request_privileged_removal(uuid, text) IS
  'Asks for the two-person removal of an HQ privileged holder; signs them out at once (Milestone 1 task 4).';

-- ---------------------------------------------------------------------------
-- Approval helpers (bound to a request approved in this transaction)
-- ---------------------------------------------------------------------------

-- Locks every live membership of the request's person FOR UPDATE, so no
-- grant is approved on them while the removal runs (the role-grant guard
-- waits on FOR KEY SHARE, R3-8), or ends them all. Owner fn_core_memberships.
CREATE FUNCTION core.privileged_removal_memberships(p_request_id uuid, p_end boolean)
  RETURNS void
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_person uuid;
  v_reason text;
  v_membership record;
  v_revoked uuid;
BEGIN
  SELECT r.person_id, r.reason_code INTO v_person, v_reason
    FROM core.privileged_removal_requests r
   WHERE r.id = p_request_id AND r.status = 'approved'
     AND r.decided_xid = pg_catalog.pg_current_xact_id();
  IF NOT FOUND THEN
    RAISE EXCEPTION 'core.removal_not_approved_here: no request approved in this transaction'
      USING ERRCODE = '42501';
  END IF;
  IF NOT p_end THEN
    PERFORM 1 FROM core.memberships m
      WHERE m.person_id = v_person AND m.status <> 'ended'
        FOR UPDATE;
    RETURN;
  END IF;
  FOR v_membership IN
    SELECT m.tenant_id, m.id, m.origin FROM core.memberships m
     WHERE m.person_id = v_person AND m.status <> 'ended'
     ORDER BY m.tenant_id, m.id
  LOOP
    UPDATE core.memberships m
       SET status = 'ended',
           valid_to = CASE WHEN m.valid_to IS NULL OR m.valid_to > pg_catalog.now()
                           THEN pg_catalog.now() ELSE m.valid_to END,
           ended_reason = v_reason,
           row_version = m.row_version + 1,
           updated_at = pg_catalog.now()
     WHERE m.tenant_id = v_membership.tenant_id AND m.id = v_membership.id;
    -- Only invitation and new-person memberships have a staff link; a seed
    -- membership (bootstrap runbook) has none, and the link function would
    -- refuse it.
    IF v_membership.origin IN ('invitation', 'new_person') THEN
      PERFORM core.apply_person_link(v_membership.tenant_id, v_person, 'staff', v_membership.id,
                                     NULL, NULL, NULL);
    END IF;
    FOR v_revoked IN
      UPDATE core.invitations i
         SET status = 'revoked', row_version = i.row_version + 1, updated_at = pg_catalog.now()
       WHERE i.tenant_id = v_membership.tenant_id AND i.invited_by = v_person
         AND i.status = 'pending'
      RETURNING i.id
    LOOP
      PERFORM core.write_identity_audit(v_membership.tenant_id, 'admin', 'core.invitation.revoked',
                                        'core.invitation', v_revoked, NULL, 'inviter_left');
    END LOOP;
    PERFORM core.write_identity_audit(v_membership.tenant_id, 'admin', 'core.membership.ended',
                                      'core.membership', v_membership.id, v_person, v_reason);
  END LOOP;
END
$fn$;
COMMENT ON FUNCTION core.privileged_removal_memberships(uuid, boolean) IS
  'Locks or ends the memberships of the person of a removal approved in this transaction (Milestone 1 task 4).';

-- Revokes every current grant of the request's person, and rejects every
-- requested grant they asked for, first-approved (break-glass) or would
-- receive, so nothing they started can be finished later (runbook step 4).
-- Owner fn_core_grants; the approver is the acting person.
CREATE FUNCTION core.privileged_removal_grants(p_request_id uuid) RETURNS void
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_me uuid := app.person_id();
  v_person uuid;
  v_reason text;
  v_grant record;
BEGIN
  SELECT r.person_id, r.reason_code INTO v_person, v_reason
    FROM core.privileged_removal_requests r
   WHERE r.id = p_request_id AND r.status = 'approved'
     AND r.decided_xid = pg_catalog.pg_current_xact_id();
  IF NOT FOUND OR v_me IS NULL THEN
    RAISE EXCEPTION 'core.removal_not_approved_here: no request approved in this transaction'
      USING ERRCODE = '42501';
  END IF;
  FOR v_grant IN
    UPDATE core.role_grants g
       SET status = 'revoked', revoked_at = pg_catalog.now(), revoked_by = v_me,
           revoke_reason = v_reason, row_version = g.row_version + 1,
           updated_at = pg_catalog.now()
      FROM core.memberships m
     WHERE m.tenant_id = g.tenant_id AND m.id = g.membership_id
       AND m.person_id = v_person
       AND g.status = 'approved'
       AND (g.valid_to IS NULL OR g.valid_to > pg_catalog.now())
    RETURNING g.tenant_id, g.id
  LOOP
    PERFORM core.write_identity_audit(v_grant.tenant_id, 'authorization', 'core.role_grant.revoked',
                                      'core.role_grant', v_grant.id, v_person, v_reason);
  END LOOP;
  FOR v_grant IN
    UPDATE core.role_grants g
       SET status = 'rejected', row_version = g.row_version + 1, updated_at = pg_catalog.now()
     WHERE g.status = 'requested'
       AND (g.requested_by = v_person
            OR g.approved_by = v_person
            OR (g.tenant_id, g.membership_id) IN (
                 SELECT m.tenant_id, m.id FROM core.memberships m WHERE m.person_id = v_person))
    RETURNING g.tenant_id, g.id
  LOOP
    PERFORM core.write_identity_audit(v_grant.tenant_id, 'authorization', 'core.role_grant.rejected',
                                      'core.role_grant', v_grant.id, NULL, 'approver_removed');
  END LOOP;
END
$fn$;
COMMENT ON FUNCTION core.privileged_removal_grants(uuid) IS
  'Revokes and rejects the grants of the person of a removal approved in this transaction (Milestone 1 task 4).';

-- ---------------------------------------------------------------------------
-- Decision (owner fn_core_identity, app_api)
-- ---------------------------------------------------------------------------

-- Approves a removal request as the caller and carries it out in this
-- transaction. Returns the removed person.
CREATE FUNCTION core.approve_privileged_removal(p_request_id uuid) RETURNS uuid
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_me uuid := app.person_id();
  v_hq uuid := app.hq_tenant_id();
  v_request core.privileged_removal_requests%ROWTYPE;
  v_refusal text;
  v_learner boolean;
  v_closed uuid;
BEGIN
  IF v_me IS NULL THEN
    RAISE EXCEPTION 'core.sign_in_required: sign in first' USING ERRCODE = '42501';
  END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(738685, 12);
  SELECT * INTO v_request FROM core.privileged_removal_requests r
   WHERE r.id = p_request_id
     FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'core.removal_not_found: no removal request with this id' USING ERRCODE = '22023';
  END IF;
  v_refusal := core.privileged_removal_refusal(v_me, p_request_id);
  IF v_refusal IS NOT NULL THEN
    RAISE EXCEPTION '%: the caller may not decide this removal', v_refusal USING ERRCODE = '42501';
  END IF;
  IF v_request.status <> 'pending' THEN
    RAISE EXCEPTION 'core.removal_not_pending: the request was already decided' USING ERRCODE = '55000';
  END IF;
  -- An expired request does nothing (24 hours, Milestone 1 task 4).
  IF v_request.expires_at <= pg_catalog.now() THEN
    RAISE EXCEPTION 'core.removal_expired: the request has expired' USING ERRCODE = '55000';
  END IF;
  -- The requester must still hold the duty that let them ask (S3).
  IF NOT core.has_permission(v_request.requested_by, v_hq, 'core.person.offboard') THEN
    RAISE EXCEPTION 'core.removal_requester_not_allowed: the requester no longer holds the permission'
      USING ERRCODE = '55000';
  END IF;
  UPDATE core.privileged_removal_requests r
     SET status = 'approved', decided_by = v_me, decided_at = pg_catalog.now(),
         decided_xid = pg_catalog.pg_current_xact_id()
   WHERE r.id = p_request_id;
  INSERT INTO audit.events (tenant_id, occurred_at, schema_version, category, action, outcome,
                            reason_code, actor_type, actor_id, target_type, target_id,
                            target_tenant_id, subject_person_id)
  VALUES (v_hq, pg_catalog.now(), 1, 'account_change', 'core.privileged_removal.approved',
          'success', v_request.reason_code, 'person', v_me, 'core.privileged_removal_request',
          p_request_id, v_hq, v_request.person_id);
  -- The runbook order: memberships locked, grants revoked, accounts locked,
  -- memberships ended.
  PERFORM core.privileged_removal_memberships(p_request_id, false);
  PERFORM core.privileged_removal_grants(p_request_id);
  -- A student, applicant or guardian keeps an active account and their
  -- learning (FMS-08, FINF-07, REG-06); their tokens are still cut off.
  v_learner := EXISTS (SELECT 1 FROM core.person_tenant_links l
                        WHERE l.person_id = v_request.person_id AND l.reason <> 'staff'
                          AND (l.valid_to IS NULL OR l.valid_to > pg_catalog.now()));
  UPDATE core.accounts a
     SET status = CASE WHEN v_learner THEN a.status ELSE 'locked' END,
         tokens_revoked_before = pg_catalog.now(), row_version = a.row_version + 1,
         updated_at = pg_catalog.now()
   WHERE a.person_id = v_request.person_id;
  IF v_learner THEN
    PERFORM core.write_identity_audit(v_hq, 'account_change', 'core.account.tokens_revoked',
                                      'core.person', v_request.person_id, v_request.person_id,
                                      v_request.reason_code);
  ELSE
    PERFORM core.write_identity_audit(v_hq, 'account_change', 'core.account.locked',
                                      'core.person', v_request.person_id, v_request.person_id,
                                      v_request.reason_code);
  END IF;
  PERFORM core.privileged_removal_memberships(p_request_id, true);
  -- Nothing the removed person asked for can be finished later (S3).
  FOR v_closed IN
    UPDATE core.privileged_removal_requests r
       SET status = 'rejected', decided_at = pg_catalog.now(),
           decision_reason = 'requester_removed'
     WHERE r.requested_by = v_request.person_id AND r.status = 'pending'
    RETURNING r.id
  LOOP
    INSERT INTO audit.events (tenant_id, occurred_at, schema_version, category, action, outcome,
                              reason_code, actor_type, actor_id, target_type, target_id,
                              target_tenant_id, subject_person_id)
    SELECT v_hq, pg_catalog.now(), 1, 'account_change', 'core.privileged_removal.rejected',
           'success', 'requester_removed', 'person', v_me, 'core.privileged_removal_request',
           r.id, v_hq, r.person_id
      FROM core.privileged_removal_requests r WHERE r.id = v_closed;
  END LOOP;
  RETURN v_request.person_id;
END
$fn$;
COMMENT ON FUNCTION core.approve_privileged_removal(uuid) IS
  'Second-person approval of a removal: revokes grants, locks accounts, ends memberships (Milestone 1 task 4).';

-- Refuses a removal request as the caller (the same people who may approve).
CREATE FUNCTION core.reject_privileged_removal(p_request_id uuid) RETURNS uuid
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_me uuid := app.person_id();
  v_hq uuid := app.hq_tenant_id();
  v_request core.privileged_removal_requests%ROWTYPE;
  v_refusal text;
BEGIN
  IF v_me IS NULL THEN
    RAISE EXCEPTION 'core.sign_in_required: sign in first' USING ERRCODE = '42501';
  END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(738685, 12);
  SELECT * INTO v_request FROM core.privileged_removal_requests r
   WHERE r.id = p_request_id
     FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'core.removal_not_found: no removal request with this id' USING ERRCODE = '22023';
  END IF;
  v_refusal := core.privileged_removal_refusal(v_me, p_request_id);
  IF v_refusal IS NOT NULL THEN
    RAISE EXCEPTION '%: the caller may not decide this removal', v_refusal USING ERRCODE = '42501';
  END IF;
  IF v_request.status <> 'pending' THEN
    RAISE EXCEPTION 'core.removal_not_pending: the request was already decided' USING ERRCODE = '55000';
  END IF;
  IF v_request.expires_at <= pg_catalog.now() THEN
    RAISE EXCEPTION 'core.removal_expired: the request has expired' USING ERRCODE = '55000';
  END IF;
  UPDATE core.privileged_removal_requests r
     SET status = 'rejected', decided_by = v_me, decided_at = pg_catalog.now()
   WHERE r.id = p_request_id;
  INSERT INTO audit.events (tenant_id, occurred_at, schema_version, category, action, outcome,
                            reason_code, actor_type, actor_id, target_type, target_id,
                            target_tenant_id, subject_person_id)
  VALUES (v_hq, pg_catalog.now(), 1, 'account_change', 'core.privileged_removal.rejected',
          'success', NULL, 'person', v_me, 'core.privileged_removal_request', p_request_id, v_hq,
          v_request.person_id);
  RETURN v_request.person_id;
END
$fn$;
COMMENT ON FUNCTION core.reject_privileged_removal(uuid) IS
  'Refuses a removal request (Milestone 1 task 4); the token cut-off stays where it is.';

-- Confirms the suspension of a suspected takeover of an approver as the
-- caller: a second eligible approver (the same people who may approve,
-- never the requester or the target), with the same step-up on the route
-- (review round 2). From then on the target's non-learner grants give no
-- authority until the request is decided or expires.
CREATE FUNCTION core.confirm_privileged_removal_suspension(p_request_id uuid) RETURNS uuid
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_me uuid := app.person_id();
  v_hq uuid := app.hq_tenant_id();
  v_request core.privileged_removal_requests%ROWTYPE;
  v_refusal text;
BEGIN
  IF v_me IS NULL THEN
    RAISE EXCEPTION 'core.sign_in_required: sign in first' USING ERRCODE = '42501';
  END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(738685, 12);
  SELECT * INTO v_request FROM core.privileged_removal_requests r
   WHERE r.id = p_request_id
     FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'core.removal_not_found: no removal request with this id' USING ERRCODE = '22023';
  END IF;
  v_refusal := core.privileged_removal_refusal(v_me, p_request_id);
  IF v_refusal IS NOT NULL THEN
    RAISE EXCEPTION '%: the caller may not decide this removal', v_refusal USING ERRCODE = '42501';
  END IF;
  IF v_request.status <> 'pending' THEN
    RAISE EXCEPTION 'core.removal_not_pending: the request was already decided' USING ERRCODE = '55000';
  END IF;
  IF v_request.expires_at <= pg_catalog.now() THEN
    RAISE EXCEPTION 'core.removal_expired: the request has expired' USING ERRCODE = '55000';
  END IF;
  IF NOT v_request.suspension_needs_confirmation OR v_request.suspension_confirmed_at IS NOT NULL THEN
    RAISE EXCEPTION 'core.removal_suspension_not_pending: no suspension waits for confirmation'
      USING ERRCODE = '55000';
  END IF;
  UPDATE core.privileged_removal_requests r
     SET suspension_confirmed_by = v_me, suspension_confirmed_at = pg_catalog.now()
   WHERE r.id = p_request_id;
  -- Signed out again: a session started since the request ends now too
  -- (review round 3, R2-N2).
  UPDATE core.accounts a
     SET tokens_revoked_before = pg_catalog.now(), row_version = a.row_version + 1,
         updated_at = pg_catalog.now()
   WHERE a.person_id = v_request.person_id;
  PERFORM core.write_identity_audit(v_hq, 'account_change', 'core.account.tokens_revoked',
                                    'core.person', v_request.person_id, v_request.person_id,
                                    'suspension_confirmed');
  INSERT INTO audit.events (tenant_id, occurred_at, schema_version, category, action, outcome,
                            reason_code, actor_type, actor_id, target_type, target_id,
                            target_tenant_id, subject_person_id, severity)
  VALUES (v_hq, pg_catalog.now(), 1, 'account_change',
          'core.privileged_removal.suspension_confirmed', 'success', 'suspected_takeover',
          'person', v_me, 'core.privileged_removal_request', p_request_id, v_hq,
          v_request.person_id, 'high');
  RETURN v_request.person_id;
END
$fn$;
COMMENT ON FUNCTION core.confirm_privileged_removal_suspension(uuid) IS
  'Second-approver confirmation of the suspension of a suspected takeover of an approver (Milestone 1 task 4).';

-- ---------------------------------------------------------------------------
-- Reads (owner fn_core_identity)
-- ---------------------------------------------------------------------------

-- Removal requests for the staff routes: one by id, or a keyset page after
-- p_after_id (oldest first, at most 101 rows so the caller can tell a next
-- page). A holder of `core.privileged_removal.approve` on HQ sees every
-- request; a holder of `core.privileged_removal.read` or
-- `core.person.offboard` on HQ sees only the requests they filed. A pending
-- request past its end reads as expired.
CREATE FUNCTION core.privileged_removal_requests_view(p_request_id uuid, p_after_id uuid,
                                                      p_limit integer)
  RETURNS TABLE (id_out uuid, person_id_out uuid, requested_by_out uuid, reason_code_out text,
                 status_out text, created_at_out timestamptz, expires_at_out timestamptz,
                 decided_by_out uuid, decided_at_out timestamptz, decision_reason_out text,
                 suspension_needs_confirmation_out boolean, suspension_confirmed_by_out uuid,
                 suspension_confirmed_at_out timestamptz)
  LANGUAGE plpgsql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_me uuid := app.person_id();
  v_hq uuid := app.hq_tenant_id();
  v_all boolean;
BEGIN
  v_all := v_me IS NOT NULL AND core.has_permission(v_me, v_hq, 'core.privileged_removal.approve');
  IF v_me IS NULL
     OR NOT (v_all
             OR core.has_permission(v_me, v_hq, 'core.privileged_removal.read')
             OR core.has_permission(v_me, v_hq, 'core.person.offboard')) THEN
    RAISE EXCEPTION 'core.permission_denied: the caller may not read removal requests'
      USING ERRCODE = '42501';
  END IF;
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 101 THEN
    RAISE EXCEPTION 'core.page_limit: the page size is 1 to 101' USING ERRCODE = '22023';
  END IF;
  RETURN QUERY
    SELECT r.id, r.person_id, r.requested_by, r.reason_code,
           CASE WHEN r.status = 'pending' AND r.expires_at <= pg_catalog.now() THEN 'expired'
                ELSE r.status END,
           r.created_at, r.expires_at, r.decided_by, r.decided_at, r.decision_reason,
           r.suspension_needs_confirmation, r.suspension_confirmed_by, r.suspension_confirmed_at
      FROM core.privileged_removal_requests r
     WHERE (v_all OR r.requested_by = v_me)
       AND (p_request_id IS NULL OR r.id = p_request_id)
       AND (p_after_id IS NULL OR r.id > p_after_id)
     ORDER BY r.id
     LIMIT p_limit;
END
$fn$;
COMMENT ON FUNCTION core.privileged_removal_requests_view(uuid, uuid, integer) IS
  'Removal requests: all for approvers, their own for requesters (Milestone 1 task 4).';

-- The email job's source (worker, scoped to the HQ tenant): the alert's
-- request and recipient, whether the recipient still holds
-- security_auditor on HQ, and how many removal requests named the same
-- person in the 7 days up to this one, this one included (S1 f), and
-- whether it is a suspected takeover of an approver (review round 2). No
-- row for an unknown alert.
CREATE FUNCTION core.privileged_removal_alert(p_alert_id uuid)
  RETURNS TABLE (request_id_out uuid, recipient_person_id_out uuid, recipient_current_out boolean,
                 recent_requests_out integer, names_approver_out boolean)
  LANGUAGE plpgsql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  RETURN QUERY
    SELECT a.request_id, a.recipient_person_id,
           EXISTS (SELECT 1
                     FROM core.role_grants g
                     JOIN core.memberships m ON m.tenant_id = g.tenant_id AND m.id = g.membership_id
                     JOIN core.roles r ON r.id = g.role_id
                    WHERE g.tenant_id = app.hq_tenant_id()
                      AND r.code = 'security_auditor'
                      AND m.person_id = a.recipient_person_id
                      AND m.status = 'active'
                      AND (m.valid_to IS NULL OR m.valid_to > pg_catalog.now())
                      AND g.status = 'approved'
                      AND g.revoked_at IS NULL
                      AND (g.valid_to IS NULL OR g.valid_to > pg_catalog.now())),
           (SELECT count(*)::integer FROM core.privileged_removal_requests o
             WHERE o.person_id = q.person_id
               AND o.created_at <= q.created_at
               AND o.created_at > q.created_at - interval '7 days'),
           q.suspension_needs_confirmation
      FROM core.privileged_removal_alerts a
      JOIN core.privileged_removal_requests q ON q.id = a.request_id
     WHERE a.id = p_alert_id;
END
$fn$;
COMMENT ON FUNCTION core.privileged_removal_alert(uuid) IS
  'Source of the removal alert email: request, recipient, whether they still audit, recent requests (Milestone 1 task 4).';

-- The encrypted email of an alert's recipient, for the email job at send
-- time, only while they still hold security_auditor on HQ. Bootstrap holders
-- have no staff link, so the job's link-scoped read of core.person_pii would
-- not find them; this read is limited to the one recipient of one alert.
CREATE FUNCTION core.privileged_removal_alert_address(p_alert_id uuid)
  RETURNS TABLE (dek_id_out uuid, email_enc_out bytea)
  LANGUAGE plpgsql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  RETURN QUERY
    SELECT p.dek_id, p.email_enc
      FROM core.privileged_removal_alert(p_alert_id) a
      JOIN core.person_pii p ON p.person_id = a.recipient_person_id_out
     WHERE a.recipient_current_out;
END
$fn$;
COMMENT ON FUNCTION core.privileged_removal_alert_address(uuid) IS
  'Encrypted email of a current removal-alert recipient, for the email job (Milestone 1 task 4).';

-- The worker's alert job for `core.privileged_removal.expired_unanswered`:
-- true when the request is an expired suspected takeover (review round 3).
-- No row for an unknown request.
CREATE FUNCTION core.privileged_removal_unanswered(p_request_id uuid)
  RETURNS TABLE (unanswered_out boolean)
  LANGUAGE plpgsql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  RETURN QUERY
    SELECT (r.status = 'expired' AND r.reason_code = 'suspected_takeover')
      FROM core.privileged_removal_requests r
     WHERE r.id = p_request_id;
END
$fn$;
COMMENT ON FUNCTION core.privileged_removal_unanswered(uuid) IS
  'Whether a removal request is an expired suspected takeover, for the worker alert job (Milestone 1 task 4).';

-- ---------------------------------------------------------------------------
-- Expiry sweep (owner fn_core_identity, app_worker)
-- ---------------------------------------------------------------------------

-- Marks at most p_limit pending requests past their end expired, oldest
-- first, each with its audit event (actor `system`: the worker has no
-- person), and returns them, so the worker can alert on an unanswered
-- suspected takeover (review round 2). A cross-tenant system job on
-- HQ-operational rows; it takes no scope from its caller.
CREATE FUNCTION core.expire_privileged_removals(p_limit integer)
  RETURNS TABLE (request_id_out uuid, reason_code_out text)
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_hq uuid := app.hq_tenant_id();
  v_row record;
BEGIN
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 1000 THEN
    RAISE EXCEPTION 'core.expiry_limit: the batch size is 1 to 1000'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(738685, 12);
  FOR v_row IN
    UPDATE core.privileged_removal_requests r
       SET status = 'expired'
     WHERE r.id IN (SELECT e.id FROM core.privileged_removal_requests e
                     WHERE e.status = 'pending' AND e.expires_at <= pg_catalog.now()
                     ORDER BY e.expires_at
                     LIMIT p_limit)
    RETURNING r.id, r.person_id, r.reason_code
  LOOP
    INSERT INTO audit.events (tenant_id, occurred_at, schema_version, category, action, outcome,
                              reason_code, actor_type, actor_id, target_type, target_id,
                              target_tenant_id, subject_person_id)
    VALUES (v_hq, pg_catalog.now(), 1, 'account_change', 'core.privileged_removal.expired',
            'success', 'expired_unanswered', 'system', NULL, 'core.privileged_removal_request',
            v_row.id, v_hq, v_row.person_id);
    request_id_out := v_row.id;
    reason_code_out := v_row.reason_code;
    RETURN NEXT;
  END LOOP;
END
$fn$;
COMMENT ON FUNCTION core.expire_privileged_removals(integer) IS
  'Worker expiry sweep of removal requests past their end, audited (Milestone 1 task 4).';

-- ---------------------------------------------------------------------------
-- Execute rights (FUNCTION_GRANTS) and ownership. Privileges first: the ACL
-- moves with the ownership.
-- ---------------------------------------------------------------------------

REVOKE ALL ON FUNCTION
  core.privileged_grants_suspended(uuid),
  core.holds_hq_privileged_role(uuid),
  core.privileged_removal_refusal(uuid, uuid),
  core.request_privileged_removal(uuid, text),
  core.privileged_removal_memberships(uuid, boolean),
  core.privileged_removal_grants(uuid),
  core.approve_privileged_removal(uuid),
  core.reject_privileged_removal(uuid),
  core.privileged_removal_requests_view(uuid, uuid, integer),
  core.privileged_removal_alert(uuid),
  core.privileged_removal_alert_address(uuid),
  core.confirm_privileged_removal_suspension(uuid),
  core.expire_privileged_removals(integer),
  core.is_eligible_removal_approver(uuid),
  core.removal_approver_conflicted(uuid),
  core.privileged_removal_unanswered(uuid)
  FROM PUBLIC;
-- The permission checks run as the fn_core_* owners; the API's caller
-- context leaves suspended grants out too (platform/authz).
GRANT EXECUTE ON FUNCTION core.privileged_grants_suspended(uuid)
  TO fn_core_memberships, fn_core_grants, fn_core_identity, app_api;
GRANT EXECUTE ON FUNCTION
  core.holds_hq_privileged_role(uuid),
  core.is_eligible_removal_approver(uuid),
  core.removal_approver_conflicted(uuid),
  core.privileged_removal_refusal(uuid, uuid),
  core.privileged_removal_memberships(uuid, boolean),
  core.privileged_removal_grants(uuid)
  TO fn_core_identity;
GRANT EXECUTE ON FUNCTION
  core.request_privileged_removal(uuid, text),
  core.approve_privileged_removal(uuid),
  core.reject_privileged_removal(uuid),
  core.confirm_privileged_removal_suspension(uuid),
  core.privileged_removal_requests_view(uuid, uuid, integer)
  TO app_api;
GRANT EXECUTE ON FUNCTION
  core.privileged_removal_alert(uuid),
  core.privileged_removal_alert_address(uuid),
  core.expire_privileged_removals(integer),
  core.privileged_removal_unanswered(uuid)
  TO app_worker;

-- ALTER ... OWNER TO needs CREATE on the schema for the new owner; granted
-- only for the hand-over and revoked right after.
GRANT CREATE ON SCHEMA core TO fn_core_identity, fn_core_grants, fn_core_memberships;
ALTER FUNCTION core.privileged_grants_suspended(uuid) OWNER TO fn_core_identity;
ALTER FUNCTION core.request_privileged_removal(uuid, text) OWNER TO fn_core_identity;
ALTER FUNCTION core.approve_privileged_removal(uuid) OWNER TO fn_core_identity;
ALTER FUNCTION core.reject_privileged_removal(uuid) OWNER TO fn_core_identity;
ALTER FUNCTION core.confirm_privileged_removal_suspension(uuid) OWNER TO fn_core_identity;
ALTER FUNCTION core.expire_privileged_removals(integer) OWNER TO fn_core_identity;
ALTER FUNCTION core.privileged_removal_unanswered(uuid) OWNER TO fn_core_identity;
ALTER FUNCTION core.privileged_removal_requests_view(uuid, uuid, integer) OWNER TO fn_core_identity;
ALTER FUNCTION core.privileged_removal_alert(uuid) OWNER TO fn_core_identity;
ALTER FUNCTION core.privileged_removal_alert_address(uuid) OWNER TO fn_core_identity;
ALTER FUNCTION core.privileged_removal_memberships(uuid, boolean) OWNER TO fn_core_memberships;
ALTER FUNCTION core.privileged_removal_grants(uuid) OWNER TO fn_core_grants;
REVOKE CREATE ON SCHEMA core FROM fn_core_identity, fn_core_grants, fn_core_memberships;
