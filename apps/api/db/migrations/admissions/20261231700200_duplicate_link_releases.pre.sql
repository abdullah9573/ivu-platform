-- Releasing a `linked` duplicate-person flag takes two HQ admissions
-- officers (Milestone 1 task 28c; owner decision 2026-12-24 on duplicates,
-- the safeguard the task 28 decision log proposed; task 25; CMS-ADM-05: one
-- person never gets a second student record by one officer's step).
--
-- A link was made by two officers (task 25); undoing it now takes two too:
--   1. an officer requests the release (the first approval, step-up at the
--      route): admissions.request_link_release();
--   2. a second, different officer completes it (step-up):
--      admissions.complete_link_release() marks the request completed and,
--      in the same transaction, the API reopens the flag through task 25's
--      admissions.decide_duplicate_person(); the requester may withdraw a
--      request meanwhile (admissions.withdraw_link_release()).
-- Standing-authority default pending the owner: once a link was released,
-- keeping the two persons separate takes the same two officers' steps
-- (action `keep_separate`); a further link takes task 25's two officers.
-- No officer acts on a flag about themself. Any other reopening of a linked
-- flag is refused by admissions.require_link_release(), a trigger on the
-- flags: linked -> open needs a release completed by the same caller in the
-- same transaction (task 25's definer cannot be replaced, so the rule sits
-- in a trigger for every writer).
--
-- admissions.duplicate_link_releases (kind T on the HQ tenant): one row per
--   release, at most one live (requested) per flag; requested ->
--   completed | withdrawn, guarded; never deleted. IDs only.
--
-- Squawk: row versions are small bounded integers, not keys.
-- squawk-ignore-file prefer-bigint-over-int
--
-- migration-safety: allow AUDIT_SCHEMA, GRANT, SECURITY_DEFINER, OWNER_TO -- reason: definers owned by the NOLOGIN fn_admissions_release (D3), executable only as FUNCTION_GRANTS lists; exact grants of the RLS manifest entries (HQ reads the releases; the owner reads the flags), and one audit insert policy limited to the HQ stream and the release actions (codes and IDs only, D12)

CREATE TABLE admissions.duplicate_link_releases (
  -- Always the HQ tenant: the identity is HQ's (FMS-09, task 25).
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT app.uuidv7(),
  flag_id uuid NOT NULL,
  -- The flag's row version when requested: the completion releases exactly
  -- the link the requester saw.
  flag_row_version integer NOT NULL
    CONSTRAINT duplicate_link_releases_flag_version_positive CHECK (flag_row_version > 0),
  -- What the two officers agree: `reopen` a linked flag, or, on a flag
  -- whose link was released before, `keep_separate` (standing-authority
  -- default pending the owner: keeping apart a released link takes two
  -- officers too).
  action text NOT NULL CONSTRAINT duplicate_link_releases_action_known
    CHECK (action IN ('reopen', 'keep_separate')),
  status text NOT NULL DEFAULT 'requested' CONSTRAINT duplicate_link_releases_status_known
    CHECK (status IN ('requested', 'completed', 'withdrawn')),
  requested_by uuid NOT NULL,
  requested_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  completed_by uuid,
  completed_at timestamptz,
  withdrawn_at timestamptz,
  row_version integer NOT NULL DEFAULT 1
    CONSTRAINT duplicate_link_releases_row_version_positive CHECK (row_version > 0),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, flag_id) REFERENCES admissions.duplicate_person_flags (tenant_id, id),
  CONSTRAINT duplicate_link_releases_hq_only CHECK (tenant_id = app.hq_tenant_id()),
  CONSTRAINT duplicate_link_releases_completed_set CHECK (
    (status = 'completed') = (completed_by IS NOT NULL AND completed_at IS NOT NULL)),
  CONSTRAINT duplicate_link_releases_withdrawn_set
    CHECK ((status = 'withdrawn') = (withdrawn_at IS NOT NULL)),
  -- Two officers: the completer is never the requester.
  CONSTRAINT duplicate_link_releases_two_officers
    CHECK (completed_by IS NULL OR completed_by <> requested_by)
);
COMMENT ON TABLE admissions.duplicate_link_releases IS
  'Two-officer releases of linked duplicate-person flags (task 28c): IDs only, written only by fn_admissions_release.';
COMMENT ON COLUMN admissions.duplicate_link_releases.tenant_id IS 'class=internal';
COMMENT ON COLUMN admissions.duplicate_link_releases.id IS 'class=internal';
COMMENT ON COLUMN admissions.duplicate_link_releases.flag_id IS 'class=internal';
COMMENT ON COLUMN admissions.duplicate_link_releases.flag_row_version IS 'class=internal';
COMMENT ON COLUMN admissions.duplicate_link_releases.action IS 'class=internal';
COMMENT ON COLUMN admissions.duplicate_link_releases.status IS 'class=internal';
COMMENT ON COLUMN admissions.duplicate_link_releases.requested_by IS 'class=internal';
COMMENT ON COLUMN admissions.duplicate_link_releases.requested_at IS 'class=internal';
COMMENT ON COLUMN admissions.duplicate_link_releases.completed_by IS 'class=internal';
COMMENT ON COLUMN admissions.duplicate_link_releases.completed_at IS 'class=internal';
COMMENT ON COLUMN admissions.duplicate_link_releases.withdrawn_at IS 'class=internal';
COMMENT ON COLUMN admissions.duplicate_link_releases.row_version IS 'class=internal';
CREATE UNIQUE INDEX duplicate_link_releases_one_live
  ON admissions.duplicate_link_releases (tenant_id, flag_id) WHERE status = 'requested';
CREATE INDEX duplicate_link_releases_flag_idx
  ON admissions.duplicate_link_releases (tenant_id, flag_id, requested_at);
CREATE TRIGGER keep_tenant_key BEFORE UPDATE ON admissions.duplicate_link_releases
  FOR EACH ROW EXECUTE FUNCTION app.refuse_tenant_key_change();

-- A release keeps its flag, version and requester, moves forward only and
-- is never deleted.
CREATE FUNCTION admissions.guard_link_release_change() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF TG_OP <> 'UPDATE' THEN
    RAISE EXCEPTION 'admissions.link_release_immutable: a release is never deleted'
      USING ERRCODE = 'restrict_violation';
  END IF;
  IF (NEW.id, NEW.flag_id, NEW.flag_row_version, NEW.action, NEW.requested_by, NEW.requested_at)
     IS DISTINCT FROM (OLD.id, OLD.flag_id, OLD.flag_row_version, OLD.action, OLD.requested_by,
                       OLD.requested_at)
     OR OLD.status <> 'requested' OR NEW.status NOT IN ('completed', 'withdrawn') THEN
    RAISE EXCEPTION 'admissions.link_release_immutable: a release moves forward only, once'
      USING ERRCODE = 'restrict_violation';
  END IF;
  NEW.row_version := OLD.row_version + 1;
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION admissions.guard_link_release_change() IS
  'A link release keeps its flag and requester, moves forward once and is never deleted (task 28c).';
REVOKE ALL ON FUNCTION admissions.guard_link_release_change() FROM PUBLIC;
CREATE TRIGGER guard_change BEFORE UPDATE OR DELETE ON admissions.duplicate_link_releases
  FOR EACH ROW EXECUTE FUNCTION admissions.guard_link_release_change();
CREATE TRIGGER append_only_truncate BEFORE TRUNCATE ON admissions.duplicate_link_releases
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();

ALTER TABLE admissions.duplicate_link_releases ENABLE ROW LEVEL SECURITY;
ALTER TABLE admissions.duplicate_link_releases FORCE ROW LEVEL SECURITY;
-- HQ reads them with the flags (the routes check the permission).
CREATE POLICY t_select ON admissions.duplicate_link_releases FOR SELECT TO app_api
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY hq_select ON admissions.duplicate_link_releases FOR SELECT TO app_api_hq
  USING ((SELECT app.scope_all()));
CREATE POLICY release_select ON admissions.duplicate_link_releases FOR SELECT
  TO fn_admissions_release USING (true);
CREATE POLICY release_insert ON admissions.duplicate_link_releases FOR INSERT
  TO fn_admissions_release
  WITH CHECK (tenant_id = app.hq_tenant_id() AND status = 'requested'
              AND requested_by = (SELECT app.person_id()));
CREATE POLICY release_update ON admissions.duplicate_link_releases FOR UPDATE
  TO fn_admissions_release
  USING (status = 'requested') WITH CHECK (tenant_id = app.hq_tenant_id());
-- The owner reads the flags it releases.
CREATE POLICY release_select ON admissions.duplicate_person_flags FOR SELECT
  TO fn_admissions_release USING (true);

-- ---------------------------------------------------------------------------
-- The definers (owner fn_admissions_release)
-- ---------------------------------------------------------------------------

-- The caller may take a release step: the review permission on HQ, with HQ
-- in scope; checked before any read, so a refusal tells nothing.
CREATE FUNCTION admissions.require_release_caller() RETURNS void
  LANGUAGE plpgsql
  STABLE
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF NOT (app.hq_tenant_id() = ANY (COALESCE(app.tenant_ids(), '{}'::uuid[])))
     OR core.caller_holds_link_release_permission() IS NOT TRUE THEN
    RAISE EXCEPTION 'admissions.permission_denied: the caller may not review duplicate persons'
      USING ERRCODE = '42501';
  END IF;
END
$fn$;
COMMENT ON FUNCTION admissions.require_release_caller() IS
  'Refuses a caller without the HQ duplicate-person review permission (task 28c); for fn_admissions_release only.';

-- The caller may act on a flag: the review permission on HQ in scope, and
-- not one of the flag's two persons. Returns the flag's status and version.
CREATE FUNCTION admissions.link_release_flag(p_flag_id uuid)
  RETURNS TABLE (status text, row_version integer)
  LANGUAGE plpgsql
  STABLE
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_flag record;
BEGIN
  PERFORM admissions.require_release_caller();
  SELECT f.status, f.row_version, f.person_id, f.other_person_id INTO v_flag
    FROM admissions.duplicate_person_flags f
   WHERE f.tenant_id = app.hq_tenant_id() AND f.id = p_flag_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'admissions.duplicate_person_not_found: no such flag'
      USING ERRCODE = 'no_data_found';
  END IF;
  IF app.person_id() IN (v_flag.person_id, v_flag.other_person_id) THEN
    RAISE EXCEPTION 'admissions.permission_denied: an officer never decides a flag about themself'
      USING ERRCODE = '42501';
  END IF;
  RETURN QUERY SELECT v_flag.status, v_flag.row_version;
END
$fn$;
COMMENT ON FUNCTION admissions.link_release_flag(uuid) IS
  'The flag a link release acts on, for an HQ officer who is not one of its persons (task 28c); for fn_admissions_release only.';

-- Whether a completed release ever reopened this flag's link.
CREATE FUNCTION admissions.link_was_released(p_flag_id uuid) RETURNS boolean
  LANGUAGE sql
  STABLE
  SET search_path = pg_catalog, pg_temp
  RETURN EXISTS (SELECT 1 FROM admissions.duplicate_link_releases r
                  WHERE r.tenant_id = app.hq_tenant_id() AND r.flag_id = p_flag_id
                    AND r.action = 'reopen' AND r.status = 'completed');
COMMENT ON FUNCTION admissions.link_was_released(uuid) IS
  'Whether a two-officer release reopened this flag''s link (task 28c); for fn_admissions_release only.';

-- One audit event of a release step, on HQ's stream: codes and IDs only.
CREATE FUNCTION admissions.link_release_audit(p_action text, p_release_id uuid,
                                              p_correlation_id uuid) RETURNS void
  LANGUAGE sql
  VOLATILE
  SET search_path = pg_catalog, pg_temp
AS $fn$
  INSERT INTO audit.events (tenant_id, occurred_at, schema_version, category, action, outcome,
                            reason_code, actor_type, actor_id, target_type, target_id,
                            target_tenant_id, correlation_id)
  VALUES (app.hq_tenant_id(), pg_catalog.now(), 1, 'admin', p_action, 'success', NULL, 'person',
          app.person_id(), 'admissions.duplicate_link_release', p_release_id,
          app.hq_tenant_id(), p_correlation_id);
$fn$;
COMMENT ON FUNCTION admissions.link_release_audit(text, uuid, uuid) IS
  'Audits a link release step on HQ''s stream (D12; task 28c); for fn_admissions_release only.';

-- The first approval: an officer asks to release the link they saw.
CREATE FUNCTION admissions.request_link_release(p_flag_id uuid, p_row_version integer,
                                                p_correlation_id uuid)
  RETURNS uuid
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_flag record;
  v_id uuid;
  v_action text;
BEGIN
  SELECT f.status, f.row_version INTO v_flag FROM admissions.link_release_flag(p_flag_id) f;
  -- A linked flag is reopened; an open flag whose link was released before
  -- is kept separate only by two officers too.
  v_action := CASE
    WHEN v_flag.status = 'linked' THEN 'reopen'
    WHEN v_flag.status = 'open' AND admissions.link_was_released(p_flag_id) THEN 'keep_separate'
  END;
  IF v_action IS NULL THEN
    RAISE EXCEPTION 'admissions.duplicate_person_transition_invalid: only a link, or a released link kept apart, takes two officers'
      USING ERRCODE = 'check_violation';
  END IF;
  IF v_flag.row_version IS DISTINCT FROM p_row_version THEN
    RAISE EXCEPTION 'admissions.version_conflict: the flag changed since it was read'
      USING ERRCODE = 'check_violation';
  END IF;
  -- A request made at an older version, or more than 7 days ago, can never
  -- complete: it is closed, so one stale or abandoned request never blocks
  -- the flag (security review).
  PERFORM admissions.link_release_audit('admissions.duplicate_person.release_withdrawn', r.id,
                                        p_correlation_id)
     FROM admissions.duplicate_link_releases r
    WHERE r.tenant_id = app.hq_tenant_id() AND r.flag_id = p_flag_id
      AND r.status = 'requested'
      AND (r.flag_row_version <> p_row_version
           OR r.requested_at <= pg_catalog.now() - interval '7 days');
  UPDATE admissions.duplicate_link_releases
     SET status = 'withdrawn', withdrawn_at = pg_catalog.now()
   WHERE tenant_id = app.hq_tenant_id() AND flag_id = p_flag_id AND status = 'requested'
     AND (flag_row_version <> p_row_version
          OR requested_at <= pg_catalog.now() - interval '7 days');
  PERFORM 1 FROM admissions.duplicate_link_releases r
   WHERE r.tenant_id = app.hq_tenant_id() AND r.flag_id = p_flag_id AND r.status = 'requested';
  IF FOUND THEN
    RAISE EXCEPTION 'admissions.link_release_exists: a release of this link is already requested'
      USING ERRCODE = 'check_violation';
  END IF;
  INSERT INTO admissions.duplicate_link_releases (tenant_id, flag_id, flag_row_version, action,
                                                  requested_by)
  VALUES (app.hq_tenant_id(), p_flag_id, p_row_version, v_action, app.person_id())
  RETURNING id INTO v_id;
  PERFORM admissions.link_release_audit('admissions.duplicate_person.release_requested', v_id,
                                        p_correlation_id);
  RETURN v_id;
END
$fn$;
COMMENT ON FUNCTION admissions.request_link_release(uuid, integer, uuid) IS
  'An HQ officer requests the release of a linked duplicate-person flag: the first of two approvals (task 28c).';

-- The completion: a second, different officer completes the request. The
-- API then reopens the flag in the same transaction (task 25's definer);
-- the flag trigger checks this completion.
CREATE FUNCTION admissions.complete_link_release(p_release_id uuid, p_correlation_id uuid)
  RETURNS TABLE (flag_id uuid, flag_row_version integer, action text)
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_release record;
  v_flag record;
  v_expected text;
BEGIN
  PERFORM admissions.require_release_caller();
  SELECT r.flag_id, r.status INTO v_release FROM admissions.duplicate_link_releases r
   WHERE r.tenant_id = app.hq_tenant_id() AND r.id = p_release_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'admissions.link_release_not_found: no such release'
      USING ERRCODE = 'no_data_found';
  END IF;
  SELECT f.status, f.row_version INTO v_flag
    FROM admissions.link_release_flag(v_release.flag_id) f;
  -- A first approval holds for 7 days: an old request (its requester may
  -- have lost the role since) is never completed (security review).
  SELECT r.flag_id, r.flag_row_version, r.action, r.status, r.requested_by INTO v_release
    FROM admissions.duplicate_link_releases r
   WHERE r.tenant_id = app.hq_tenant_id() AND r.id = p_release_id AND r.status = 'requested'
     AND r.requested_at > pg_catalog.now() - interval '7 days'
     FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'admissions.link_release_not_open: the release is already decided'
      USING ERRCODE = 'check_violation';
  END IF;
  IF v_release.requested_by = app.person_id() THEN
    RAISE EXCEPTION 'admissions.duplicate_person_self_approval: a second officer completes the release'
      USING ERRCODE = '42501';
  END IF;
  -- A reopen releases a linked flag; a keep-separate an open one.
  v_expected := CASE v_release.action WHEN 'reopen' THEN 'linked' ELSE 'open' END;
  IF v_flag.status <> v_expected OR v_flag.row_version <> v_release.flag_row_version THEN
    RAISE EXCEPTION 'admissions.version_conflict: the flag changed since the release was requested'
      USING ERRCODE = 'check_violation';
  END IF;
  UPDATE admissions.duplicate_link_releases
     SET status = 'completed', completed_by = app.person_id(), completed_at = pg_catalog.now()
   WHERE tenant_id = app.hq_tenant_id() AND id = p_release_id;
  PERFORM admissions.link_release_audit('admissions.duplicate_person.release_completed',
                                        p_release_id, p_correlation_id);
  RETURN QUERY SELECT v_release.flag_id, v_release.flag_row_version, v_release.action;
END
$fn$;
COMMENT ON FUNCTION admissions.complete_link_release(uuid, uuid) IS
  'A second HQ officer completes a link release; the flag is reopened, or kept separate, in the same transaction (task 28c).';

-- The requester withdraws their own request.
CREATE FUNCTION admissions.withdraw_link_release(p_release_id uuid, p_correlation_id uuid)
  RETURNS void
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_release record;
BEGIN
  PERFORM admissions.require_release_caller();
  SELECT r.flag_id INTO v_release FROM admissions.duplicate_link_releases r
   WHERE r.tenant_id = app.hq_tenant_id() AND r.id = p_release_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'admissions.link_release_not_found: no such release'
      USING ERRCODE = 'no_data_found';
  END IF;
  PERFORM 1 FROM admissions.link_release_flag(v_release.flag_id);
  UPDATE admissions.duplicate_link_releases
     SET status = 'withdrawn', withdrawn_at = pg_catalog.now()
   WHERE tenant_id = app.hq_tenant_id() AND id = p_release_id AND status = 'requested'
     AND requested_by = app.person_id();
  IF NOT FOUND THEN
    RAISE EXCEPTION 'admissions.link_release_not_open: only the requester withdraws an open release'
      USING ERRCODE = 'check_violation';
  END IF;
  PERFORM admissions.link_release_audit('admissions.duplicate_person.release_withdrawn',
                                        p_release_id, p_correlation_id);
END
$fn$;
COMMENT ON FUNCTION admissions.withdraw_link_release(uuid, uuid) IS
  'The requester withdraws an open link release (task 28c).';

-- linked -> open only with a release completed by this caller in this
-- transaction: one officer can no longer undo a two-officer link.
CREATE FUNCTION admissions.require_link_release() RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_action text;
BEGIN
  v_action := CASE
    WHEN OLD.status = 'linked' AND NEW.status = 'open' THEN 'reopen'
    WHEN OLD.status = 'open' AND NEW.status = 'kept_separate'
         AND admissions.link_was_released(OLD.id) THEN 'keep_separate'
  END;
  IF v_action IS NOT NULL THEN
    -- The release of this step, completed by this caller in this
    -- transaction. A keep-separate follows its own release's reopen in the
    -- same transaction only when the release said so.
    PERFORM 1 FROM admissions.duplicate_link_releases r
     WHERE r.tenant_id = OLD.tenant_id AND r.flag_id = OLD.id AND r.status = 'completed'
       AND r.action = v_action AND r.completed_by = app.person_id()
       AND r.completed_at = pg_catalog.now() AND r.flag_row_version = OLD.row_version;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'admissions.link_release_required: two officers release a link or keep a released link apart'
        USING ERRCODE = '42501';
    END IF;
  END IF;
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION admissions.require_link_release() IS
  'Refuses reopening a linked flag, or keeping a released link apart, without a two-officer release completed now (task 28c).';
CREATE TRIGGER require_link_release BEFORE UPDATE ON admissions.duplicate_person_flags
  FOR EACH ROW EXECUTE FUNCTION admissions.require_link_release();

-- ---------------------------------------------------------------------------
-- Grants (they must match apps/api/src/platform/db/checks/rls-manifest.ts)
-- ---------------------------------------------------------------------------

GRANT SELECT ON admissions.duplicate_link_releases TO app_api, app_api_hq;
GRANT USAGE ON SCHEMA admissions, app TO fn_admissions_release;
GRANT EXECUTE ON FUNCTION app.person_id(), app.tenant_ids(), app.hq_tenant_id(), app.uuidv7()
  TO fn_admissions_release;
GRANT SELECT, INSERT ON admissions.duplicate_link_releases TO fn_admissions_release;
GRANT UPDATE (status, completed_by, completed_at, withdrawn_at)
  ON admissions.duplicate_link_releases TO fn_admissions_release;
GRANT SELECT (tenant_id, id, status, row_version, person_id, other_person_id)
  ON admissions.duplicate_person_flags TO fn_admissions_release;
GRANT USAGE ON SCHEMA audit TO fn_admissions_release;
GRANT INSERT (tenant_id, occurred_at, schema_version, category, action, outcome, reason_code,
              severity, actor_type, actor_id, actor_session_id, auth_method, mfa_level,
              role_grant_id, on_behalf_of_actor_id, agent_config_version_id, agent_run_id,
              target_type, target_id, target_tenant_id, acting_scope_tenant_id, request_id,
              correlation_id, route, context_key_id, src_ip_enc, user_agent_enc,
              subject_person_id, details_dek_id, details)
  ON audit.events TO fn_admissions_release;
CREATE POLICY events_insert_admissions_release ON audit.events FOR INSERT
  TO fn_admissions_release
  WITH CHECK (tenant_id = app.hq_tenant_id() AND category = 'admin' AND action IN (
    'admissions.duplicate_person.release_requested',
    'admissions.duplicate_person.release_completed',
    'admissions.duplicate_person.release_withdrawn'));

-- Privileges first: the ACL moves with the ownership.
REVOKE ALL ON FUNCTION admissions.require_release_caller() FROM PUBLIC;
REVOKE ALL ON FUNCTION admissions.link_release_flag(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION admissions.link_release_audit(text, uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION admissions.link_was_released(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION admissions.request_link_release(uuid, integer, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION admissions.complete_link_release(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION admissions.withdraw_link_release(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION admissions.require_link_release() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION admissions.request_link_release(uuid, integer, uuid),
  admissions.complete_link_release(uuid, uuid), admissions.withdraw_link_release(uuid, uuid)
  TO app_api;

-- ALTER ... OWNER TO needs CREATE on the schema for the new owner; granted
-- only for the hand-over and revoked right after.
GRANT CREATE ON SCHEMA admissions TO fn_admissions_release;
ALTER FUNCTION admissions.require_release_caller() OWNER TO fn_admissions_release;
ALTER FUNCTION admissions.link_release_flag(uuid) OWNER TO fn_admissions_release;
ALTER FUNCTION admissions.link_release_audit(text, uuid, uuid) OWNER TO fn_admissions_release;
ALTER FUNCTION admissions.link_was_released(uuid) OWNER TO fn_admissions_release;
ALTER FUNCTION admissions.request_link_release(uuid, integer, uuid)
  OWNER TO fn_admissions_release;
ALTER FUNCTION admissions.complete_link_release(uuid, uuid) OWNER TO fn_admissions_release;
ALTER FUNCTION admissions.withdraw_link_release(uuid, uuid) OWNER TO fn_admissions_release;
ALTER FUNCTION admissions.require_link_release() OWNER TO fn_admissions_release;
REVOKE CREATE ON SCHEMA admissions FROM fn_admissions_release;
