-- The student transfer definers (Milestone 1 task 30; SRS OPS-06, FMS-08,
-- REG-06; owner decision 2026-12-19; Q-20; Decisions 18; database design
-- D3, D4, D8, D12; decision log 2026-12-24, task 30). This file holds the
-- helpers, the request, answer and comment steps and the definers' grants;
-- 20261231750310 the approval and completion; 20261231750320 the reads,
-- policies and notices.
--
-- Every step is a definer owned by fn_sis_transfers that checks the caller's
-- code again in the database (core.caller_holds_transfer_permission()):
--   sis.request_transfer()   the HQ registrar (`sis.record.manage`), for an
--                            active program enrollment, to another
--                            franchise; never for their own record;
--   sis.answer_transfer()    the receiving franchise's admin
--                            (`sis.transfer.accept` on that tenant) accepts
--                            or declines;
--   sis.comment_on_transfer() the sending franchise's admin (the same code on
--                            the sending tenant) adds one comment code before
--                            the deadline; it cannot refuse;
--   sis.decide_transfer()    (20261231750310) a second HQ registrar
--                            approves, effective now or on a later day, or
--                            rejects; the transfer completes when it takes
--                            effect: the links move (fn_sis_links) and a
--                            notice to the student is queued.
-- Every step writes the transfer's timeline and an audit event on HQ's
-- stream (codes and ids only; the academic record is HQ's).
--
-- migration-safety: allow GRANT, SECURITY_DEFINER, OWNER_TO, AUDIT_SCHEMA -- reason: the definers insert their own audit events (codes and ids only, D12) with the audit writer column grants and one insert policy limited to their own actions on HQ's stream; definers owned by the NOLOGIN fn_sis_transfers and fn_sis_links (D3), executable only as FUNCTION_GRANTS lists; the exact read of program authorizations (kind R)

-- ---------------------------------------------------------------------------
-- Internal helpers (owner fn_sis_transfers)
-- ---------------------------------------------------------------------------

-- The comment deadline: the setting in force, counted in working days
-- (Monday to Friday, UTC) from the request.
CREATE FUNCTION sis.transfer_comment_deadline(p_from timestamptz) RETURNS timestamptz
  LANGUAGE plpgsql
  STABLE
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_days integer;
  v_at timestamptz := p_from;
  v_left integer;
BEGIN
  SELECT s.comment_working_days INTO v_days
    FROM sis.transfer_settings s
   WHERE s.effective_from <= p_from
   ORDER BY s.effective_from DESC
   LIMIT 1;
  IF v_days IS NULL THEN
    RAISE EXCEPTION 'sis.transfer_settings_missing: no transfer setting is in force'
      USING ERRCODE = 'check_violation';
  END IF;
  v_left := v_days;
  WHILE v_left > 0 LOOP
    v_at := v_at + interval '1 day';
    IF pg_catalog.date_part('isodow', v_at AT TIME ZONE 'UTC') < 6 THEN
      v_left := v_left - 1;
    END IF;
  END LOOP;
  RETURN v_at;
END
$fn$;
COMMENT ON FUNCTION sis.transfer_comment_deadline(timestamp with time zone) IS
  'The sending franchise''s comment deadline: the setting in force, in working days (Q-20; task 30); for fn_sis_transfers only.';

-- The tenant that serves a program enrollment now: the receiving franchise
-- of its latest completed transfer, else the one that enrolled the student.
CREATE FUNCTION sis.serving_tenant(p_program_enrollment_id uuid) RETURNS uuid
  LANGUAGE sql
  STABLE
  SET search_path = pg_catalog, pg_temp
  RETURN COALESCE(
    (SELECT t.to_tenant_id FROM sis.transfers t
      WHERE t.program_enrollment_id = p_program_enrollment_id AND t.status = 'completed'
      ORDER BY t.completed_at DESC, t.id DESC LIMIT 1),
    (SELECT e.enrolled_via_tenant_id FROM sis.program_enrollments e
      WHERE e.id = p_program_enrollment_id));
COMMENT ON FUNCTION sis.serving_tenant(uuid) IS
  'The tenant serving a program enrollment now (latest completed transfer, else the recruiting tenant; task 30).';

-- One timeline row and one HQ audit event of a step.
CREATE FUNCTION sis.transfer_step(p_transfer sis.transfers, p_event text, p_reason_code text,
                                  p_correlation_id uuid) RETURNS void
  LANGUAGE sql
  VOLATILE
  SET search_path = pg_catalog, pg_temp
AS $fn$
  INSERT INTO sis.transfer_events (student_id, transfer_id, event, reason_code, actor_id)
  VALUES (p_transfer.student_id, p_transfer.id, p_event, p_reason_code, app.person_id());
  INSERT INTO audit.events (tenant_id, occurred_at, schema_version, category, action, outcome,
                            reason_code, actor_type, actor_id, target_type, target_id,
                            target_tenant_id, subject_person_id, correlation_id)
  VALUES (app.hq_tenant_id(), pg_catalog.now(), 1, 'academic', 'sis.transfer.' || p_event,
          'success', p_reason_code,
          CASE WHEN app.person_id() IS NULL THEN 'system' ELSE 'person' END, app.person_id(),
          'sis.transfer', p_transfer.id,
          app.hq_tenant_id(), p_transfer.student_id, p_correlation_id);
$fn$;
COMMENT ON FUNCTION sis.transfer_step(sis.transfers, text, text, uuid) IS
  'Writes the timeline row and the HQ audit event of a transfer step (D8, D12; task 30); for fn_sis_transfers only.';

-- The transfer, locked while live, or not found. A decided transfer is
-- returned unlocked: the owner's UPDATE policy hides it from FOR UPDATE, and
-- the step refuses it by its state (409), never as not found.
CREATE FUNCTION sis.locked_transfer(p_transfer_id uuid) RETURNS sis.transfers
  LANGUAGE plpgsql
  VOLATILE
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_transfer sis.transfers;
BEGIN
  SELECT t.* INTO v_transfer FROM sis.transfers t WHERE t.id = p_transfer_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'sis.transfer_not_found: no such transfer' USING ERRCODE = 'P0002';
  END IF;
  IF v_transfer.status IN ('requested', 'accepted', 'approved') THEN
    SELECT t.* INTO v_transfer FROM sis.transfers t WHERE t.id = p_transfer_id FOR UPDATE;
    -- Decided meanwhile by a concurrent step: read it again, unlocked.
    IF NOT FOUND THEN
      SELECT t.* INTO v_transfer FROM sis.transfers t WHERE t.id = p_transfer_id;
    END IF;
  END IF;
  RETURN v_transfer;
END
$fn$;
COMMENT ON FUNCTION sis.locked_transfer(uuid) IS
  'A transfer locked for a step, or not found (task 30); for fn_sis_transfers only.';

-- The sending side of a new transfer: the tenant serving the program
-- enrollment, which must still hold the student's link, and a target that
-- is another franchise. Returns the sending tenant.
CREATE FUNCTION sis.transfer_source(p_student_id uuid, p_program_enrollment_id uuid,
                                    p_to_tenant_id uuid) RETURNS uuid
  LANGUAGE plpgsql
  STABLE
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_from uuid := sis.serving_tenant(p_program_enrollment_id);
BEGIN
  -- The serving franchise still holds the student's link: a franchise that
  -- exited (its links closed, HQ teaches out) is not the sending side; a
  -- transfer of a taught-out student is a later task.
  PERFORM 1 FROM sis.student_tenant_links l
   WHERE l.student_id = p_student_id AND l.tenant_id = v_from
     AND l.reason IN ('delivering', 'successor') AND l.valid_to IS NULL;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'sis.transfer_source_not_serving: the serving franchise holds no link'
      USING ERRCODE = 'check_violation';
  END IF;
  -- To another franchise: HQ serves taught-out students (task 51), never
  -- through a transfer.
  IF p_to_tenant_id IS NULL OR p_to_tenant_id = v_from OR p_to_tenant_id = app.hq_tenant_id() THEN
    RAISE EXCEPTION 'sis.transfer_target_invalid: transfer to another franchise'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN v_from;
END
$fn$;
COMMENT ON FUNCTION sis.transfer_source(uuid, uuid, uuid) IS
  'The sending tenant of a new transfer, checked to still serve the student, and a valid target (task 30); for fn_sis_transfers only.';

-- ---------------------------------------------------------------------------
-- Steps (owner fn_sis_transfers; app_api)
-- ---------------------------------------------------------------------------

CREATE FUNCTION sis.request_transfer(p_program_enrollment_id uuid, p_to_tenant_id uuid,
                                     p_correlation_id uuid)
  RETURNS uuid
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_enrollment record;
  v_from uuid;
  v_transfer sis.transfers;
BEGIN
  IF core.caller_holds_transfer_permission(app.hq_tenant_id(), 'sis.record.manage') IS NOT TRUE THEN
    RAISE EXCEPTION 'sis.permission_denied: the HQ registrar requests a transfer'
      USING ERRCODE = '42501';
  END IF;
  SELECT e.student_id, e.status INTO v_enrollment
    FROM sis.program_enrollments e WHERE e.id = p_program_enrollment_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'sis.program_enrollment_not_found: no such program enrollment'
      USING ERRCODE = 'P0002';
  END IF;
  IF v_enrollment.student_id IS NOT DISTINCT FROM app.person_id() THEN
    RAISE EXCEPTION 'sis.self_approval: a registrar never transfers their own record'
      USING ERRCODE = '42501';
  END IF;
  -- The student record's lock (advisory key 37): the serving tenant and
  -- the live-transfer check below read after any concurrent completion
  -- (security review).
  PERFORM pg_catalog.pg_advisory_xact_lock(73868537,
                                           pg_catalog.hashtext(v_enrollment.student_id::text));
  SELECT e.student_id, e.status INTO v_enrollment
    FROM sis.program_enrollments e WHERE e.id = p_program_enrollment_id;
  IF v_enrollment.status <> 'active' THEN
    RAISE EXCEPTION 'sis.program_enrollment_not_active: the program enrollment is not active'
      USING ERRCODE = 'check_violation';
  END IF;
  v_from := sis.transfer_source(v_enrollment.student_id, p_program_enrollment_id, p_to_tenant_id);
  PERFORM 1 FROM sis.transfers t
   WHERE t.program_enrollment_id = p_program_enrollment_id
     AND t.status IN ('requested', 'accepted', 'approved');
  IF FOUND THEN
    RAISE EXCEPTION 'sis.transfer_exists: a transfer of this enrollment is already live'
      USING ERRCODE = 'check_violation';
  END IF;
  INSERT INTO sis.transfers (student_id, program_enrollment_id, from_tenant_id, to_tenant_id,
                             requested_by, comment_deadline)
  VALUES (v_enrollment.student_id, p_program_enrollment_id, v_from, p_to_tenant_id,
          app.person_id(), sis.transfer_comment_deadline(pg_catalog.now()))
  RETURNING * INTO v_transfer;
  PERFORM sis.transfer_step(v_transfer, 'requested', NULL, p_correlation_id);
  RETURN v_transfer.id;
END
$fn$;
COMMENT ON FUNCTION sis.request_transfer(uuid, uuid, uuid) IS
  'The HQ registrar requests a transfer of an active program enrollment to another franchise (OPS-06; task 30).';

CREATE FUNCTION sis.answer_transfer(p_transfer_id uuid, p_accept boolean, p_reason_code text,
                                    p_correlation_id uuid)
  RETURNS void
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_transfer sis.transfers;
BEGIN
  v_transfer := sis.locked_transfer(p_transfer_id);
  -- Not the receiving franchise's admin: not found (the transfer is not
  -- theirs to see).
  IF NOT (v_transfer.to_tenant_id = ANY (app.tenant_ids()))
     OR core.caller_holds_transfer_permission(v_transfer.to_tenant_id, 'sis.transfer.accept')
        IS NOT TRUE THEN
    RAISE EXCEPTION 'sis.transfer_not_found: no such transfer' USING ERRCODE = 'P0002';
  END IF;
  IF v_transfer.student_id IS NOT DISTINCT FROM app.person_id() THEN
    RAISE EXCEPTION 'sis.self_approval: a franchise admin never answers their own transfer'
      USING ERRCODE = '42501';
  END IF;
  -- Separation of duties: the registrar who asked never answers for the
  -- receiving franchise too.
  IF v_transfer.requested_by = app.person_id()
     OR v_transfer.sender_commented_by IS NOT DISTINCT FROM app.person_id() THEN
    RAISE EXCEPTION 'sis.transfer_self_approval: the requester or sender never answers the transfer'
      USING ERRCODE = '42501';
  END IF;
  IF v_transfer.status <> 'requested' THEN
    RAISE EXCEPTION 'sis.transfer_not_open: the transfer was already answered'
      USING ERRCODE = 'check_violation';
  END IF;
  IF p_accept IS NOT DISTINCT FROM true THEN
    UPDATE sis.transfers SET status = 'accepted', accepted_by = app.person_id(),
                             accepted_at = pg_catalog.now()
     WHERE id = p_transfer_id
    RETURNING * INTO v_transfer;
    PERFORM sis.transfer_step(v_transfer, 'accepted', NULL, p_correlation_id);
  ELSE
    IF p_reason_code IS NULL OR p_reason_code NOT IN (
         'no_capacity', 'program_not_offered', 'location_not_served', 'other_reason') THEN
      RAISE EXCEPTION 'sis.request_invalid: a decline names a reason code' USING ERRCODE = '22023';
    END IF;
    UPDATE sis.transfers SET status = 'declined', decided_by = app.person_id(),
                             decided_at = pg_catalog.now(), decision_reason_code = p_reason_code
     WHERE id = p_transfer_id
    RETURNING * INTO v_transfer;
    PERFORM sis.transfer_step(v_transfer, 'declined', p_reason_code, p_correlation_id);
  END IF;
END
$fn$;
COMMENT ON FUNCTION sis.answer_transfer(uuid, boolean, text, uuid) IS
  'The receiving franchise''s admin accepts or declines a requested transfer (owner decision 2026-12-19; task 30).';

CREATE FUNCTION sis.comment_on_transfer(p_transfer_id uuid, p_comment_code text,
                                        p_correlation_id uuid)
  RETURNS void
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_transfer sis.transfers;
BEGIN
  v_transfer := sis.locked_transfer(p_transfer_id);
  IF NOT (v_transfer.from_tenant_id = ANY (app.tenant_ids()))
     OR core.caller_holds_transfer_permission(v_transfer.from_tenant_id, 'sis.transfer.accept')
        IS NOT TRUE THEN
    RAISE EXCEPTION 'sis.transfer_not_found: no such transfer' USING ERRCODE = 'P0002';
  END IF;
  IF v_transfer.student_id IS NOT DISTINCT FROM app.person_id() THEN
    RAISE EXCEPTION 'sis.self_approval: a franchise admin never comments on their own transfer'
      USING ERRCODE = '42501';
  END IF;
  IF v_transfer.status NOT IN ('requested', 'accepted') THEN
    RAISE EXCEPTION 'sis.transfer_not_open: the transfer is decided'
      USING ERRCODE = 'check_violation';
  END IF;
  -- Separation of duties: the requester or the acceptor never speaks for
  -- the sending franchise too (security review).
  IF v_transfer.requested_by = app.person_id()
     OR v_transfer.accepted_by IS NOT DISTINCT FROM app.person_id() THEN
    RAISE EXCEPTION 'sis.transfer_self_approval: a party of the transfer never comments on it'
      USING ERRCODE = '42501';
  END IF;
  IF v_transfer.sender_comment_code IS NOT NULL THEN
    RAISE EXCEPTION 'sis.transfer_comment_exists: the sending franchise already commented'
      USING ERRCODE = 'check_violation';
  END IF;
  IF pg_catalog.now() >= v_transfer.comment_deadline THEN
    RAISE EXCEPTION 'sis.transfer_comment_closed: the comment window has closed'
      USING ERRCODE = 'check_violation';
  END IF;
  UPDATE sis.transfers SET sender_comment_code = p_comment_code,
                           sender_commented_by = app.person_id(),
                           sender_commented_at = pg_catalog.now()
   WHERE id = p_transfer_id
  RETURNING * INTO v_transfer;
  PERFORM sis.transfer_step(v_transfer, 'commented', p_comment_code, p_correlation_id);
END
$fn$;
COMMENT ON FUNCTION sis.comment_on_transfer(uuid, text, uuid) IS
  'The sending franchise''s admin comments once before the deadline; it cannot refuse (owner decision 2026-12-19; task 30).';

-- ---------------------------------------------------------------------------
-- Grants, policies and hand-overs
-- ---------------------------------------------------------------------------

GRANT USAGE ON SCHEMA app TO fn_sis_transfers;
GRANT EXECUTE ON FUNCTION app.person_id(), app.tenant_ids(), app.hq_tenant_id(), app.uuidv7()
  TO fn_sis_transfers;
GRANT SELECT ON sis.program_enrollments, sis.students, sis.student_tenant_links
  TO fn_sis_transfers;
-- The request checks that the serving franchise still holds its link.
CREATE POLICY transfers_select ON sis.student_tenant_links FOR SELECT TO fn_sis_transfers
  USING (true);
CREATE POLICY transfers_select ON sis.program_enrollments FOR SELECT TO fn_sis_transfers
  USING (true);
CREATE POLICY transfers_select ON sis.students FOR SELECT TO fn_sis_transfers USING (true);
GRANT USAGE ON SCHEMA compliance TO fn_sis_transfers;
GRANT SELECT (id, program_version_id, country_code, delivery_mode, valid_from, valid_to)
  ON compliance.program_authorizations TO fn_sis_transfers;
GRANT USAGE ON SCHEMA audit TO fn_sis_transfers;
GRANT INSERT (tenant_id, occurred_at, schema_version, category, action, outcome, reason_code,
              severity, actor_type, actor_id, actor_session_id, auth_method, mfa_level,
              role_grant_id, on_behalf_of_actor_id, agent_config_version_id, agent_run_id,
              target_type, target_id, target_tenant_id, acting_scope_tenant_id, request_id,
              correlation_id, route, context_key_id, src_ip_enc, user_agent_enc,
              subject_person_id, details_dek_id, details)
  ON audit.events TO fn_sis_transfers;
CREATE POLICY events_insert_sis_transfers ON audit.events FOR INSERT TO fn_sis_transfers
  WITH CHECK (tenant_id = app.hq_tenant_id() AND category = 'academic' AND action IN (
    'sis.transfer.requested', 'sis.transfer.accepted', 'sis.transfer.declined',
    'sis.transfer.commented', 'sis.transfer.approved', 'sis.transfer.completed',
    'sis.transfer.rejected'));

-- Privileges first: the ACL moves with the ownership.
REVOKE ALL ON FUNCTION sis.transfer_source(uuid, uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION sis.transfer_comment_deadline(timestamp with time zone) FROM PUBLIC;
REVOKE ALL ON FUNCTION sis.serving_tenant(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION sis.transfer_step(sis.transfers, text, text, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION sis.locked_transfer(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION sis.request_transfer(uuid, uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION sis.answer_transfer(uuid, boolean, text, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION sis.comment_on_transfer(uuid, text, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION sis.request_transfer(uuid, uuid, uuid) TO app_api;
GRANT EXECUTE ON FUNCTION sis.answer_transfer(uuid, boolean, text, uuid) TO app_api;
GRANT EXECUTE ON FUNCTION sis.comment_on_transfer(uuid, text, uuid) TO app_api;

-- ALTER ... OWNER TO needs CREATE on the schema for the new owner; granted
-- only for the hand-over and revoked right after.
GRANT CREATE ON SCHEMA sis TO fn_sis_transfers;
ALTER FUNCTION sis.transfer_comment_deadline(timestamp with time zone) OWNER TO fn_sis_transfers;
ALTER FUNCTION sis.serving_tenant(uuid) OWNER TO fn_sis_transfers;
ALTER FUNCTION sis.transfer_step(sis.transfers, text, text, uuid) OWNER TO fn_sis_transfers;
ALTER FUNCTION sis.locked_transfer(uuid) OWNER TO fn_sis_transfers;
ALTER FUNCTION sis.transfer_source(uuid, uuid, uuid) OWNER TO fn_sis_transfers;
ALTER FUNCTION sis.request_transfer(uuid, uuid, uuid) OWNER TO fn_sis_transfers;
ALTER FUNCTION sis.answer_transfer(uuid, boolean, text, uuid) OWNER TO fn_sis_transfers;
ALTER FUNCTION sis.comment_on_transfer(uuid, text, uuid) OWNER TO fn_sis_transfers;
REVOKE CREATE ON SCHEMA sis FROM fn_sis_transfers;
