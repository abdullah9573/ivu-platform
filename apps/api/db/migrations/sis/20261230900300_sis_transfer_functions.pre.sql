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
-- never names the other franchise; the receiving franchise reads course
-- enrollments it delivers after the transfer, never the program enrollment
-- row itself (it names the recruiting franchise, security review) nor
-- courses another franchise delivered. sis.transferred_away_from_caller()
-- backs a restrictive policy that hides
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
  v_from := sis.serving_tenant(p_program_enrollment_id);
  -- The serving franchise still holds the student's link: a franchise that
  -- exited (its links closed, HQ teaches out) is not the sending side; a
  -- transfer of a taught-out student is a later task.
  PERFORM 1 FROM sis.student_tenant_links l
   WHERE l.student_id = v_enrollment.student_id AND l.tenant_id = v_from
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
  IF v_transfer.requested_by = app.person_id() THEN
    RAISE EXCEPTION 'sis.transfer_self_approval: the requester never answers the transfer'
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
   WHERE t.id = p_transfer_id AND t.status = 'completed' AND t.completed_at = pg_catalog.now();
  IF NOT FOUND THEN
    RAISE EXCEPTION 'sis.link_source_invalid: no transfer completed in this transaction'
      USING ERRCODE = '42501';
  END IF;
  -- The student record's lock (advisory key 37, as enrollment and
  -- core.link_student() take it): a concurrent enrollment never interleaves,
  -- and every statement below reads a snapshot taken after it (READ
  -- COMMITTED), so the check of the other programs is fresh (security
  -- review: write skew).
  PERFORM pg_catalog.pg_advisory_xact_lock(73868537,
                                           pg_catalog.hashtext(v_transfer.student_id::text));
  PERFORM sis.open_student_link(v_transfer.student_id, v_transfer.to_tenant_id, 'successor',
                                'transfer', v_transfer.id, p_correlation_id);
  -- The transferred program is served by the receiving franchise now (this
  -- transaction completed it), so only another program can keep the link.
  IF NOT sis.tenant_serves_student(v_transfer.student_id, v_transfer.from_tenant_id) THEN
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

-- Whether the transfer may complete now: the program enrollment is still
-- active, the sending franchise still serves it (no other transfer moved
-- it meanwhile, security review) and the receiving authorization is
-- current and matches the program version, country and delivery mode the
-- student studies under (HEF-01; the API ran the gate, this checks again).
-- Returns the refusal code, or NULL.
CREATE FUNCTION sis.transfer_completion_refusal(p_transfer sis.transfers,
                                                p_authorization_id uuid) RETURNS text
  LANGUAGE plpgsql
  STABLE
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_enrollment record;
BEGIN
  SELECT e.status, e.program_version_id, a.country_code, a.delivery_mode INTO v_enrollment
    FROM sis.program_enrollments e
    JOIN compliance.program_authorizations a ON a.id = e.program_authorization_id
   WHERE e.id = p_transfer.program_enrollment_id;
  IF NOT FOUND OR v_enrollment.status <> 'active' THEN
    RETURN 'sis.program_enrollment_not_active';
  END IF;
  IF sis.serving_tenant(p_transfer.program_enrollment_id) IS DISTINCT FROM p_transfer.from_tenant_id
  THEN
    RETURN 'sis.transfer_stale';
  END IF;
  PERFORM 1 FROM compliance.program_authorizations a
   WHERE a.id = p_authorization_id AND a.program_version_id = v_enrollment.program_version_id
     AND a.country_code = v_enrollment.country_code
     AND a.delivery_mode = v_enrollment.delivery_mode
     AND a.valid_from <= pg_catalog.now()
     AND (a.valid_to IS NULL OR a.valid_to > pg_catalog.now());
  IF NOT FOUND THEN
    RETURN 'sis.gate_required';
  END IF;
  RETURN NULL;
END
$fn$;
COMMENT ON FUNCTION sis.transfer_completion_refusal(sis.transfers, uuid) IS
  'Why a transfer may not complete now, or NULL (HEF-01, OPS-06; task 30); for fn_sis_transfers only.';

-- Completes an approved (or just approved) transfer now: the links move
-- (fn_sis_links), the student's notice is queued, the timeline and audit
-- record it. The caller holds the transfer's row lock.
CREATE FUNCTION sis.complete_transfer(p_transfer_id uuid, p_correlation_id uuid) RETURNS void
  LANGUAGE plpgsql
  VOLATILE
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_transfer sis.transfers;
BEGIN
  UPDATE sis.transfers SET status = 'completed', completed_at = pg_catalog.now()
   WHERE id = p_transfer_id
  RETURNING * INTO v_transfer;
  PERFORM sis.move_transfer_links(p_transfer_id, p_correlation_id);
  INSERT INTO sis.transfer_notices (tenant_id, transfer_id, student_id)
  VALUES (v_transfer.to_tenant_id, v_transfer.id, v_transfer.student_id);
  PERFORM sis.transfer_step(v_transfer, 'completed', NULL, p_correlation_id);
END
$fn$;
COMMENT ON FUNCTION sis.complete_transfer(uuid, uuid) IS
  'Completes a transfer now: links, notice, timeline and audit (task 30); for fn_sis_transfers only.';

CREATE FUNCTION sis.decide_transfer(p_transfer_id uuid, p_approve boolean,
                                    p_receiving_authorization_id uuid,
                                    p_effective_at timestamptz, p_reason_code text,
                                    p_correlation_id uuid)
  RETURNS void
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_transfer sis.transfers;
  v_refusal text;
  v_effective timestamptz;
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
    -- Separation of duties: nobody who acted for a franchise approves.
    IF v_transfer.accepted_by = app.person_id()
       OR v_transfer.sender_commented_by IS NOT DISTINCT FROM app.person_id() THEN
      RAISE EXCEPTION 'sis.transfer_self_approval: a franchise party never approves the transfer'
        USING ERRCODE = '42501';
    END IF;
    -- The sending franchise has had its say, or its time is up; it cannot
    -- block the transfer (owner decision 2026-12-19).
    IF v_transfer.sender_comment_code IS NULL AND pg_catalog.now() < v_transfer.comment_deadline THEN
      RAISE EXCEPTION 'sis.transfer_comment_window_open: the sending franchise may still comment'
        USING ERRCODE = 'check_violation';
    END IF;
    -- Effective now, or on a later day within a year (OPS-06 "with
    -- effective dates"); a day in the past means now.
    v_effective := GREATEST(COALESCE(p_effective_at, pg_catalog.now()), pg_catalog.now());
    IF v_effective > pg_catalog.now() + interval '366 days' THEN
      RAISE EXCEPTION 'sis.transfer_effective_invalid: the effective day is within a year'
        USING ERRCODE = '22023';
    END IF;
    v_refusal := sis.transfer_completion_refusal(v_transfer, p_receiving_authorization_id);
    IF v_refusal IS NOT NULL THEN
      RAISE EXCEPTION '%: the transfer cannot be approved now', v_refusal
        USING ERRCODE = 'check_violation';
    END IF;
    UPDATE sis.transfers
       SET status = 'approved', approved_by = app.person_id(), approved_at = pg_catalog.now(),
           effective_at = v_effective, receiving_authorization_id = p_receiving_authorization_id
     WHERE id = p_transfer_id
    RETURNING * INTO v_transfer;
    PERFORM sis.transfer_step(v_transfer, 'approved', NULL, p_correlation_id);
    IF v_effective <= pg_catalog.now() THEN
      PERFORM sis.complete_transfer(p_transfer_id, p_correlation_id);
    END IF;
  ELSE
    IF v_transfer.status NOT IN ('requested', 'accepted', 'approved') THEN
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
COMMENT ON FUNCTION sis.decide_transfer(uuid, boolean, uuid, timestamp with time zone, text, uuid) IS
  'A second HQ registrar approves (effective now or on a later day) or rejects a transfer (owner decision 2026-12-19; OPS-06; task 30).';

-- The worker completes approved transfers whose effective day has come, as
-- the system (owner fn_sis_transfers; app_worker). A transfer that may not
-- complete now (the program ended, another transfer moved it, the
-- authorization lapsed) stays approved for HQ to reject; at most p_limit
-- per call. Returns how many it completed.
CREATE FUNCTION sis.complete_due_transfers(p_limit integer) RETURNS integer
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_transfer sis.transfers;
  v_count integer := 0;
BEGIN
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 500 THEN
    RAISE EXCEPTION 'sis.request_invalid: the batch size is 1 to 500'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF app.person_id() IS NOT NULL THEN
    RAISE EXCEPTION 'sis.permission_denied: only the worker completes due transfers'
      USING ERRCODE = '42501';
  END IF;
  FOR v_transfer IN
    SELECT t.* FROM sis.transfers t
     WHERE t.status = 'approved' AND t.effective_at <= pg_catalog.now()
     ORDER BY t.effective_at, t.id
     LIMIT p_limit
       FOR UPDATE SKIP LOCKED
  LOOP
    PERFORM pg_catalog.pg_advisory_xact_lock(73868537,
                                             pg_catalog.hashtext(v_transfer.student_id::text));
    IF sis.transfer_completion_refusal(v_transfer, v_transfer.receiving_authorization_id) IS NULL
    THEN
      PERFORM sis.complete_transfer(v_transfer.id, NULL);
      v_count := v_count + 1;
    END IF;
  END LOOP;
  RETURN v_count;
END
$fn$;
COMMENT ON FUNCTION sis.complete_due_transfers(integer) IS
  'Completes approved transfers whose effective day has come (OPS-06; task 30); for the worker.';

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

-- Whether a program enrollment was transferred away from the caller's
-- tenants: its latest completed transfer went to a tenant outside the
-- caller's scope, and a tenant of the caller has (or had) a link to the
-- student. The old franchise's reads of it stop at the transfer even while
-- it keeps a link for another program of the student. False for a caller
-- with no tenant (a student or applicant: the self rule decides), so the
-- helper tells nobody else that a transfer happened (security review).
CREATE FUNCTION sis.transferred_away_from_caller(p_program_enrollment_id uuid) RETURNS boolean
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  RETURN COALESCE(pg_catalog.cardinality(app.tenant_ids()), 0) > 0
    AND COALESCE((
      SELECT NOT (t.to_tenant_id = ANY (app.tenant_ids()))
             AND EXISTS (SELECT 1 FROM sis.student_tenant_links l
                          WHERE l.student_id = t.student_id
                            AND l.tenant_id = ANY (app.tenant_ids()))
        FROM sis.transfers t
       WHERE t.program_enrollment_id = p_program_enrollment_id AND t.status = 'completed'
       ORDER BY t.completed_at DESC, t.id DESC LIMIT 1), false);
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
   ORDER BY t.completed_at DESC, t.id DESC LIMIT 1;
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

-- A transferred program enrollment leaves every franchise it left, even one
-- that keeps a link for another program of the student (the per-enrollment
-- policy of task 28 reads the recruiting tenant and its link only). The
-- student keeps reading it; HQ reads it through app_api_hq or its
-- definers, and through app_api only as the teach-out server of the
-- student (HQ membership alone exempts nothing, security review).
-- Restrictive: it narrows every app_api read policy of the table.
CREATE POLICY transfer_restrict ON sis.program_enrollments AS RESTRICTIVE FOR SELECT TO app_api
  USING (student_id = (SELECT app.person_id())
         OR ((SELECT app.hq_tenant_id()) = ANY ((SELECT app.tenant_ids())::uuid[])
             AND EXISTS (SELECT 1 FROM sis.student_tenant_links l
                          WHERE l.student_id = program_enrollments.student_id
                            AND l.tenant_id = (SELECT app.hq_tenant_id())
                            AND l.reason IN ('teach_out', 'successor')
                            AND l.valid_from <= pg_catalog.now()
                            AND (l.valid_to IS NULL OR l.valid_to > pg_catalog.now())))
         OR NOT sis.transferred_away_from_caller(program_enrollments.id));

-- The course enrollments of a transferred program enrollment follow it: a
-- franchise it left never reads them, even one keeping a link for another
-- program (security review). Section memberships and the status history
-- read through these tables, so they follow too.
CREATE POLICY transfer_restrict ON sis.course_enrollments AS RESTRICTIVE FOR SELECT TO app_api
  USING (student_id = (SELECT app.person_id())
         OR ((SELECT app.hq_tenant_id()) = ANY ((SELECT app.tenant_ids())::uuid[])
             AND EXISTS (SELECT 1 FROM sis.student_tenant_links l
                          WHERE l.student_id = course_enrollments.student_id
                            AND l.tenant_id = (SELECT app.hq_tenant_id())
                            AND l.reason IN ('teach_out', 'successor')
                            AND l.valid_from <= pg_catalog.now()
                            AND (l.valid_to IS NULL OR l.valid_to > pg_catalog.now())))
         OR NOT sis.transferred_away_from_caller(course_enrollments.program_enrollment_id));

-- Whether a tenant serves a program of the student, in any status: the
-- receiving franchise of the program's latest completed transfer, else the
-- tenant that enrolled the student. A franchise keeps its link for a
-- program it delivered and that never moved, also once that program ended
-- (its earned record stays reachable, domain review); only the programs
-- that moved away stop counting (owner fn_sis_links; internal).
CREATE FUNCTION sis.tenant_serves_student(p_student_id uuid, p_tenant_id uuid) RETURNS boolean
  LANGUAGE sql
  STABLE
  SET search_path = pg_catalog, pg_temp
  RETURN EXISTS (
    SELECT 1 FROM sis.program_enrollments e
     WHERE e.student_id = p_student_id
       AND COALESCE(
             (SELECT t.to_tenant_id FROM sis.transfers t
               WHERE t.program_enrollment_id = e.id AND t.status = 'completed'
               ORDER BY t.completed_at DESC, t.id DESC LIMIT 1),
             e.enrolled_via_tenant_id) = p_tenant_id);
COMMENT ON FUNCTION sis.tenant_serves_student(uuid, uuid) IS
  'Whether a tenant serves a program of the student, in any status (task 30); for fn_sis_links only.';

-- The repair of the link move (owner fn_sis_links; app_worker): closes a
-- `delivering` or `successor` link of a tenant that a completed transfer of
-- the student left, once that tenant serves no program of the student (a
-- race the student lock missed, or a link written outside the link move). Under the student record's lock,
-- each candidate checked again; at most p_limit links per call. Returns how
-- many it closed.
CREATE FUNCTION sis.repair_transfer_links(p_limit integer) RETURNS integer
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_link record;
  v_count integer := 0;
BEGIN
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 1000 THEN
    RAISE EXCEPTION 'sis.repair_limit: the batch size is 1 to 1000'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  -- Candidates already meet the rule, so a batch never stalls on links
  -- that stay; each is checked again under the lock.
  FOR v_link IN
    SELECT l.id, l.student_id, l.tenant_id
      FROM sis.student_tenant_links l
     WHERE l.reason IN ('delivering', 'successor') AND l.valid_to IS NULL
       AND EXISTS (SELECT 1 FROM sis.transfers t
                    WHERE t.student_id = l.student_id AND t.from_tenant_id = l.tenant_id
                      AND t.status = 'completed')
       AND NOT sis.tenant_serves_student(l.student_id, l.tenant_id)
     ORDER BY l.student_id, l.id
     LIMIT p_limit
  LOOP
    PERFORM pg_catalog.pg_advisory_xact_lock(73868537,
                                             pg_catalog.hashtext(v_link.student_id::text));
    IF NOT sis.tenant_serves_student(v_link.student_id, v_link.tenant_id)
       AND sis.close_student_link(v_link.id, 'student_transfer', NULL) THEN
      v_count := v_count + 1;
    END IF;
  END LOOP;
  RETURN v_count;
END
$fn$;
COMMENT ON FUNCTION sis.repair_transfer_links(integer) IS
  'Closes links of a tenant a completed transfer left once it serves no active program of the student (task 30); for the worker.';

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
                       AND later.status = 'completed' AND later.completed_at > t.completed_at)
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
REVOKE ALL ON FUNCTION sis.transfer_comment_deadline(timestamp with time zone) FROM PUBLIC;
REVOKE ALL ON FUNCTION sis.serving_tenant(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION sis.transfer_step(sis.transfers, text, text, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION sis.locked_transfer(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION sis.request_transfer(uuid, uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION sis.answer_transfer(uuid, boolean, text, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION sis.comment_on_transfer(uuid, text, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION sis.move_transfer_links(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION sis.tenant_serves_student(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION sis.repair_transfer_links(integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION sis.transfer_completion_refusal(sis.transfers, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION sis.complete_transfer(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION sis.decide_transfer(uuid, boolean, uuid, timestamp with time zone, text, uuid)
  FROM PUBLIC;
REVOKE ALL ON FUNCTION sis.complete_due_transfers(integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION sis.student_transfers(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION sis.tenant_transfers(uuid, uuid, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION sis.transfer_gate_facts(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION sis.transferred_away_from_caller(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION sis.set_transfer_delivering_tenant() FROM PUBLIC;
REVOKE ALL ON FUNCTION sis.pending_transfer_notices(integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION sis.mark_transfer_notice_published(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION sis.transfer_notice(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION sis.request_transfer(uuid, uuid, uuid) TO app_api;
GRANT EXECUTE ON FUNCTION sis.answer_transfer(uuid, boolean, text, uuid) TO app_api;
GRANT EXECUTE ON FUNCTION sis.comment_on_transfer(uuid, text, uuid) TO app_api;
GRANT EXECUTE ON FUNCTION sis.move_transfer_links(uuid, uuid) TO fn_sis_transfers;
GRANT EXECUTE ON FUNCTION sis.repair_transfer_links(integer) TO app_worker;
GRANT EXECUTE ON FUNCTION sis.decide_transfer(uuid, boolean, uuid, timestamp with time zone, text,
                                             uuid) TO app_api;
GRANT EXECUTE ON FUNCTION sis.complete_due_transfers(integer) TO app_worker;
GRANT EXECUTE ON FUNCTION sis.student_transfers(uuid, uuid) TO app_api;
GRANT EXECUTE ON FUNCTION sis.tenant_transfers(uuid, uuid, integer) TO app_api;
GRANT EXECUTE ON FUNCTION sis.transfer_gate_facts(uuid) TO app_api;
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
ALTER FUNCTION sis.tenant_serves_student(uuid, uuid) OWNER TO fn_sis_links;
ALTER FUNCTION sis.repair_transfer_links(integer) OWNER TO fn_sis_links;
ALTER FUNCTION sis.transfer_completion_refusal(sis.transfers, uuid) OWNER TO fn_sis_transfers;
ALTER FUNCTION sis.complete_transfer(uuid, uuid) OWNER TO fn_sis_transfers;
ALTER FUNCTION sis.decide_transfer(uuid, boolean, uuid, timestamp with time zone, text, uuid)
  OWNER TO fn_sis_transfers;
ALTER FUNCTION sis.complete_due_transfers(integer) OWNER TO fn_sis_transfers;
ALTER FUNCTION sis.student_transfers(uuid, uuid) OWNER TO fn_sis_transfers;
ALTER FUNCTION sis.tenant_transfers(uuid, uuid, integer) OWNER TO fn_sis_transfers;
ALTER FUNCTION sis.transfer_gate_facts(uuid) OWNER TO fn_sis_transfers;
ALTER FUNCTION sis.transferred_away_from_caller(uuid) OWNER TO fn_sis_transfers;
ALTER FUNCTION sis.set_transfer_delivering_tenant() OWNER TO fn_sis_transfers;
ALTER FUNCTION sis.pending_transfer_notices(integer) OWNER TO fn_sis_transfers;
ALTER FUNCTION sis.mark_transfer_notice_published(uuid) OWNER TO fn_sis_transfers;
ALTER FUNCTION sis.transfer_notice(uuid) OWNER TO fn_sis_transfers;
REVOKE CREATE ON SCHEMA sis FROM fn_sis_transfers, fn_sis_links;
