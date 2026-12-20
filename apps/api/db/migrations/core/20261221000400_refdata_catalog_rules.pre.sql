-- Role-catalog rules for the reference-data sync (database design D2, D3,
-- D16, D23; data model 2.2, 4.4; FMS-09; Milestone 1 task 1, Decisions 9
-- and 12 of docs/milestones/m1-pilot.md).
--
-- 1. core.roles.grant_needs_second_approver: a grant of such a role becomes
--    approved only with a second approver who is neither the requester nor
--    the first approver (owner decision 2026-12-19: franchise_director). It
--    applies to privileged roles only.
-- 2. core.role_grants_catalog_guard(): the rule above, for every writer of
--    core.role_grants (the grant functions and the bootstrap runbook). It
--    also takes over the rule of the constraint
--    second_approver_only_break_glass (a second approver only where one is
--    needed), which the post-deploy file 20261221001000 drops: until then the
--    constraint refuses every approval of such a role, which fails closed.
--    And it repeats, as a wall behind core.request_role_grant(), that a
--    role's level matches the tenant type: an HQ-only role (for example
--    franchise_director, due_diligence_reviewer, admissions_officer) is never
--    granted on a franchise tenant, whoever writes the row.
-- 3. The immutable-row guard (app.refuse_refdata_change()) on core.roles and
--    core.permissions: codes, levels and object scopes never change (grants
--    were checked against them); a role is retired, never deleted.
-- 4. core.refdata_sync_runs and core.record_refdata_run(): one row and one
--    audit event per apply, written by a definer function owned by the
--    NOLOGIN fn_core_refdata, so app_refdata_sync keeps writing kind R
--    tables only (D2).
--
-- migration-safety: allow GRANT, SECURITY_DEFINER, OWNER_TO, AUDIT_SCHEMA -- reason: the run-record function is a definer owned by the NOLOGIN fn_core_refdata (D3) that writes its own audit event on the HQ stream; it gets the audit writer column grants and an insert policy limited to its two actions

ALTER TABLE core.roles ADD COLUMN grant_needs_second_approver boolean NOT NULL DEFAULT false;
COMMENT ON COLUMN core.roles.grant_needs_second_approver IS 'class=internal';
-- Validated in the post-deploy file 20261221001000 (D20).
ALTER TABLE core.roles ADD CONSTRAINT roles_second_approver_privileged
  CHECK (NOT grant_needs_second_approver OR is_privileged) NOT VALID;

-- ---------------------------------------------------------------------------
-- Two approvers for roles that need them (owner decision 2026-12-19)
-- ---------------------------------------------------------------------------

-- Invoker rights: every writer of core.role_grants (fn_core_grants inside
-- the grant functions, the bootstrap runbook as fn_core_grants) reads the
-- catalog (kind R, no RLS), a tenant's type, memberships and grants
-- (fn_core_grants holds the grants and policies, 20261219001300 and
-- 20261219001400); any other writer lacks them and fails closed. The role-grant guard already
-- refuses a second approver who is the grantee, and keeps the field
-- write-once.
CREATE FUNCTION core.role_grants_catalog_guard() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_needs_second boolean;
  v_level text;
  v_tenant_type text;
BEGIN
  SELECT r.grant_needs_second_approver, r.scope_level INTO v_needs_second, v_level
    FROM core.roles r
   WHERE r.id = NEW.role_id;
  IF v_needs_second IS NULL THEN
    RAISE EXCEPTION 'core.grant_target_missing: membership or role not found'
      USING ERRCODE = '42501';
  END IF;
  IF TG_OP = 'INSERT' THEN
    -- The same rule as core.request_role_grant() (task 12): self roles are
    -- never granted; a franchise role also fits a master franchise.
    SELECT t.type INTO v_tenant_type FROM core.tenants t WHERE t.id = NEW.tenant_id;
    -- Fail closed when the tenant cannot be read (fix round 1, N5).
    IF v_tenant_type IS NULL THEN
      RAISE EXCEPTION 'core.grant_tenant_missing: the grant''s tenant could not be read'
        USING ERRCODE = '42501';
    END IF;
    IF v_level = 'self'
       OR NOT (v_level = v_tenant_type
               OR (v_level = 'franchise' AND v_tenant_type = 'master_franchise')) THEN
      RAISE EXCEPTION 'core.role_scope_mismatch: the role does not apply to this tenant type'
        USING ERRCODE = '22023';
    END IF;
  END IF;
  IF v_needs_second AND NEW.status = 'approved'
     AND (TG_OP = 'INSERT' OR OLD.status IS DISTINCT FROM 'approved')
     AND (NEW.second_approver_id IS NULL
          OR NEW.second_approver_id IS NOT DISTINCT FROM NEW.approved_by
          OR NEW.second_approver_id IS NOT DISTINCT FROM NEW.requested_by) THEN
    RAISE EXCEPTION 'core.grant_needs_second_approver: this role needs a second approver who is neither the requester nor the first approver'
      USING ERRCODE = '42501';
  END IF;
  -- The second approver is an HQ person with authority (fix round 1, D3):
  -- an active HQ membership with a current, approved, unrevoked grant of an
  -- active HQ privileged role, and no role in conflict with the role being
  -- granted (so, for example, a franchise admin never co-approves a
  -- franchise director).
  IF v_needs_second AND NEW.status = 'approved'
     AND (TG_OP = 'INSERT' OR OLD.status IS DISTINCT FROM 'approved') THEN
    IF NOT EXISTS (
      SELECT 1
        FROM core.memberships m
        JOIN core.role_grants g ON g.tenant_id = m.tenant_id AND g.membership_id = m.id
        JOIN core.roles r ON r.id = g.role_id
       WHERE m.person_id = NEW.second_approver_id
         AND m.tenant_id = app.hq_tenant_id()
         AND m.status = 'active'
         AND m.valid_from <= pg_catalog.now()
         AND (m.valid_to IS NULL OR m.valid_to > pg_catalog.now())
         AND g.status = 'approved' AND g.revoked_at IS NULL
         AND g.valid_from <= pg_catalog.now()
         AND (g.valid_to IS NULL OR g.valid_to > pg_catalog.now())
         AND r.scope_level = 'hq' AND r.is_privileged AND r.status = 'active') THEN
      RAISE EXCEPTION 'core.grant_second_approver_not_authorized: the second approver needs a current HQ privileged grant'
        USING ERRCODE = '42501';
    END IF;
    IF EXISTS (
      SELECT 1
        FROM core.memberships m
        JOIN core.role_grants g ON g.tenant_id = m.tenant_id AND g.membership_id = m.id
        JOIN core.role_conflicts c
          ON c.role_a_id = LEAST(g.role_id, NEW.role_id)
         AND c.role_b_id = GREATEST(g.role_id, NEW.role_id)
       WHERE m.person_id = NEW.second_approver_id
         AND g.status = 'approved' AND g.revoked_at IS NULL
         AND (g.valid_to IS NULL OR g.valid_to > pg_catalog.now())) THEN
      RAISE EXCEPTION 'core.grant_second_approver_conflict: the second approver holds a role in conflict with the role being granted'
        USING ERRCODE = '42501';
    END IF;
  END IF;
  IF NEW.second_approver_id IS NOT NULL AND NEW.kind <> 'break_glass' AND NOT v_needs_second THEN
    RAISE EXCEPTION 'core.grant_second_approver_unexpected: only break-glass grants and roles that need two approvers have a second approver'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION core.role_grants_catalog_guard() IS
  'Role level matches the tenant type; roles with grant_needs_second_approver need two distinct approvers (owner decision 2026-12-19, task 1).';
-- A trigger function: triggers run it without an EXECUTE check.
REVOKE ALL ON FUNCTION core.role_grants_catalog_guard() FROM PUBLIC;

CREATE TRIGGER role_grants_catalog_guard BEFORE INSERT OR UPDATE ON core.role_grants
  FOR EACH ROW EXECUTE FUNCTION core.role_grants_catalog_guard();

-- ---------------------------------------------------------------------------
-- Immutable catalog keys (D16, D23)
-- ---------------------------------------------------------------------------

-- A role's code, level and object scope were checked when its grants were
-- requested, so they never change: a different level is a new role. Flags,
-- names and the status (retired, or active again) may change; the catalog
-- trigger of 20261219002600 re-syncs the holders.
CREATE TRIGGER refdata_immutable BEFORE UPDATE OR DELETE ON core.roles
  FOR EACH ROW EXECUTE FUNCTION app.refuse_refdata_change(
    'name', 'description', 'inherits_down', 'allows_global_scope', 'requires_mfa',
    'is_privileged', 'requires_approval', 'grant_needs_second_approver', 'max_grant_days',
    'status');
CREATE TRIGGER refdata_immutable BEFORE UPDATE OR DELETE ON core.permissions
  FOR EACH ROW EXECUTE FUNCTION app.refuse_refdata_change('description', 'is_sensitive');

-- No TRUNCATE either (fix round 1, N6).
CREATE TRIGGER refdata_no_truncate BEFORE TRUNCATE ON core.roles
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_refdata_change();
CREATE TRIGGER refdata_no_truncate BEFORE TRUNCATE ON core.permissions
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_refdata_change();

-- ---------------------------------------------------------------------------
-- Run records (kind G): one per apply of the reference-data files
-- ---------------------------------------------------------------------------

CREATE TABLE core.refdata_sync_runs (
  id uuid PRIMARY KEY DEFAULT app.uuidv7(),
  -- SHA-256 (hex) of the canonical content of every file applied.
  checksum text NOT NULL CONSTRAINT refdata_sync_runs_checksum_format CHECK (checksum ~ '^[0-9a-f]{64}$'),
  status text NOT NULL CONSTRAINT refdata_sync_runs_status_known CHECK (status IN ('applied', 'failed')),
  inserted bigint NOT NULL CONSTRAINT refdata_sync_runs_inserted_range CHECK (inserted >= 0),
  updated bigint NOT NULL CONSTRAINT refdata_sync_runs_updated_range CHECK (updated >= 0),
  deleted bigint NOT NULL CONSTRAINT refdata_sync_runs_deleted_range CHECK (deleted >= 0),
  -- True when the fake test rows of refdata/fixtures/ were applied too
  -- (development and test only, fix round 2, R2-S2).
  includes_fixtures boolean NOT NULL,
  started_at timestamptz NOT NULL,
  finished_at timestamptz NOT NULL DEFAULT now(),
  -- started_at comes from the tool's clock and finished_at from the
  -- database's, so no order between them is enforced.
  created_at timestamptz NOT NULL DEFAULT now()
);
COMMENT ON TABLE core.refdata_sync_runs IS
  'One row per reference-data apply (task 1, D23): the checksum of the files and the change counts.';
COMMENT ON COLUMN core.refdata_sync_runs.id IS 'class=internal';
COMMENT ON COLUMN core.refdata_sync_runs.checksum IS 'class=internal';
COMMENT ON COLUMN core.refdata_sync_runs.status IS 'class=internal';
COMMENT ON COLUMN core.refdata_sync_runs.inserted IS 'class=internal';
COMMENT ON COLUMN core.refdata_sync_runs.updated IS 'class=internal';
COMMENT ON COLUMN core.refdata_sync_runs.deleted IS 'class=internal';
COMMENT ON COLUMN core.refdata_sync_runs.includes_fixtures IS 'class=internal';
COMMENT ON COLUMN core.refdata_sync_runs.started_at IS 'class=internal';
COMMENT ON COLUMN core.refdata_sync_runs.finished_at IS 'class=internal';
COMMENT ON COLUMN core.refdata_sync_runs.created_at IS 'class=internal';
-- Run records are history (AGENTS.md section 4): append-only.
CREATE TRIGGER append_only_row BEFORE UPDATE OR DELETE ON core.refdata_sync_runs
  FOR EACH ROW EXECUTE FUNCTION app.refuse_append_only_change();
CREATE TRIGGER append_only_truncate BEFORE TRUNCATE ON core.refdata_sync_runs
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();

-- Records one run and its audit event on the HQ stream, as `system` (the
-- sync is a deploy step, not a person). Codes and counts only.
CREATE FUNCTION core.record_refdata_run(
  p_checksum text,
  p_status text,
  p_inserted bigint,
  p_updated bigint,
  p_deleted bigint,
  p_started_at timestamptz,
  p_includes_fixtures boolean
) RETURNS uuid
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_id uuid := app.uuidv7();
BEGIN
  INSERT INTO core.refdata_sync_runs (id, checksum, status, inserted, updated, deleted, started_at,
                                      includes_fixtures)
  VALUES (v_id, p_checksum, p_status, p_inserted, p_updated, p_deleted, p_started_at,
          p_includes_fixtures);
  INSERT INTO audit.events (tenant_id, occurred_at, schema_version, category, action, outcome,
                            reason_code, actor_type, actor_id, target_type, target_id,
                            target_tenant_id)
  VALUES (app.hq_tenant_id(), pg_catalog.now(), 1, 'admin',
          CASE WHEN p_status = 'applied' THEN 'core.refdata.applied' ELSE 'core.refdata.failed' END,
          CASE WHEN p_status = 'applied' THEN 'success' ELSE 'failure' END,
          -- The reason code tells a run with fake fixture rows apart (R2-S2).
          CASE WHEN p_includes_fixtures THEN 'refdata_sync_fixtures' ELSE 'refdata_sync' END,
          'system', NULL, 'core.refdata_sync_run', v_id, app.hq_tenant_id());
  RETURN v_id;
END
$fn$;
COMMENT ON FUNCTION core.record_refdata_run(text, text, bigint, bigint, bigint, timestamptz, boolean) IS
  'Records one reference-data apply and its audit event (task 1, D2, D23).';

-- fn_core_refdata reads the HQ id and makes ids; it writes only the run
-- table and its own two audit actions on the HQ stream.
GRANT USAGE ON SCHEMA app TO fn_core_refdata;
GRANT EXECUTE ON FUNCTION app.uuidv7(), app.hq_tenant_id() TO fn_core_refdata;
GRANT USAGE ON SCHEMA core TO fn_core_refdata;
GRANT SELECT, INSERT ON core.refdata_sync_runs TO fn_core_refdata;
GRANT USAGE ON SCHEMA audit TO fn_core_refdata;
GRANT INSERT (tenant_id, occurred_at, schema_version, category, action, outcome, reason_code,
              severity, actor_type, actor_id, actor_session_id, auth_method, mfa_level,
              role_grant_id, on_behalf_of_actor_id, agent_config_version_id, agent_run_id,
              target_type, target_id, target_tenant_id, acting_scope_tenant_id, request_id,
              correlation_id, route, context_key_id, src_ip_enc, user_agent_enc,
              subject_person_id, details_dek_id, details)
  ON audit.events TO fn_core_refdata;
CREATE POLICY events_insert_refdata ON audit.events FOR INSERT TO fn_core_refdata
  WITH CHECK (tenant_id = app.hq_tenant_id()
              AND category = 'admin'
              AND action IN ('core.refdata.applied', 'core.refdata.failed')
              AND actor_type = 'system' AND actor_id IS NULL);

REVOKE ALL ON FUNCTION core.record_refdata_run(text, text, bigint, bigint, bigint, timestamptz, boolean)
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION core.record_refdata_run(text, text, bigint, bigint, bigint, timestamptz, boolean)
  TO app_refdata_sync;
GRANT CREATE ON SCHEMA core TO fn_core_refdata;
ALTER FUNCTION core.record_refdata_run(text, text, bigint, bigint, bigint, timestamptz, boolean)
  OWNER TO fn_core_refdata;
REVOKE CREATE ON SCHEMA core FROM fn_core_refdata;
