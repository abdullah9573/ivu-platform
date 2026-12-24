-- The student transfer definers (Milestone 1 task 30; SRS OPS-06, FMS-08,
-- REG-06; owner decision 2026-12-19; Q-20; Decisions 18; database design
-- D3, D4, D8, D12; decision log 2026-12-24, task 30).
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
--   sis.decide_transfer()    a second HQ registrar (never the requester)
--                            approves an accepted transfer once the sender
--                            commented or the deadline passed, with the
--                            enrollment gate's authorization for the
--                            receiving franchise (the API ran it), or rejects
--                            it with a reason code. Approval completes it:
--                            sis.move_transfer_links() (owner fn_sis_links,
--                            the only writer of the scope-defining links)
--                            opens a `successor` link to the receiving
--                            franchise and closes the sending franchise's
--                            links unless it still serves another program of
--                            the student; a notice to the student is queued.
-- Every step writes the transfer's timeline and an audit event on HQ's
-- stream (codes and ids only; the academic record is HQ's).
--
-- Reads: sis.student_transfers() for the student or the registrar (both
-- franchises named); sis.tenant_transfers() for a franchise admin, which
-- never names the other franchise. sis.transferred_to_caller() lets the
-- receiving franchise read the transferred program enrollment (a new
-- policy), never another franchise's enrollments or course history;
-- sis.transferred_away_from_caller() backs a restrictive policy that hides
-- a transferred program enrollment from every franchise it left.
-- sis.set_transfer_delivering_tenant() (a BEFORE INSERT trigger on course
-- enrollments) makes the receiving franchise the delivering tenant of
-- course enrollments added after the transfer (task 29's TODO(M1-30)); the
-- earlier ones keep their delivering tenant as history (D4).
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
      ORDER BY t.approved_at DESC, t.id DESC LIMIT 1),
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
          'success', p_reason_code, 'person', app.person_id(), 'sis.transfer', p_transfer.id,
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
  IF v_transfer.status IN ('requested', 'accepted') THEN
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
  IF v_enrollment.status <> 'active' THEN
    RAISE EXCEPTION 'sis.program_enrollment_not_active: the program enrollment is not active'
      USING ERRCODE = 'check_violation';
  END IF;
  v_from := sis.serving_tenant(p_program_enrollment_id);
  -- To another franchise: HQ serves taught-out students (task 51), never
  -- through a transfer.
  IF p_to_tenant_id IS NULL OR p_to_tenant_id = v_from OR p_to_tenant_id = app.hq_tenant_id() THEN
    RAISE EXCEPTION 'sis.transfer_target_invalid: transfer to another franchise'
      USING ERRCODE = 'check_violation';
  END IF;
  PERFORM 1 FROM sis.transfers t
   WHERE t.program_enrollment_id = p_program_enrollment_id
     AND t.status IN ('requested', 'accepted');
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

-- The links of a completed transfer (owner fn_sis_links, the only writer
-- of the scope-defining table; executable only by fn_sis_transfers): a
-- `successor` link to the receiving franchise opens first, so the student
-- is never without a serving tenant; then the sending franchise's
-- delivering and successor links close unless it still serves another
-- active program of the student. Only for a transfer completed in this
-- transaction.
CREATE FUNCTION sis.move_transfer_links(p_transfer_id uuid, p_correlation_id uuid)
  RETURNS void
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_transfer record;
  v_link record;
BEGIN
  SELECT t.id, t.student_id, t.program_enrollment_id, t.from_tenant_id, t.to_tenant_id
    INTO v_transfer
    FROM sis.transfers t
   WHERE t.id = p_transfer_id AND t.status = 'completed' AND t.approved_at = pg_catalog.now();
  IF NOT FOUND THEN
    RAISE EXCEPTION 'sis.link_source_invalid: no transfer completed in this transaction'
      USING ERRCODE = '42501';
  END IF;
  PERFORM sis.open_student_link(v_transfer.student_id, v_transfer.to_tenant_id, 'successor',
                                'transfer', v_transfer.id, p_correlation_id);
  IF NOT EXISTS (
       SELECT 1 FROM sis.program_enrollments e
        WHERE e.student_id = v_transfer.student_id AND e.id <> v_transfer.program_enrollment_id
          AND e.status = 'active'
          AND COALESCE(
                (SELECT t.to_tenant_id FROM sis.transfers t
                  WHERE t.program_enrollment_id = e.id AND t.status = 'completed'
                  ORDER BY t.approved_at DESC, t.id DESC LIMIT 1),
                e.enrolled_via_tenant_id) = v_transfer.from_tenant_id) THEN
    FOR v_link IN
      SELECT l.id FROM sis.student_tenant_links l
       WHERE l.student_id = v_transfer.student_id AND l.tenant_id = v_transfer.from_tenant_id
         AND l.reason IN ('delivering', 'successor') AND l.valid_to IS NULL
       ORDER BY l.id
    LOOP
      PERFORM sis.close_student_link(v_link.id, 'student_transfer', p_correlation_id);
    END LOOP;
  END IF;
END
$fn$;
COMMENT ON FUNCTION sis.move_transfer_links(uuid, uuid) IS
  'Opens the receiving franchise''s successor link and closes the sending franchise''s links of a transfer completed now (D4, OPS-06; task 30); for fn_sis_transfers only.';

CREATE FUNCTION sis.decide_transfer(p_transfer_id uuid, p_approve boolean,
                                    p_receiving_authorization_id uuid, p_reason_code text,
                                    p_correlation_id uuid)
  RETURNS void
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_transfer sis.transfers;
  v_version uuid;
BEGIN
  IF core.caller_holds_transfer_permission(app.hq_tenant_id(), 'sis.record.manage') IS NOT TRUE THEN
    RAISE EXCEPTION 'sis.permission_denied: the HQ registrar decides a transfer'
      USING ERRCODE = '42501';
  END IF;
  v_transfer := sis.locked_transfer(p_transfer_id);
  IF v_transfer.student_id IS NOT DISTINCT FROM app.person_id() THEN
    RAISE EXCEPTION 'sis.self_approval: a registrar never decides their own transfer'
      USING ERRCODE = '42501';
  END IF;
  IF p_approve IS NOT DISTINCT FROM true THEN
    IF v_transfer.status <> 'accepted' THEN
      RAISE EXCEPTION 'sis.transfer_not_accepted: the receiving franchise has not accepted'
        USING ERRCODE = 'check_violation';
    END IF;
    -- Four eyes: HQ's final approval is never the requester's.
    IF v_transfer.requested_by = app.person_id() THEN
      RAISE EXCEPTION 'sis.transfer_self_approval: a second registrar approves the transfer'
        USING ERRCODE = '42501';
    END IF;
    -- The sending franchise has had its say, or its time is up; it cannot
    -- block the transfer (owner decision 2026-12-19).
    IF v_transfer.sender_comment_code IS NULL AND pg_catalog.now() < v_transfer.comment_deadline THEN
      RAISE EXCEPTION 'sis.transfer_comment_window_open: the sending franchise may still comment'
        USING ERRCODE = 'check_violation';
    END IF;
    PERFORM 1 FROM sis.program_enrollments e
     WHERE e.id = v_transfer.program_enrollment_id AND e.status = 'active';
    IF NOT FOUND THEN
      RAISE EXCEPTION 'sis.program_enrollment_not_active: the program enrollment is not active'
        USING ERRCODE = 'check_violation';
    END IF;
    -- The gate's authorization covers this program now (HEF-01); only a
    -- code bug reaches this refusal: the API runs the gate first.
    SELECT e.program_version_id INTO v_version
      FROM sis.program_enrollments e WHERE e.id = v_transfer.program_enrollment_id;
    PERFORM 1 FROM compliance.program_authorizations a
     WHERE a.id = p_receiving_authorization_id AND a.program_version_id = v_version
       AND a.valid_from <= pg_catalog.now()
       AND (a.valid_to IS NULL OR a.valid_to > pg_catalog.now());
    IF NOT FOUND THEN
      RAISE EXCEPTION 'sis.gate_required: a transfer keeps the gate''s authorization'
        USING ERRCODE = 'check_violation';
    END IF;
    UPDATE sis.transfers
       SET status = 'completed', approved_by = app.person_id(), approved_at = pg_catalog.now(),
           effective_at = pg_catalog.now(), receiving_authorization_id = p_receiving_authorization_id
     WHERE id = p_transfer_id
    RETURNING * INTO v_transfer;
    PERFORM sis.move_transfer_links(p_transfer_id, p_correlation_id);
    INSERT INTO sis.transfer_notices (tenant_id, transfer_id, student_id)
    VALUES (v_transfer.to_tenant_id, v_transfer.id, v_transfer.student_id);
    PERFORM sis.transfer_step(v_transfer, 'completed', NULL, p_correlation_id);
  ELSE
    IF v_transfer.status NOT IN ('requested', 'accepted') THEN
      RAISE EXCEPTION 'sis.transfer_not_open: the transfer is decided'
        USING ERRCODE = 'check_violation';
    END IF;
    IF p_reason_code IS NULL OR p_reason_code NOT IN (
         'academic_reason', 'compliance_reason', 'student_withdrew_request', 'other_reason') THEN
      RAISE EXCEPTION 'sis.request_invalid: a rejection names a reason code' USING ERRCODE = '22023';
    END IF;
    UPDATE sis.transfers SET status = 'rejected', decided_by = app.person_id(),
                             decided_at = pg_catalog.now(), decision_reason_code = p_reason_code
     WHERE id = p_transfer_id
    RETURNING * INTO v_transfer;
    PERFORM sis.transfer_step(v_transfer, 'rejected', p_reason_code, p_correlation_id);
  END IF;
END
$fn$;
COMMENT ON FUNCTION sis.decide_transfer(uuid, boolean, uuid, text, uuid) IS
  'A second HQ registrar approves (completing the link move) or rejects a transfer (owner decision 2026-12-19; task 30).';

-- ---------------------------------------------------------------------------
-- Reads (owner fn_sis_transfers; app_api)
-- ---------------------------------------------------------------------------

-- A student's transfers (or one transfer), for the student or the HQ
-- registrar: both franchises named (the student knows them; HQ owns the
-- record). The student reads only their own; a transfer id alone is the
-- registrar's.
CREATE FUNCTION sis.student_transfers(p_student_id uuid, p_transfer_id uuid)
  RETURNS SETOF sis.transfers
  LANGUAGE plpgsql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF p_student_id IS NULL AND p_transfer_id IS NULL THEN
    RAISE EXCEPTION 'sis.request_invalid: name a student or a transfer' USING ERRCODE = '22023';
  END IF;
  IF NOT (p_student_id IS NOT NULL AND app.person_id() IS NOT NULL
          AND p_student_id = app.person_id())
     AND core.caller_holds_transfer_permission(app.hq_tenant_id(), 'sis.record.manage')
         IS NOT TRUE THEN
    RAISE EXCEPTION 'sis.permission_denied: the student or the HQ registrar reads transfers'
      USING ERRCODE = '42501';
  END IF;
  RETURN QUERY SELECT t.* FROM sis.transfers t
                WHERE (p_student_id IS NULL OR t.student_id = p_student_id)
                  AND (p_transfer_id IS NULL OR t.id = p_transfer_id)
                ORDER BY t.requested_at, t.id
                LIMIT 200;
END
$fn$;
COMMENT ON FUNCTION sis.student_transfers(uuid, uuid) IS
  'A student''s transfers or one transfer, for the student or the HQ registrar (task 30).';

-- A franchise's incoming and outgoing transfers, for its admin: never the
-- other franchise, never another transfer's details (a franchise never
-- learns where a student studied before or goes next, task 25).
CREATE FUNCTION sis.tenant_transfers(p_tenant_id uuid, p_transfer_id uuid, p_limit integer)
  RETURNS TABLE (transfer_id uuid, direction text, student_id uuid, program_enrollment_id uuid,
                 program_version_id uuid, status text, requested_at timestamptz, comment_deadline timestamptz,
                 sender_comment_code text, effective_at timestamptz, row_version integer)
  LANGUAGE plpgsql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF p_tenant_id IS NULL OR NOT (p_tenant_id = ANY (app.tenant_ids()))
     OR core.caller_holds_transfer_permission(p_tenant_id, 'sis.transfer.accept') IS NOT TRUE THEN
    RAISE EXCEPTION 'sis.permission_denied: the franchise admin reads its transfers'
      USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
    SELECT t.id, CASE WHEN t.to_tenant_id = p_tenant_id THEN 'incoming' ELSE 'outgoing' END,
           t.student_id, t.program_enrollment_id, e.program_version_id, t.status, t.requested_at,
           t.comment_deadline,
           -- The receiving side never reads the sender's comment.
           CASE WHEN t.from_tenant_id = p_tenant_id THEN t.sender_comment_code END,
           t.effective_at, t.row_version
      FROM sis.transfers t
      JOIN sis.program_enrollments e ON e.id = t.program_enrollment_id
     WHERE (t.to_tenant_id = p_tenant_id OR t.from_tenant_id = p_tenant_id)
       AND (p_transfer_id IS NULL OR t.id = p_transfer_id)
     ORDER BY t.requested_at DESC, t.id DESC
     LIMIT LEAST(GREATEST(COALESCE(p_limit, 50), 1), 200);
END
$fn$;
COMMENT ON FUNCTION sis.tenant_transfers(uuid, uuid, integer) IS
  'A franchise''s incoming and outgoing transfers, never naming the other franchise (task 30).';

-- The enrollment gate's facts of a program enrollment, for the HQ
-- registrar: the program version and the country and mode of the
-- authorization the student studies under; the API runs the gate (task 16,
-- activity `enrol`) with the receiving franchise at the request and again
-- at the approval.
CREATE FUNCTION sis.transfer_gate_facts(p_program_enrollment_id uuid)
  RETURNS TABLE (program_version_id uuid, country_code text, delivery_mode text)
  LANGUAGE plpgsql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF core.caller_holds_transfer_permission(app.hq_tenant_id(), 'sis.record.manage') IS NOT TRUE THEN
    RAISE EXCEPTION 'sis.permission_denied: the HQ registrar reads the gate facts'
      USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
    SELECT e.program_version_id, a.country_code::text, a.delivery_mode::text
      FROM sis.program_enrollments e
      JOIN compliance.program_authorizations a ON a.id = e.program_authorization_id
     WHERE e.id = p_program_enrollment_id;
END
$fn$;
COMMENT ON FUNCTION sis.transfer_gate_facts(uuid) IS
  'The enrollment gate facts of a program enrollment, for the HQ registrar''s transfer (task 16, task 30).';

-- Whether the caller's tenant received this program enrollment by its
-- latest completed transfer (the receiving franchise's read of it).
CREATE FUNCTION sis.transferred_to_caller(p_program_enrollment_id uuid) RETURNS boolean
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  RETURN COALESCE((
    SELECT t.to_tenant_id = ANY (app.tenant_ids()) FROM sis.transfers t
     WHERE t.program_enrollment_id = p_program_enrollment_id AND t.status = 'completed'
     ORDER BY t.approved_at DESC, t.id DESC LIMIT 1), false);
COMMENT ON FUNCTION sis.transferred_to_caller(uuid) IS
  'Whether the caller''s tenant received a program enrollment by its latest completed transfer (task 30).';

-- Whether a program enrollment was transferred away from every tenant of
-- the caller: its latest completed transfer went to a tenant outside the
-- caller's scope. The old franchise's reads of it stop at the transfer even
-- while it keeps a link for another program of the student.
CREATE FUNCTION sis.transferred_away_from_caller(p_program_enrollment_id uuid) RETURNS boolean
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  RETURN COALESCE((
    SELECT NOT (t.to_tenant_id = ANY (app.tenant_ids())) FROM sis.transfers t
     WHERE t.program_enrollment_id = p_program_enrollment_id AND t.status = 'completed'
     ORDER BY t.approved_at DESC, t.id DESC LIMIT 1), false);
COMMENT ON FUNCTION sis.transferred_away_from_caller(uuid) IS
  'Whether a program enrollment''s latest completed transfer went outside the caller''s tenants (task 30).';

-- The delivering tenant of a course enrollment added after a transfer is
-- the receiving franchise (task 29's TODO(M1-30)); earlier ones keep theirs
-- (D4: history).
CREATE FUNCTION sis.set_transfer_delivering_tenant() RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_to uuid;
BEGIN
  SELECT t.to_tenant_id INTO v_to FROM sis.transfers t
   WHERE t.program_enrollment_id = NEW.program_enrollment_id AND t.status = 'completed'
   ORDER BY t.approved_at DESC, t.id DESC LIMIT 1;
  IF FOUND THEN
    NEW.delivering_tenant_id := v_to;
  END IF;
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION sis.set_transfer_delivering_tenant() IS
  'Makes the receiving franchise the delivering tenant of course enrollments added after a transfer (task 30).';
CREATE TRIGGER set_transfer_delivering_tenant BEFORE INSERT ON sis.course_enrollments
  FOR EACH ROW EXECUTE FUNCTION sis.set_transfer_delivering_tenant();

-- The receiving franchise reads the program enrollment it received, with a
-- current link of its own; never one made or served elsewhere (owner
-- decision 2026-12-24, per-enrollment policy; task 28 left this to task 30).
CREATE POLICY transfer_select ON sis.program_enrollments FOR SELECT TO app_api
  USING ((SELECT sis.transferred_to_caller(program_enrollments.id))
         AND EXISTS (SELECT 1 FROM sis.student_tenant_links l
                      WHERE l.student_id = program_enrollments.student_id
                        AND l.tenant_id = ANY ((SELECT app.tenant_ids())::uuid[])
                        AND l.reason = 'successor'
                        AND l.valid_from <= pg_catalog.now()
                        AND (l.valid_to IS NULL OR l.valid_to > pg_catalog.now())));

-- A transferred program enrollment leaves every franchise it left, even one
-- that keeps a link for another program of the student (the per-enrollment
-- policy of task 28 reads the recruiting tenant and its link only). The
-- student and HQ keep reading it (HQ owns the record). Restrictive: it
-- narrows every app_api read policy of the table.
CREATE POLICY transfer_restrict ON sis.program_enrollments AS RESTRICTIVE FOR SELECT TO app_api
  USING (student_id = (SELECT app.person_id())
         OR (SELECT app.hq_tenant_id()) = ANY ((SELECT app.tenant_ids())::uuid[])
         OR NOT sis.transferred_away_from_caller(program_enrollments.id));

-- ---------------------------------------------------------------------------
-- The worker's notices (owner fn_sis_transfers; app_worker)
-- ---------------------------------------------------------------------------

CREATE FUNCTION sis.pending_transfer_notices(p_limit integer)
  RETURNS TABLE (notice_id uuid, tenant_id uuid)
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
  SELECT n.id, n.tenant_id FROM sis.transfer_notices n
   WHERE n.published_at IS NULL
   ORDER BY n.created_at, n.id
   LIMIT LEAST(GREATEST(COALESCE(p_limit, 100), 1), 500)
$fn$;
COMMENT ON FUNCTION sis.pending_transfer_notices(integer) IS
  'Unpublished transfer notices for the worker (task 30).';

CREATE FUNCTION sis.mark_transfer_notice_published(p_notice_id uuid) RETURNS void
  LANGUAGE sql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
  UPDATE sis.transfer_notices SET published_at = pg_catalog.now()
   WHERE id = p_notice_id AND published_at IS NULL
$fn$;
COMMENT ON FUNCTION sis.mark_transfer_notice_published(uuid) IS
  'Marks a transfer notice published (task 30).';

-- The notice for the notification job, in the notice's tenant: the student
-- to tell, while the transfer is still the latest completed one.
CREATE FUNCTION sis.transfer_notice(p_notice_id uuid)
  RETURNS TABLE (notice_id uuid, tenant_id uuid, student_id uuid, transfer_id uuid,
                 current_transfer boolean)
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
  SELECT n.id, n.tenant_id, n.student_id, n.transfer_id,
         NOT EXISTS (SELECT 1 FROM sis.transfers later
                      JOIN sis.transfers t ON t.id = n.transfer_id
                     WHERE later.program_enrollment_id = t.program_enrollment_id
                       AND later.status = 'completed' AND later.approved_at > t.approved_at)
    FROM sis.transfer_notices n
   WHERE n.id = p_notice_id AND n.tenant_id = ANY (app.tenant_ids())
$fn$;
COMMENT ON FUNCTION sis.transfer_notice(uuid) IS
  'A transfer notice for the notification job, in its own tenant (task 30).';

-- ---------------------------------------------------------------------------
-- Grants, policies and hand-overs
-- ---------------------------------------------------------------------------

GRANT USAGE ON SCHEMA app TO fn_sis_transfers;
GRANT EXECUTE ON FUNCTION app.person_id(), app.tenant_ids(), app.hq_tenant_id(), app.uuidv7()
  TO fn_sis_transfers;
GRANT SELECT ON sis.program_enrollments, sis.students TO fn_sis_transfers;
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
    'sis.transfer.commented', 'sis.transfer.completed', 'sis.transfer.rejected'));

-- Privileges first: the ACL moves with the ownership.
REVOKE ALL ON FUNCTION sis.transfer_comment_deadline(timestamp with time zone) FROM PUBLIC;
REVOKE ALL ON FUNCTION sis.serving_tenant(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION sis.transfer_step(sis.transfers, text, text, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION sis.locked_transfer(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION sis.request_transfer(uuid, uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION sis.answer_transfer(uuid, boolean, text, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION sis.comment_on_transfer(uuid, text, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION sis.move_transfer_links(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION sis.decide_transfer(uuid, boolean, uuid, text, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION sis.student_transfers(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION sis.tenant_transfers(uuid, uuid, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION sis.transfer_gate_facts(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION sis.transferred_to_caller(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION sis.transferred_away_from_caller(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION sis.set_transfer_delivering_tenant() FROM PUBLIC;
REVOKE ALL ON FUNCTION sis.pending_transfer_notices(integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION sis.mark_transfer_notice_published(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION sis.transfer_notice(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION sis.request_transfer(uuid, uuid, uuid) TO app_api;
GRANT EXECUTE ON FUNCTION sis.answer_transfer(uuid, boolean, text, uuid) TO app_api;
GRANT EXECUTE ON FUNCTION sis.comment_on_transfer(uuid, text, uuid) TO app_api;
GRANT EXECUTE ON FUNCTION sis.move_transfer_links(uuid, uuid) TO fn_sis_transfers;
GRANT EXECUTE ON FUNCTION sis.decide_transfer(uuid, boolean, uuid, text, uuid) TO app_api;
GRANT EXECUTE ON FUNCTION sis.student_transfers(uuid, uuid) TO app_api;
GRANT EXECUTE ON FUNCTION sis.tenant_transfers(uuid, uuid, integer) TO app_api;
GRANT EXECUTE ON FUNCTION sis.transfer_gate_facts(uuid) TO app_api;
GRANT EXECUTE ON FUNCTION sis.transferred_to_caller(uuid) TO app_api;
GRANT EXECUTE ON FUNCTION sis.transferred_away_from_caller(uuid) TO app_api;
GRANT EXECUTE ON FUNCTION sis.pending_transfer_notices(integer) TO app_worker;
GRANT EXECUTE ON FUNCTION sis.mark_transfer_notice_published(uuid) TO app_worker;
GRANT EXECUTE ON FUNCTION sis.transfer_notice(uuid) TO app_worker;

-- ALTER ... OWNER TO needs CREATE on the schema for the new owner; granted
-- only for the hand-over and revoked right after.
GRANT CREATE ON SCHEMA sis TO fn_sis_transfers, fn_sis_links;
ALTER FUNCTION sis.transfer_comment_deadline(timestamp with time zone) OWNER TO fn_sis_transfers;
ALTER FUNCTION sis.serving_tenant(uuid) OWNER TO fn_sis_transfers;
ALTER FUNCTION sis.transfer_step(sis.transfers, text, text, uuid) OWNER TO fn_sis_transfers;
ALTER FUNCTION sis.locked_transfer(uuid) OWNER TO fn_sis_transfers;
ALTER FUNCTION sis.request_transfer(uuid, uuid, uuid) OWNER TO fn_sis_transfers;
ALTER FUNCTION sis.answer_transfer(uuid, boolean, text, uuid) OWNER TO fn_sis_transfers;
ALTER FUNCTION sis.comment_on_transfer(uuid, text, uuid) OWNER TO fn_sis_transfers;
ALTER FUNCTION sis.move_transfer_links(uuid, uuid) OWNER TO fn_sis_links;
ALTER FUNCTION sis.decide_transfer(uuid, boolean, uuid, text, uuid) OWNER TO fn_sis_transfers;
ALTER FUNCTION sis.student_transfers(uuid, uuid) OWNER TO fn_sis_transfers;
ALTER FUNCTION sis.tenant_transfers(uuid, uuid, integer) OWNER TO fn_sis_transfers;
ALTER FUNCTION sis.transfer_gate_facts(uuid) OWNER TO fn_sis_transfers;
ALTER FUNCTION sis.transferred_to_caller(uuid) OWNER TO fn_sis_transfers;
ALTER FUNCTION sis.transferred_away_from_caller(uuid) OWNER TO fn_sis_transfers;
ALTER FUNCTION sis.set_transfer_delivering_tenant() OWNER TO fn_sis_transfers;
ALTER FUNCTION sis.pending_transfer_notices(integer) OWNER TO fn_sis_transfers;
ALTER FUNCTION sis.mark_transfer_notice_published(uuid) OWNER TO fn_sis_transfers;
ALTER FUNCTION sis.transfer_notice(uuid) OWNER TO fn_sis_transfers;
REVOKE CREATE ON SCHEMA sis FROM fn_sis_transfers, fn_sis_links;
