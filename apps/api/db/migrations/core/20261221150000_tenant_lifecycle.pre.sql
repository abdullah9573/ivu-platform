-- The franchise lifecycle (Milestone 1 task 15; FMS-07, FMS-08, REG-06,
-- FINF-07; data model 2.2, 2.18, 2.19.3; database design D3, D8, D12, D13;
-- decision log 2026-12-19 R3-6 and 2026-12-21; milestone Decisions 9 and 12).
--
-- core.tenants.status changes only through these definer functions, owned
-- by the NOLOGIN fn_core_tenancy:
--
-- - core.set_tenant_status(): one allowed FMS-08 transition, with a reason
--   code. A `single` transition (the steps before activation) applies at
--   once; `single_reviewed` (suspension) applies at once and waits for a
--   review by a second HQ approver; a `two_person` transition (activation,
--   reinstatement, expiry, termination, exit) is stored as a pending request
--   that lapses after 7 days.
-- - core.approve_tenant_status_change(): a second person, never the
--   requester, applies a pending request. Both hold the transition's
--   permission on the HQ tenant at that moment.
-- - core.reject_tenant_status_change(): any holder of the permission,
--   the requester included (a withdrawal), closes a pending request.
-- - core.review_tenant_suspension(): a second HQ holder of
--   `franchise.lifecycle.suspend`, never the suspender, upholds or
--   overturns a suspension. Overturning changes no status: reinstatement is
--   its own two-person change.
--
-- Every change row in core.tenant_status_changes is the approval evidence;
-- only HQ callers read it (PR #47 review S1). Applying one writes the
-- status, a core.status_history row (status and reason codes only, never
-- the free-text reason), an audit event on the HQ stream and the outbox
-- events `core.tenant.status_changed` plus `core.tenant.activated` (SRS
-- FranchiseActivated), `core.tenant.reinstated` or `core.tenant.suspended`
-- (SRS FranchiseSuspended), all in the caller's transaction. A trigger on
-- core.tenants refuses, for every app and function role, any status change
-- that is not an allowed transition with an applied change row of the same
-- transaction (the table owner could disable the trigger; migrations are
-- reviewed).
--
-- Birth status (PR #47 review S3): a franchise or master franchise tenant is
-- inserted only in status `approved`. The steps before (prospect, applicant,
-- due_diligence) live on the franchise application (task 19); they stay in
-- the FMS-08 table but no tenant row reaches them.
-- TODO(M1-19): core.create_tenant() still refuses franchise types; task 19
-- creates them as `approved` from an approved application with its
-- due-diligence link, never `active`.
--
-- Student protection (FMS-08, REG-06, FINF-07): the status gates only new
-- recruitment and enrollment, through core.tenant_lifecycle_refusal(), which
-- also reads every franchise ancestor (PR #47 review S2). No row-level
-- policy and no scope function reads the status, so no change of it removes
-- a student's access to existing records or learning. Franchise staff keep
-- their access while suspended (only recruiting and enrolling stop, FMS-08);
-- on termination their identities are revoked at offboarding (TEN-09, tasks
-- 51 and 52), not here (owner decision 2026-12-21, PR #47 b).
--
-- TODO(M1-21): a suspension not reviewed within 3 days raises an alert
-- (owner decision 2026-12-21, PR #47 e); it needs a worker scheduled check.
--
-- The permission checks run in core.holds_hq_permission(), a definer owned
-- by fn_core_identity, which already reads grants and memberships, so
-- fn_core_tenancy gets no read right on them.
--
-- migration-safety: allow GRANT, SECURITY_DEFINER, OWNER_TO -- reason: definer functions owned by the NOLOGIN fn_core_tenancy and fn_core_identity (D3), executable only as FUNCTION_GRANTS lists, and fn_core_tenancy's exact manifest grants on the new table, the tenant status columns and the status history
-- migration-safety: allow AUDIT_SCHEMA -- reason: one insert policy on audit.events for fn_core_tenancy limited to the HQ stream and the four lifecycle actions, and their four plain detail schemas (codes and IDs only, D12)

-- ---------------------------------------------------------------------------
-- The transition table (FMS-08), mirrored in modules/tenancy/lifecycle/domain
-- ---------------------------------------------------------------------------

-- How a transition is approved, or NULL when it is not allowed.
CREATE FUNCTION core.tenant_status_approval(p_from text, p_to text) RETURNS text
  LANGUAGE sql
  IMMUTABLE
  PARALLEL SAFE
  RETURN CASE
    WHEN p_from = 'prospect' AND p_to = 'applicant' THEN 'single'
    WHEN p_from = 'applicant' AND p_to = 'due_diligence' THEN 'single'
    WHEN p_from = 'due_diligence' AND p_to = 'approved' THEN 'single'
    WHEN p_from = 'approved' AND p_to = 'contracted' THEN 'single'
    WHEN p_from = 'contracted' AND p_to = 'onboarding' THEN 'single'
    WHEN p_from = 'onboarding' AND p_to = 'active' THEN 'two_person'
    WHEN p_from = 'active' AND p_to = 'suspended' THEN 'single_reviewed'
    WHEN p_from = 'suspended' AND p_to = 'active' THEN 'two_person'
    WHEN p_from IN ('active', 'suspended') AND p_to IN ('expired', 'terminated') THEN 'two_person'
    -- A franchise that never went live may be ended (FMS-07 "failed
    -- onboarding rolls back provisioning"; owner decision 2026-12-21, PR #47 d).
    WHEN p_from IN ('contracted', 'onboarding') AND p_to = 'terminated' THEN 'two_person'
    WHEN p_from IN ('expired', 'terminated') AND p_to = 'exited' THEN 'two_person'
    ELSE NULL
  END;
COMMENT ON FUNCTION core.tenant_status_approval(text, text) IS
  'FMS-08 transition table: single, single_reviewed or two_person, NULL when not allowed (Decisions 9, 12).';

-- The HQ permission a transition needs (role catalog, Milestone 1 task 1).
CREATE FUNCTION core.tenant_status_permission(p_from text, p_to text) RETURNS text
  LANGUAGE sql
  IMMUTABLE
  PARALLEL SAFE
  RETURN CASE
    WHEN core.tenant_status_approval(p_from, p_to) IS NULL THEN NULL
    WHEN p_to IN ('applicant', 'due_diligence', 'approved') THEN 'franchise.application.decide'
    WHEN p_to = 'contracted' THEN 'franchise.agreement.approve'
    WHEN p_to = 'onboarding' THEN 'franchise.lifecycle.activate'
    WHEN p_to = 'active' AND p_from = 'onboarding' THEN 'franchise.lifecycle.activate'
    WHEN p_to = 'active' AND p_from = 'suspended' THEN 'franchise.lifecycle.reinstate'
    WHEN p_to = 'suspended' THEN 'franchise.lifecycle.suspend'
    ELSE 'franchise.lifecycle.terminate'
  END;
COMMENT ON FUNCTION core.tenant_status_permission(text, text) IS
  'The HQ permission an FMS-08 transition needs, NULL when the transition is not allowed.';

-- ---------------------------------------------------------------------------
-- Status changes: the approval evidence (kind T, tenant_id = the franchise)
-- ---------------------------------------------------------------------------

CREATE TABLE core.tenant_status_changes (
  tenant_id uuid NOT NULL REFERENCES core.tenants (id),
  id uuid NOT NULL DEFAULT app.uuidv7(),
  from_status text NOT NULL,
  to_status text NOT NULL,
  approval text NOT NULL,
  permission_code text NOT NULL,
  reason_code text NOT NULL,
  reason text,
  requested_by uuid NOT NULL REFERENCES core.persons (id),
  requested_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  -- When a pending two-person request lapses (7 days); NULL for the others.
  expires_at timestamptz,
  state text NOT NULL,
  decided_by uuid REFERENCES core.persons (id),
  decided_at timestamptz,
  decision_reason_code text,
  applied_at timestamptz,
  -- The transaction that applied the change: the status trigger accepts a
  -- status write only with a change applied in the same transaction.
  applied_xid xid8,
  review_state text,
  reviewed_by uuid REFERENCES core.persons (id),
  reviewed_at timestamptz,
  review_reason_code text,
  -- Squawk: row_version is the D8 optimistic-lock counter, not a key.
  -- squawk-ignore prefer-bigint-over-int
  row_version integer NOT NULL DEFAULT 1,
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (tenant_id, id),
  CONSTRAINT tenant_status_changes_statuses_known CHECK (
    from_status IN ('prospect', 'applicant', 'due_diligence', 'approved', 'contracted',
                    'onboarding', 'active', 'suspended', 'expired', 'terminated', 'exited')
    AND to_status IN ('prospect', 'applicant', 'due_diligence', 'approved', 'contracted',
                      'onboarding', 'active', 'suspended', 'expired', 'terminated', 'exited')),
  -- Only an allowed transition, with its approval kind and permission.
  CONSTRAINT tenant_status_changes_allowed CHECK (
    approval = core.tenant_status_approval(from_status, to_status)
    AND permission_code = core.tenant_status_permission(from_status, to_status)),
  CONSTRAINT tenant_status_changes_reason_code_format
    CHECK (reason_code ~ '^[a-z][a-z0-9_]{0,63}$'),
  CONSTRAINT tenant_status_changes_reason_shape
    CHECK (char_length(reason) BETWEEN 1 AND 1000 AND reason !~ '[[:cntrl:]]'),
  CONSTRAINT tenant_status_changes_state_known
    CHECK (state IN ('pending', 'applied', 'rejected', 'expired', 'superseded')),
  CONSTRAINT tenant_status_changes_pending_two_person
    CHECK (state <> 'pending' OR approval = 'two_person'),
  CONSTRAINT tenant_status_changes_expiry CHECK ((approval = 'two_person') = (expires_at IS NOT NULL)),
  CONSTRAINT tenant_status_changes_applied
    CHECK ((state = 'applied') = (applied_at IS NOT NULL AND applied_xid IS NOT NULL)),
  CONSTRAINT tenant_status_changes_undecided
    CHECK (state <> 'pending' OR (decided_by IS NULL AND decided_at IS NULL)),
  CONSTRAINT tenant_status_changes_rejected CHECK (
    state <> 'rejected'
    OR (decided_by IS NOT NULL AND decided_at IS NOT NULL AND decision_reason_code IS NOT NULL)),
  -- Two people (Decision 9): the approver of an applied two-person change
  -- is never its requester.
  CONSTRAINT tenant_status_changes_two_people CHECK (
    approval <> 'two_person' OR state <> 'applied'
    OR (decided_by IS NOT NULL AND decided_by <> requested_by)),
  CONSTRAINT tenant_status_changes_decision_reason_format
    CHECK (decision_reason_code ~ '^[a-z][a-z0-9_]{0,63}$'),
  -- A suspension always carries its review (Decision 12).
  CONSTRAINT tenant_status_changes_review_kind
    CHECK ((approval = 'single_reviewed') = (review_state IS NOT NULL)),
  CONSTRAINT tenant_status_changes_review_state_known
    CHECK (review_state IN ('pending', 'upheld', 'overturned')),
  CONSTRAINT tenant_status_changes_reviewed CHECK (
    (review_state IN ('upheld', 'overturned'))
    = (reviewed_by IS NOT NULL AND reviewed_at IS NOT NULL AND review_reason_code IS NOT NULL)),
  CONSTRAINT tenant_status_changes_reviewer CHECK (reviewed_by IS NULL OR reviewed_by <> requested_by),
  CONSTRAINT tenant_status_changes_review_reason_format
    CHECK (review_reason_code ~ '^[a-z][a-z0-9_]{0,63}$'),
  CONSTRAINT tenant_status_changes_row_version_positive CHECK (row_version > 0)
);
COMMENT ON TABLE core.tenant_status_changes IS
  'Franchise lifecycle changes and their approval evidence (FMS-08): written only by fn_core_tenancy.';
COMMENT ON COLUMN core.tenant_status_changes.tenant_id IS 'class=internal';
COMMENT ON COLUMN core.tenant_status_changes.id IS 'class=internal';
COMMENT ON COLUMN core.tenant_status_changes.from_status IS 'class=internal';
COMMENT ON COLUMN core.tenant_status_changes.to_status IS 'class=internal';
COMMENT ON COLUMN core.tenant_status_changes.approval IS 'class=internal';
COMMENT ON COLUMN core.tenant_status_changes.permission_code IS 'class=internal';
COMMENT ON COLUMN core.tenant_status_changes.reason_code IS 'class=internal';
COMMENT ON COLUMN core.tenant_status_changes.reason IS 'class=confidential; free text written by staff';
COMMENT ON COLUMN core.tenant_status_changes.requested_by IS 'class=internal';
COMMENT ON COLUMN core.tenant_status_changes.requested_at IS 'class=internal';
COMMENT ON COLUMN core.tenant_status_changes.expires_at IS 'class=internal';
COMMENT ON COLUMN core.tenant_status_changes.state IS 'class=internal';
COMMENT ON COLUMN core.tenant_status_changes.decided_by IS 'class=internal';
COMMENT ON COLUMN core.tenant_status_changes.decided_at IS 'class=internal';
COMMENT ON COLUMN core.tenant_status_changes.decision_reason_code IS 'class=internal';
COMMENT ON COLUMN core.tenant_status_changes.applied_at IS 'class=internal';
COMMENT ON COLUMN core.tenant_status_changes.applied_xid IS 'class=internal';
COMMENT ON COLUMN core.tenant_status_changes.review_state IS 'class=internal';
COMMENT ON COLUMN core.tenant_status_changes.reviewed_by IS 'class=internal';
COMMENT ON COLUMN core.tenant_status_changes.reviewed_at IS 'class=internal';
COMMENT ON COLUMN core.tenant_status_changes.review_reason_code IS 'class=internal';
COMMENT ON COLUMN core.tenant_status_changes.row_version IS 'class=internal';
COMMENT ON COLUMN core.tenant_status_changes.updated_at IS 'class=internal';

-- One pending two-person request per tenant at a time.
CREATE UNIQUE INDEX tenant_status_changes_one_pending
  ON core.tenant_status_changes (tenant_id) WHERE state = 'pending';
CREATE INDEX tenant_status_changes_applied_idx
  ON core.tenant_status_changes (tenant_id, applied_xid) WHERE state = 'applied';

CREATE TRIGGER keep_tenant_key BEFORE UPDATE ON core.tenant_status_changes
  FOR EACH ROW EXECUTE FUNCTION app.refuse_tenant_key_change();

ALTER TABLE core.tenant_status_changes ENABLE ROW LEVEL SECURITY;
ALTER TABLE core.tenant_status_changes FORCE ROW LEVEL SECURITY;
-- Only the lifecycle functions write.
-- Only callers with HQ in scope (the franchise directors' HQ grants inherit
-- down): franchise staff never see pending terminations, HQ person ids or
-- the confidential reason (PR #47 review S1).
CREATE POLICY t_select ON core.tenant_status_changes FOR SELECT TO app_api
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[])
         AND app.hq_tenant_id() = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY hq_select ON core.tenant_status_changes FOR SELECT TO app_api_hq
  USING ((SELECT app.scope_all()));
CREATE POLICY fn_select ON core.tenant_status_changes FOR SELECT TO fn_core_tenancy
  USING (true);
CREATE POLICY fn_insert ON core.tenant_status_changes FOR INSERT TO fn_core_tenancy
  WITH CHECK (true);
CREATE POLICY fn_update ON core.tenant_status_changes FOR UPDATE TO fn_core_tenancy
  USING (true) WITH CHECK (true);

GRANT SELECT ON core.tenant_status_changes TO app_api_hq;
-- app_api reads every column but the confidential free-text reason (PR #47
-- review round 2); a later permission-checking read may serve it to HQ.
GRANT SELECT (tenant_id, id, from_status, to_status, approval, permission_code, reason_code,
              requested_by, requested_at, expires_at, state, decided_by, decided_at,
              decision_reason_code, applied_at, applied_xid, review_state, reviewed_by,
              reviewed_at, review_reason_code, row_version, updated_at)
  ON core.tenant_status_changes TO app_api;
GRANT SELECT, INSERT ON core.tenant_status_changes TO fn_core_tenancy;
GRANT UPDATE (state, decided_by, decided_at, decision_reason_code, applied_at, applied_xid,
              review_state, reviewed_by, reviewed_at, review_reason_code, row_version, updated_at)
  ON core.tenant_status_changes TO fn_core_tenancy;

-- ---------------------------------------------------------------------------
-- What fn_core_tenancy may write besides
-- ---------------------------------------------------------------------------

-- The status columns of a tenant, nothing else (the tree stays with the
-- tree functions).
GRANT UPDATE (status, row_version, updated_at) ON core.tenants TO fn_core_tenancy;
CREATE POLICY tenants_fn_update ON core.tenants FOR UPDATE TO fn_core_tenancy
  USING (true) WITH CHECK (true);

-- Status history rows of tenants only, on the tenant's own timeline, which
-- franchise staff read: codes only, never the free-text reason (S1).
GRANT INSERT (tenant_id, entity_type, entity_id, from_status, to_status, effective_at,
              reason_code, actor_type, actor_id, correlation_id)
  ON core.status_history TO fn_core_tenancy;
CREATE POLICY status_history_fn_tenancy_insert ON core.status_history FOR INSERT
  TO fn_core_tenancy
  WITH CHECK (entity_type = 'core.tenant' AND entity_id = tenant_id);

-- The lifecycle audit events, on the HQ stream (like the tree events).
CREATE POLICY events_insert_tenancy_status ON audit.events FOR INSERT TO fn_core_tenancy
  WITH CHECK (tenant_id = app.hq_tenant_id()
              AND category = 'admin'
              AND action IN ('core.tenant.status_changed', 'core.tenant.status_change_requested',
                             'core.tenant.status_change_rejected',
                             'core.tenant.suspension_reviewed'));

-- The lifecycle outbox events, on the franchise's own tenant, by the person
-- in the context only.
CREATE POLICY outbox_insert_tenancy_status ON core.outbox FOR INSERT TO fn_core_tenancy
  WITH CHECK (aggregate_type = 'core.tenant'
              AND aggregate_id = tenant_id
              AND actor_type = 'person'
              AND actor_id = app.person_id()
              AND event_type IN ('core.tenant.status_changed', 'core.tenant.activated',
                                 'core.tenant.reinstated', 'core.tenant.suspended',
                                 'core.tenant.status_change_requested',
                                 'core.tenant.status_change_rejected',
                                 'core.tenant.suspension_reviewed'));

-- Also in AUDIT_DETAIL_SCHEMAS (a test compares them).
INSERT INTO audit.detail_schemas (action, schema_version, allowed_keys, json_schema, approved_by,
                                  approved_at)
VALUES
  ('core.tenant.status_changed', 1, ARRAY['change_id', 'from_status', 'to_status'],
   '{"type": "object", "additionalProperties": false,
     "required": ["change_id", "from_status", "to_status"],
     "properties": {
       "change_id": {"type": "string", "format": "uuid"},
       "from_status": {"enum": ["prospect", "applicant", "due_diligence", "approved", "contracted",
                                "onboarding", "active", "suspended", "expired", "terminated",
                                "exited"]},
       "to_status": {"enum": ["prospect", "applicant", "due_diligence", "approved", "contracted",
                              "onboarding", "active", "suspended", "expired", "terminated",
                              "exited"]}}}',
   app.hq_tenant_id(), '2026-12-21T00:00:00Z'),
  ('core.tenant.status_change_requested', 1, ARRAY['change_id', 'from_status', 'to_status'],
   '{"type": "object", "additionalProperties": false,
     "required": ["change_id", "from_status", "to_status"],
     "properties": {
       "change_id": {"type": "string", "format": "uuid"},
       "from_status": {"enum": ["prospect", "applicant", "due_diligence", "approved", "contracted",
                                "onboarding", "active", "suspended", "expired", "terminated",
                                "exited"]},
       "to_status": {"enum": ["prospect", "applicant", "due_diligence", "approved", "contracted",
                              "onboarding", "active", "suspended", "expired", "terminated",
                              "exited"]}}}',
   app.hq_tenant_id(), '2026-12-21T00:00:00Z'),
  ('core.tenant.status_change_rejected', 1, ARRAY['change_id'],
   '{"type": "object", "additionalProperties": false,
     "required": ["change_id"],
     "properties": {
       "change_id": {"type": "string", "format": "uuid"}}}',
   app.hq_tenant_id(), '2026-12-21T00:00:00Z'),
  ('core.tenant.suspension_reviewed', 1, ARRAY['change_id', 'outcome'],
   '{"type": "object", "additionalProperties": false,
     "required": ["change_id", "outcome"],
     "properties": {
       "change_id": {"type": "string", "format": "uuid"},
       "outcome": {"enum": ["upheld", "overturned"]}}}',
   app.hq_tenant_id(), '2026-12-21T00:00:00Z');

-- ---------------------------------------------------------------------------
-- The permission check (owner fn_core_identity)
-- ---------------------------------------------------------------------------

-- True when the person holds the permission on the HQ tenant through a
-- current grant (core.has_permission()). Only fn_core_tenancy may call it;
-- it answers a boolean about one person and one permission.
CREATE FUNCTION core.holds_hq_permission(p_person_id uuid, p_permission_code text)
  RETURNS boolean
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  RETURN p_person_id IS NOT NULL
    AND core.has_permission(p_person_id, app.hq_tenant_id(), p_permission_code);
COMMENT ON FUNCTION core.holds_hq_permission(uuid, text) IS
  'The person holds the permission on the HQ tenant (lifecycle approvals, Milestone 1 task 15).';

-- ---------------------------------------------------------------------------
-- The status wall on core.tenants
-- ---------------------------------------------------------------------------

-- Every status change is an allowed transition backed by an applied change
-- row of this transaction (FMS-08 "invalid transitions are rejected"), for
-- every app and function role (the table owner could disable the trigger).
-- Runs as the updating role.
CREATE FUNCTION core.tenant_status_guard() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF core.tenant_status_approval(OLD.status, NEW.status) IS NULL THEN
    RAISE EXCEPTION 'core.tenant_transition_invalid: the status change is not an allowed transition'
      USING ERRCODE = '22023';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM core.tenant_status_changes c
     WHERE c.tenant_id = NEW.id
       AND c.state = 'applied'
       AND c.applied_xid = pg_catalog.pg_current_xact_id()
       AND c.from_status = OLD.status
       AND c.to_status = NEW.status) THEN
    RAISE EXCEPTION 'core.tenant_status_unrecorded: a status change needs its applied change row'
      USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION core.tenant_status_guard() IS
  'Refuses a tenant status change that is not an allowed, recorded transition (FMS-08).';
REVOKE ALL ON FUNCTION core.tenant_status_guard() FROM PUBLIC;

CREATE TRIGGER tenant_status_guard BEFORE UPDATE OF status ON core.tenants
  FOR EACH ROW WHEN (OLD.status IS DISTINCT FROM NEW.status)
  EXECUTE FUNCTION core.tenant_status_guard();

-- A franchise or master franchise is born `approved` (review S3): the
-- steps before approval live on the franchise application (task 19), and
-- an insert can never skip activation by starting `active`.
CREATE FUNCTION core.tenant_birth_status_guard() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF NEW.status IS DISTINCT FROM 'approved' THEN
    RAISE EXCEPTION 'core.tenant_birth_status: a franchise tenant starts in status approved'
      USING ERRCODE = '22023';
  END IF;
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION core.tenant_birth_status_guard() IS
  'Refuses a franchise or master franchise tenant inserted in any status but approved (FMS-08).';
REVOKE ALL ON FUNCTION core.tenant_birth_status_guard() FROM PUBLIC;

CREATE TRIGGER tenant_birth_status BEFORE INSERT ON core.tenants
  FOR EACH ROW WHEN (NEW.type IN ('franchise', 'master_franchise'))
  EXECUTE FUNCTION core.tenant_birth_status_guard();

-- ---------------------------------------------------------------------------
-- Applying a change (owner fn_core_tenancy; callable only by its owner)
-- ---------------------------------------------------------------------------

-- Writes the status, the history row, the audit event and the outbox
-- events of a change that its caller has marked applied in this
-- transaction, and supersedes every other pending request of the tenant
-- (their from_status no longer holds). The caller holds the tenant row lock.
CREATE FUNCTION core.apply_tenant_status_change(p_tenant_id uuid, p_change_id uuid)
  RETURNS void
  LANGUAGE plpgsql
  VOLATILE
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_change core.tenant_status_changes%ROWTYPE;
  v_me uuid := app.person_id();
BEGIN
  SELECT * INTO v_change FROM core.tenant_status_changes c
   WHERE c.tenant_id = p_tenant_id AND c.id = p_change_id;
  IF NOT FOUND OR v_change.state <> 'applied'
     OR v_change.applied_xid <> pg_catalog.pg_current_xact_id() THEN
    RAISE EXCEPTION 'core.tenant_status_unrecorded: the change is not applied in this transaction'
      USING ERRCODE = '42501';
  END IF;

  UPDATE core.tenants t
     SET status = v_change.to_status, row_version = t.row_version + 1, updated_at = pg_catalog.now()
   WHERE t.id = p_tenant_id AND t.status = v_change.from_status;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'core.tenant_change_stale: the tenant is no longer in the change''s from status'
      USING ERRCODE = '55000';
  END IF;

  UPDATE core.tenant_status_changes c
     SET state = 'superseded', decided_at = pg_catalog.now(), row_version = c.row_version + 1,
         updated_at = pg_catalog.now()
   WHERE c.tenant_id = p_tenant_id AND c.state = 'pending' AND c.id <> p_change_id;

  INSERT INTO core.status_history (tenant_id, entity_type, entity_id, from_status, to_status,
                                   effective_at, reason_code, actor_type, actor_id)
  VALUES (p_tenant_id, 'core.tenant', p_tenant_id, v_change.from_status, v_change.to_status,
          pg_catalog.now(), v_change.reason_code, 'person', v_me);

  -- Canonical details (RFC 8785: sorted keys, no spaces): a UUID and two codes.
  INSERT INTO audit.events (tenant_id, occurred_at, schema_version, category, action, outcome,
                            reason_code, actor_type, actor_id, target_type, target_id,
                            target_tenant_id, details)
  VALUES (app.hq_tenant_id(), pg_catalog.now(), 1, 'admin', 'core.tenant.status_changed',
          'success', v_change.reason_code, 'person', v_me, 'core.tenant', p_tenant_id,
          p_tenant_id,
          pg_catalog.convert_to('{"change_id":"' || p_change_id::text
                                || '","from_status":"' || v_change.from_status
                                || '","to_status":"' || v_change.to_status || '"}', 'UTF8'));

  INSERT INTO core.outbox (tenant_id, actor_type, actor_id, event_type, schema_version,
                           aggregate_type, aggregate_id, payload)
  VALUES (p_tenant_id, 'person', v_me, 'core.tenant.status_changed', 1, 'core.tenant', p_tenant_id,
          pg_catalog.jsonb_build_object('tenant_id', p_tenant_id, 'change_id', p_change_id,
                                        'from_status', v_change.from_status,
                                        'to_status', v_change.to_status,
                                        'reason_code', v_change.reason_code));
  IF v_change.to_status = 'active' AND v_change.from_status = 'onboarding' THEN
    INSERT INTO core.outbox (tenant_id, actor_type, actor_id, event_type, schema_version,
                             aggregate_type, aggregate_id, payload)
    VALUES (p_tenant_id, 'person', v_me, 'core.tenant.activated', 1, 'core.tenant', p_tenant_id,
            pg_catalog.jsonb_build_object('tenant_id', p_tenant_id, 'change_id', p_change_id));
  ELSIF v_change.to_status = 'active' THEN
    INSERT INTO core.outbox (tenant_id, actor_type, actor_id, event_type, schema_version,
                             aggregate_type, aggregate_id, payload)
    VALUES (p_tenant_id, 'person', v_me, 'core.tenant.reinstated', 1, 'core.tenant', p_tenant_id,
            pg_catalog.jsonb_build_object('tenant_id', p_tenant_id, 'change_id', p_change_id));
  ELSIF v_change.to_status = 'suspended' THEN
    INSERT INTO core.outbox (tenant_id, actor_type, actor_id, event_type, schema_version,
                             aggregate_type, aggregate_id, payload)
    VALUES (p_tenant_id, 'person', v_me, 'core.tenant.suspended', 1, 'core.tenant', p_tenant_id,
            pg_catalog.jsonb_build_object('tenant_id', p_tenant_id, 'change_id', p_change_id,
                                          'reason_code', v_change.reason_code));
  END IF;
END
$fn$;
COMMENT ON FUNCTION core.apply_tenant_status_change(uuid, uuid) IS
  'Writes status, history, audit and outbox for a change applied in this transaction (owner only).';

-- The tenant a lifecycle function acts on, locked, after the scope and type
-- checks. Out of scope and missing look the same (threat model PG-8).
CREATE FUNCTION core.lock_lifecycle_tenant(p_tenant_id uuid) RETURNS core.tenants
  LANGUAGE plpgsql
  VOLATILE
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_tenant core.tenants%ROWTYPE;
BEGIN
  IF p_tenant_id IS NULL OR NOT (p_tenant_id = ANY (app.tenant_ids()) OR app.scope_all()) THEN
    RAISE EXCEPTION 'core.tenant_out_of_scope: the tenant is not in the caller''s scope'
      USING ERRCODE = '42501';
  END IF;
  SELECT * INTO v_tenant FROM core.tenants t WHERE t.id = p_tenant_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'core.tenant_out_of_scope: the tenant is not in the caller''s scope'
      USING ERRCODE = '42501';
  END IF;
  IF v_tenant.type NOT IN ('franchise', 'master_franchise') THEN
    RAISE EXCEPTION 'core.tenant_not_lifecycle: only franchise tenants follow the lifecycle'
      USING ERRCODE = '22023';
  END IF;
  RETURN v_tenant;
END
$fn$;
COMMENT ON FUNCTION core.lock_lifecycle_tenant(uuid) IS
  'Scope and type check, then the row lock of a franchise tenant (owner only).';

-- ---------------------------------------------------------------------------
-- The lifecycle entry points (owner fn_core_tenancy; app_api, app_api_hq)
-- ---------------------------------------------------------------------------

-- Asks for one FMS-08 transition as the caller (app.person_id()). Applies
-- `single` and `single_reviewed` transitions at once; stores a two-person
-- transition as a pending request. Returns the change id. A repeat by the
-- same requester of the same pending request returns it again (safe retry).
CREATE FUNCTION core.set_tenant_status(p_tenant_id uuid, p_status text, p_reason_code text,
                                       p_reason text)
  RETURNS uuid
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_me uuid := app.person_id();
  v_tenant core.tenants%ROWTYPE;
  v_approval text;
  v_permission text;
  v_id uuid;
BEGIN
  IF v_me IS NULL THEN
    RAISE EXCEPTION 'core.permission_denied: a signed-in person is required' USING ERRCODE = '42501';
  END IF;
  IF p_reason_code IS NULL OR p_reason_code !~ '^[a-z][a-z0-9_]{0,63}$'
     OR (p_reason IS NOT NULL
         AND (pg_catalog.char_length(p_reason) NOT BETWEEN 1 AND 1000 OR p_reason ~ '[[:cntrl:]]')) THEN
    RAISE EXCEPTION 'core.reason_invalid: a reason code is required' USING ERRCODE = '22023';
  END IF;
  v_tenant := core.lock_lifecycle_tenant(p_tenant_id);

  v_approval := core.tenant_status_approval(v_tenant.status, p_status);
  IF v_approval IS NULL THEN
    RAISE EXCEPTION 'core.tenant_transition_invalid: the status change is not an allowed transition'
      USING ERRCODE = '22023';
  END IF;
  v_permission := core.tenant_status_permission(v_tenant.status, p_status);
  IF NOT core.holds_hq_permission(v_me, v_permission) THEN
    RAISE EXCEPTION 'core.permission_denied: the caller may not make this change'
      USING ERRCODE = '42501';
  END IF;

  -- A lapsed request blocks nobody; the time after the lock wait (review N1).
  UPDATE core.tenant_status_changes c
     SET state = 'expired', decided_at = pg_catalog.now(), row_version = c.row_version + 1,
         updated_at = pg_catalog.now()
   WHERE c.tenant_id = p_tenant_id AND c.state = 'pending'
     AND c.expires_at <= pg_catalog.clock_timestamp();

  IF v_approval = 'two_person' THEN
    SELECT c.id INTO v_id FROM core.tenant_status_changes c
     WHERE c.tenant_id = p_tenant_id AND c.state = 'pending' AND c.requested_by = v_me
       AND c.from_status = v_tenant.status AND c.to_status = p_status
       AND c.reason_code = p_reason_code;
    IF FOUND THEN
      RETURN v_id;
    END IF;
    IF EXISTS (SELECT 1 FROM core.tenant_status_changes c
                WHERE c.tenant_id = p_tenant_id AND c.state = 'pending') THEN
      RAISE EXCEPTION 'core.tenant_change_pending: another change of this tenant waits for approval'
        USING ERRCODE = '55000';
    END IF;
    INSERT INTO core.tenant_status_changes (tenant_id, from_status, to_status, approval,
                                            permission_code, reason_code, reason, requested_by,
                                            expires_at, state)
    VALUES (p_tenant_id, v_tenant.status, p_status, v_approval, v_permission, p_reason_code,
            p_reason, v_me, pg_catalog.now() + interval '7 days', 'pending')
    RETURNING id INTO v_id;
    INSERT INTO audit.events (tenant_id, occurred_at, schema_version, category, action, outcome,
                              reason_code, actor_type, actor_id, target_type, target_id,
                              target_tenant_id, details)
    VALUES (app.hq_tenant_id(), pg_catalog.now(), 1, 'admin',
            'core.tenant.status_change_requested', 'success', p_reason_code, 'person', v_me,
            'core.tenant', p_tenant_id, p_tenant_id,
            pg_catalog.convert_to('{"change_id":"' || v_id::text
                                  || '","from_status":"' || v_tenant.status
                                  || '","to_status":"' || p_status || '"}', 'UTF8'));
    INSERT INTO core.outbox (tenant_id, actor_type, actor_id, event_type, schema_version,
                             aggregate_type, aggregate_id, payload)
    VALUES (p_tenant_id, 'person', v_me, 'core.tenant.status_change_requested', 1, 'core.tenant',
            p_tenant_id,
            pg_catalog.jsonb_build_object('tenant_id', p_tenant_id, 'change_id', v_id,
                                          'to_status', p_status));
    RETURN v_id;
  END IF;

  INSERT INTO core.tenant_status_changes (tenant_id, from_status, to_status, approval,
                                          permission_code, reason_code, reason, requested_by,
                                          state, applied_at, applied_xid, review_state)
  VALUES (p_tenant_id, v_tenant.status, p_status, v_approval, v_permission, p_reason_code,
          p_reason, v_me, 'applied', pg_catalog.now(), pg_catalog.pg_current_xact_id(),
          CASE WHEN v_approval = 'single_reviewed' THEN 'pending' END)
  RETURNING id INTO v_id;
  PERFORM core.apply_tenant_status_change(p_tenant_id, v_id);
  RETURN v_id;
END
$fn$;
COMMENT ON FUNCTION core.set_tenant_status(uuid, text, text, text) IS
  'The only way to change a franchise status (FMS-08): allowed transition, reason code, approval rules.';

-- The tenant of a change, for the decision functions (they lock the tenant
-- row before the change row, in the same order as set_tenant_status()).
CREATE FUNCTION core.lifecycle_change_tenant(p_change_id uuid) RETURNS uuid
  LANGUAGE sql
  STABLE
  SET search_path = pg_catalog, pg_temp
  RETURN (SELECT c.tenant_id FROM core.tenant_status_changes c WHERE c.id = p_change_id);
COMMENT ON FUNCTION core.lifecycle_change_tenant(uuid) IS
  'The tenant of a lifecycle change (owner only).';

-- Applies a pending two-person request as its second person.
CREATE FUNCTION core.approve_tenant_status_change(p_change_id uuid) RETURNS uuid
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_me uuid := app.person_id();
  v_tenant core.tenants%ROWTYPE;
  v_change core.tenant_status_changes%ROWTYPE;
BEGIN
  IF v_me IS NULL THEN
    RAISE EXCEPTION 'core.permission_denied: a signed-in person is required' USING ERRCODE = '42501';
  END IF;
  v_tenant := core.lock_lifecycle_tenant(core.lifecycle_change_tenant(p_change_id));
  SELECT * INTO v_change FROM core.tenant_status_changes c
   WHERE c.tenant_id = v_tenant.id AND c.id = p_change_id FOR UPDATE;
  IF v_change.state <> 'pending' THEN
    RAISE EXCEPTION 'core.tenant_change_not_pending: the change is not waiting for approval'
      USING ERRCODE = '55000';
  END IF;
  -- The time after the lock wait, not the transaction start (review N1).
  IF v_change.expires_at <= pg_catalog.clock_timestamp() THEN
    RAISE EXCEPTION 'core.tenant_change_expired: the request has lapsed' USING ERRCODE = '55000';
  END IF;
  IF v_change.requested_by = v_me THEN
    RAISE EXCEPTION 'core.tenant_change_same_person: the requester cannot approve their own request'
      USING ERRCODE = '42501';
  END IF;
  IF NOT core.holds_hq_permission(v_me, v_change.permission_code) THEN
    RAISE EXCEPTION 'core.permission_denied: the caller may not approve this change'
      USING ERRCODE = '42501';
  END IF;
  -- The request still needs its requester's authority (an offboarded or
  -- removed requester's request cannot be completed by one person).
  IF NOT core.holds_hq_permission(v_change.requested_by, v_change.permission_code) THEN
    RAISE EXCEPTION 'core.tenant_change_requester_inactive: the requester no longer holds the permission'
      USING ERRCODE = '55000';
  END IF;
  UPDATE core.tenant_status_changes c
     SET state = 'applied', decided_by = v_me, decided_at = pg_catalog.now(),
         applied_at = pg_catalog.now(), applied_xid = pg_catalog.pg_current_xact_id(),
         row_version = c.row_version + 1, updated_at = pg_catalog.now()
   WHERE c.tenant_id = v_tenant.id AND c.id = p_change_id;
  PERFORM core.apply_tenant_status_change(v_tenant.id, p_change_id);
  RETURN p_change_id;
END
$fn$;
COMMENT ON FUNCTION core.approve_tenant_status_change(uuid) IS
  'Second-person approval of a pending lifecycle change (Decision 9).';

-- Closes a pending request without applying it; the requester may withdraw.
CREATE FUNCTION core.reject_tenant_status_change(p_change_id uuid, p_reason_code text) RETURNS uuid
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_me uuid := app.person_id();
  v_tenant core.tenants%ROWTYPE;
  v_change core.tenant_status_changes%ROWTYPE;
BEGIN
  IF v_me IS NULL THEN
    RAISE EXCEPTION 'core.permission_denied: a signed-in person is required' USING ERRCODE = '42501';
  END IF;
  IF p_reason_code IS NULL OR p_reason_code !~ '^[a-z][a-z0-9_]{0,63}$' THEN
    RAISE EXCEPTION 'core.reason_invalid: a reason code is required' USING ERRCODE = '22023';
  END IF;
  v_tenant := core.lock_lifecycle_tenant(core.lifecycle_change_tenant(p_change_id));
  SELECT * INTO v_change FROM core.tenant_status_changes c
   WHERE c.tenant_id = v_tenant.id AND c.id = p_change_id FOR UPDATE;
  IF v_change.state <> 'pending' THEN
    RAISE EXCEPTION 'core.tenant_change_not_pending: the change is not waiting for approval'
      USING ERRCODE = '55000';
  END IF;
  IF NOT core.holds_hq_permission(v_me, v_change.permission_code) THEN
    RAISE EXCEPTION 'core.permission_denied: the caller may not decide this change'
      USING ERRCODE = '42501';
  END IF;
  UPDATE core.tenant_status_changes c
     SET state = 'rejected', decided_by = v_me, decided_at = pg_catalog.now(),
         decision_reason_code = p_reason_code, row_version = c.row_version + 1,
         updated_at = pg_catalog.now()
   WHERE c.tenant_id = v_tenant.id AND c.id = p_change_id;
  INSERT INTO audit.events (tenant_id, occurred_at, schema_version, category, action, outcome,
                            reason_code, actor_type, actor_id, target_type, target_id,
                            target_tenant_id, details)
  VALUES (app.hq_tenant_id(), pg_catalog.now(), 1, 'admin', 'core.tenant.status_change_rejected',
          'success', p_reason_code, 'person', v_me, 'core.tenant', v_tenant.id, v_tenant.id,
          pg_catalog.convert_to('{"change_id":"' || p_change_id::text || '"}', 'UTF8'));
  INSERT INTO core.outbox (tenant_id, actor_type, actor_id, event_type, schema_version,
                           aggregate_type, aggregate_id, payload)
  VALUES (v_tenant.id, 'person', v_me, 'core.tenant.status_change_rejected', 1, 'core.tenant',
          v_tenant.id,
          pg_catalog.jsonb_build_object('tenant_id', v_tenant.id, 'change_id', p_change_id,
                                        'reason_code', p_reason_code));
  RETURN p_change_id;
END
$fn$;
COMMENT ON FUNCTION core.reject_tenant_status_change(uuid, text) IS
  'Closes a pending lifecycle change without applying it (Decision 9).';

-- The review that follows a suspension (Decision 12).
CREATE FUNCTION core.review_tenant_suspension(p_change_id uuid, p_outcome text,
                                              p_reason_code text)
  RETURNS uuid
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_me uuid := app.person_id();
  v_tenant core.tenants%ROWTYPE;
  v_change core.tenant_status_changes%ROWTYPE;
BEGIN
  IF v_me IS NULL THEN
    RAISE EXCEPTION 'core.permission_denied: a signed-in person is required' USING ERRCODE = '42501';
  END IF;
  IF p_reason_code IS NULL OR p_reason_code !~ '^[a-z][a-z0-9_]{0,63}$' THEN
    RAISE EXCEPTION 'core.reason_invalid: a reason code is required' USING ERRCODE = '22023';
  END IF;
  IF p_outcome IS NULL OR p_outcome NOT IN ('upheld', 'overturned') THEN
    RAISE EXCEPTION 'core.review_outcome_invalid: the outcome is upheld or overturned'
      USING ERRCODE = '22023';
  END IF;
  v_tenant := core.lock_lifecycle_tenant(core.lifecycle_change_tenant(p_change_id));
  SELECT * INTO v_change FROM core.tenant_status_changes c
   WHERE c.tenant_id = v_tenant.id AND c.id = p_change_id FOR UPDATE;
  IF v_change.approval <> 'single_reviewed' OR v_change.review_state <> 'pending' THEN
    RAISE EXCEPTION 'core.tenant_review_not_pending: the change has no pending review'
      USING ERRCODE = '55000';
  END IF;
  IF v_change.requested_by = v_me THEN
    RAISE EXCEPTION 'core.tenant_review_same_person: the suspender cannot review their own suspension'
      USING ERRCODE = '42501';
  END IF;
  IF NOT core.holds_hq_permission(v_me, v_change.permission_code) THEN
    RAISE EXCEPTION 'core.permission_denied: the caller may not review this suspension'
      USING ERRCODE = '42501';
  END IF;
  UPDATE core.tenant_status_changes c
     SET review_state = p_outcome, reviewed_by = v_me, reviewed_at = pg_catalog.now(),
         review_reason_code = p_reason_code, row_version = c.row_version + 1,
         updated_at = pg_catalog.now()
   WHERE c.tenant_id = v_tenant.id AND c.id = p_change_id;
  INSERT INTO audit.events (tenant_id, occurred_at, schema_version, category, action, outcome,
                            reason_code, actor_type, actor_id, target_type, target_id,
                            target_tenant_id, details)
  VALUES (app.hq_tenant_id(), pg_catalog.now(), 1, 'admin', 'core.tenant.suspension_reviewed',
          'success', p_reason_code, 'person', v_me, 'core.tenant', v_tenant.id, v_tenant.id,
          pg_catalog.convert_to('{"change_id":"' || p_change_id::text
                                || '","outcome":"' || p_outcome || '"}', 'UTF8'));
  INSERT INTO core.outbox (tenant_id, actor_type, actor_id, event_type, schema_version,
                           aggregate_type, aggregate_id, payload)
  VALUES (v_tenant.id, 'person', v_me, 'core.tenant.suspension_reviewed', 1, 'core.tenant',
          v_tenant.id,
          pg_catalog.jsonb_build_object('tenant_id', v_tenant.id, 'change_id', p_change_id,
                                        'outcome', p_outcome));
  RETURN p_change_id;
END
$fn$;
COMMENT ON FUNCTION core.review_tenant_suspension(uuid, text, text) IS
  'Second HQ approver reviews a suspension after the fact (Decision 12).';

-- ---------------------------------------------------------------------------
-- The read admissions and SIS call (owner fn_core_tenancy)
-- ---------------------------------------------------------------------------

-- Why the tenant may not recruit (new leads, applications, offers) or enrol
-- (new program or course enrollments) now, or NULL when it may. The tenant
-- itself and every franchise or master franchise above it must be active (a
-- centre under a suspended franchise, a franchise under a suspended master
-- franchise; review S2); the worst code wins: ended, then suspended, then
-- not live. Existing students are never checked against it (FMS-08, REG-06,
-- FINF-07). Not limited to the caller's scope: an applicant applies to a
-- franchise they are not a member of, and the answer is a code only. Task 21
-- shows public callers one generic "not accepting applications" message,
-- never the separate codes (review N3).
CREATE FUNCTION core.tenant_lifecycle_refusal(p_tenant_id uuid, p_activity text) RETURNS text
  LANGUAGE plpgsql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_rank integer;
BEGIN
  IF p_activity IS NULL OR p_activity NOT IN ('recruit', 'enrol') THEN
    RAISE EXCEPTION 'core.activity_invalid: the activity is recruit or enrol' USING ERRCODE = '22023';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM core.tenants t WHERE t.id = p_tenant_id) THEN
    RETURN 'core.tenant_not_found';
  END IF;
  -- 0 allowed, 1 not live, 2 suspended, 3 ended; depth 0 is the tenant.
  SELECT pg_catalog.max(CASE
           WHEN t.status = 'active' THEN 0
           WHEN t.status = 'suspended' THEN 2
           WHEN t.status IN ('expired', 'terminated', 'exited') THEN 3
           ELSE 1
         END)
    INTO v_rank
    FROM core.tenant_closure c
    JOIN core.tenants t ON t.id = c.ancestor_id
   WHERE c.descendant_id = p_tenant_id
     AND (c.depth = 0 OR t.type IN ('franchise', 'master_franchise'));
  RETURN CASE COALESCE(v_rank, 1)
    WHEN 0 THEN NULL
    WHEN 2 THEN 'core.tenant_suspended'
    WHEN 3 THEN 'core.tenant_ended'
    ELSE 'core.tenant_not_live'
  END;
END
$fn$;
COMMENT ON FUNCTION core.tenant_lifecycle_refusal(uuid, text) IS
  'Why a tenant may not recruit or enrol now, NULL when it may (FMS-07, FMS-08).';

-- ---------------------------------------------------------------------------
-- Privileges and owners. Privileges first: the ACL moves with the ownership.
-- ---------------------------------------------------------------------------

REVOKE ALL ON FUNCTION
  core.tenant_status_approval(text, text),
  core.tenant_status_permission(text, text),
  core.holds_hq_permission(uuid, text),
  core.apply_tenant_status_change(uuid, uuid),
  core.lock_lifecycle_tenant(uuid),
  core.lifecycle_change_tenant(uuid),
  core.set_tenant_status(uuid, text, text, text),
  core.approve_tenant_status_change(uuid),
  core.reject_tenant_status_change(uuid, text),
  core.review_tenant_suspension(uuid, text, text),
  core.tenant_lifecycle_refusal(uuid, text)
  FROM PUBLIC;
-- The table checks call the transition functions as the inserting role.
GRANT EXECUTE ON FUNCTION core.tenant_status_approval(text, text),
  core.tenant_status_permission(text, text)
  TO fn_core_tenancy;
GRANT EXECUTE ON FUNCTION core.holds_hq_permission(uuid, text) TO fn_core_tenancy;
-- The franchise director acts in their own scope on app_api; all-tenant
-- callers on app_api_hq (decision log 2026-12-21).
GRANT EXECUTE ON FUNCTION
  core.set_tenant_status(uuid, text, text, text),
  core.approve_tenant_status_change(uuid),
  core.reject_tenant_status_change(uuid, text),
  core.review_tenant_suspension(uuid, text, text)
  TO app_api, app_api_hq;
GRANT EXECUTE ON FUNCTION core.tenant_lifecycle_refusal(uuid, text)
  TO app_api, app_api_hq, app_worker;

GRANT CREATE ON SCHEMA core TO fn_core_tenancy, fn_core_identity;
ALTER FUNCTION core.holds_hq_permission(uuid, text) OWNER TO fn_core_identity;
ALTER FUNCTION core.apply_tenant_status_change(uuid, uuid) OWNER TO fn_core_tenancy;
ALTER FUNCTION core.lock_lifecycle_tenant(uuid) OWNER TO fn_core_tenancy;
ALTER FUNCTION core.lifecycle_change_tenant(uuid) OWNER TO fn_core_tenancy;
ALTER FUNCTION core.set_tenant_status(uuid, text, text, text) OWNER TO fn_core_tenancy;
ALTER FUNCTION core.approve_tenant_status_change(uuid) OWNER TO fn_core_tenancy;
ALTER FUNCTION core.reject_tenant_status_change(uuid, text) OWNER TO fn_core_tenancy;
ALTER FUNCTION core.review_tenant_suspension(uuid, text, text) OWNER TO fn_core_tenancy;
ALTER FUNCTION core.tenant_lifecycle_refusal(uuid, text) OWNER TO fn_core_tenancy;
REVOKE CREATE ON SCHEMA core FROM fn_core_tenancy, fn_core_identity;
