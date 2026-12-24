-- The approval and completion of student transfers (Milestone 1 task 30;
-- SRS OPS-06 "with effective dates", HEF-01; owner decision 2026-12-19;
-- database design D3, D4; decision log 2026-12-24, task 30; security and
-- domain reviews): sis.decide_transfer() (a second registrar approves,
-- effective now or later, or rejects), the completion checks and step, the
-- worker's due transfers (it runs the enrollment gate again first) and
-- the link move (owner fn_sis_links).
--
-- migration-safety: allow GRANT, SECURITY_DEFINER, OWNER_TO -- reason: definers owned by the NOLOGIN fn_sis_transfers and fn_sis_links (D3), executable only as FUNCTION_GRANTS lists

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
  -- The sending franchise still holds its link (it did not exit meanwhile).
  PERFORM 1 FROM sis.student_tenant_links l
   WHERE l.student_id = p_transfer.student_id AND l.tenant_id = p_transfer.from_tenant_id
     AND l.reason IN ('delivering', 'successor') AND l.valid_to IS NULL;
  IF NOT FOUND THEN
    RETURN 'sis.transfer_source_not_serving';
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

-- The approval of a locked transfer by the calling registrar (the caller of
-- sis.decide_transfer() checked the code): four eyes and separation of
-- duties, the comment window, the effective day and the completion checks;
-- completes it at once when effective now.
CREATE FUNCTION sis.approve_transfer(p_transfer sis.transfers, p_authorization_id uuid,
                                     p_effective_at timestamptz, p_correlation_id uuid)
  RETURNS void
  LANGUAGE plpgsql
  VOLATILE
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_transfer sis.transfers := p_transfer;
  v_refusal text;
  v_effective timestamptz;
BEGIN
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
  v_refusal := sis.transfer_completion_refusal(v_transfer, p_authorization_id);
  IF v_refusal IS NOT NULL THEN
    RAISE EXCEPTION '%: the transfer cannot be approved now', v_refusal
      USING ERRCODE = 'check_violation';
  END IF;
  UPDATE sis.transfers
     SET status = 'approved', approved_by = app.person_id(), approved_at = pg_catalog.now(),
         effective_at = v_effective, receiving_authorization_id = p_authorization_id
   WHERE id = v_transfer.id
  RETURNING * INTO v_transfer;
  PERFORM sis.transfer_step(v_transfer, 'approved', NULL, p_correlation_id);
  IF v_effective <= pg_catalog.now() THEN
    PERFORM sis.complete_transfer(v_transfer.id, p_correlation_id);
  END IF;
END
$fn$;
COMMENT ON FUNCTION sis.approve_transfer(sis.transfers, uuid, timestamp with time zone, uuid) IS
  'Approves a locked transfer for the calling registrar, effective now or later (task 30); for fn_sis_transfers only.';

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
    PERFORM sis.approve_transfer(v_transfer, p_receiving_authorization_id, p_effective_at,
                                 p_correlation_id);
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

-- The approved transfers whose effective day has come, for the worker
-- (owner fn_sis_transfers; app_worker), after a cursor, with the facts the
-- enrollment gate needs for the receiving franchise: the worker runs the
-- gate again before each completion (a franchise suspended or exited since
-- the approval is refused, HEF-01, security review).
CREATE FUNCTION sis.due_transfers(p_after_effective_at timestamptz, p_after_id uuid,
                                  p_limit integer)
  RETURNS TABLE (transfer_id uuid, student_id uuid, effective_at timestamptz, to_tenant_id uuid,
                 program_version_id uuid, country_code text, delivery_mode text)
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
  SELECT t.id, t.student_id, t.effective_at, t.to_tenant_id, e.program_version_id,
         a.country_code::text,
         a.delivery_mode::text
    FROM sis.transfers t
    JOIN sis.program_enrollments e ON e.id = t.program_enrollment_id
    JOIN compliance.program_authorizations a ON a.id = e.program_authorization_id
   WHERE t.status = 'approved' AND t.effective_at <= pg_catalog.now()
     AND (t.completion_checked_at IS NULL
          OR t.completion_checked_at <= pg_catalog.now() - interval '1 day')
     AND (p_after_effective_at IS NULL
          OR (t.effective_at, t.id) > (p_after_effective_at, p_after_id))
   ORDER BY t.effective_at, t.id
   LIMIT LEAST(GREATEST(COALESCE(p_limit, 100), 1), 500)
$fn$;
COMMENT ON FUNCTION sis.due_transfers(timestamp with time zone, uuid, integer) IS
  'Approved transfers whose effective day has come, with their gate facts, for the worker (task 30).';

-- The worker found a due transfer unable to complete (the gate refused
-- the receiving franchise, or a completion check failed): it is checked
-- again a day later, so one stuck transfer never floods the audit with
-- gate refusals (security review). For the worker only.
CREATE FUNCTION sis.note_transfer_refusal(p_transfer_id uuid) RETURNS void
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF app.person_id() IS NOT NULL THEN
    RAISE EXCEPTION 'sis.permission_denied: only the worker notes a refused completion'
      USING ERRCODE = '42501';
  END IF;
  UPDATE sis.transfers SET completion_checked_at = pg_catalog.now()
   WHERE id = p_transfer_id AND status = 'approved';
END
$fn$;
COMMENT ON FUNCTION sis.note_transfer_refusal(uuid) IS
  'Marks a due transfer as checked and refused, to try again a day later (task 30); for the worker.';

-- The worker completes one due transfer as the system, with the
-- authorization the gate just gave for the receiving franchise. Returns
-- NULL when completed, else why it may not complete now (it stays approved
-- for HQ to reject; the worker alerts once it is overdue). One transfer per
-- transaction, so one bad row never holds the others back.
CREATE FUNCTION sis.complete_due_transfer(p_transfer_id uuid, p_authorization_id uuid)
  RETURNS text
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_transfer sis.transfers;
  v_refusal text;
BEGIN
  IF app.person_id() IS NOT NULL THEN
    RAISE EXCEPTION 'sis.permission_denied: only the worker completes due transfers'
      USING ERRCODE = '42501';
  END IF;
  SELECT t.* INTO v_transfer FROM sis.transfers t
   WHERE t.id = p_transfer_id AND t.status = 'approved' AND t.effective_at <= pg_catalog.now()
     FOR UPDATE SKIP LOCKED;
  IF NOT FOUND THEN
    RETURN 'sis.transfer_not_open';
  END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(73868537,
                                           pg_catalog.hashtext(v_transfer.student_id::text));
  v_refusal := sis.transfer_completion_refusal(v_transfer, p_authorization_id);
  IF v_refusal IS NULL THEN
    PERFORM sis.complete_transfer(p_transfer_id, NULL);
  ELSE
    PERFORM sis.note_transfer_refusal(p_transfer_id);
  END IF;
  RETURN v_refusal;
END
$fn$;
COMMENT ON FUNCTION sis.complete_due_transfer(uuid, uuid) IS
  'Completes one due transfer with the gate''s fresh authorization, or says why not (OPS-06, HEF-01; task 30); for the worker.';

-- Privileges first: the ACL moves with the ownership.
REVOKE ALL ON FUNCTION sis.approve_transfer(sis.transfers, uuid, timestamp with time zone, uuid)
  FROM PUBLIC;
REVOKE ALL ON FUNCTION sis.move_transfer_links(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION sis.transfer_completion_refusal(sis.transfers, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION sis.complete_transfer(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION sis.decide_transfer(uuid, boolean, uuid, timestamp with time zone, text, uuid)
  FROM PUBLIC;
REVOKE ALL ON FUNCTION sis.due_transfers(timestamp with time zone, uuid, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION sis.complete_due_transfer(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION sis.note_transfer_refusal(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION sis.move_transfer_links(uuid, uuid) TO fn_sis_transfers;
GRANT EXECUTE ON FUNCTION sis.decide_transfer(uuid, boolean, uuid, timestamp with time zone, text,
                                             uuid) TO app_api;
GRANT EXECUTE ON FUNCTION sis.due_transfers(timestamp with time zone, uuid, integer) TO app_worker;
GRANT EXECUTE ON FUNCTION sis.complete_due_transfer(uuid, uuid) TO app_worker;
GRANT EXECUTE ON FUNCTION sis.note_transfer_refusal(uuid) TO app_worker;

-- ALTER ... OWNER TO needs CREATE on the schema for the new owner; granted
-- only for the hand-over and revoked right after.
GRANT CREATE ON SCHEMA sis TO fn_sis_links, fn_sis_transfers;
ALTER FUNCTION sis.move_transfer_links(uuid, uuid) OWNER TO fn_sis_links;
ALTER FUNCTION sis.transfer_completion_refusal(sis.transfers, uuid) OWNER TO fn_sis_transfers;
ALTER FUNCTION sis.complete_transfer(uuid, uuid) OWNER TO fn_sis_transfers;
ALTER FUNCTION sis.approve_transfer(sis.transfers, uuid, timestamp with time zone, uuid)
  OWNER TO fn_sis_transfers;
ALTER FUNCTION sis.decide_transfer(uuid, boolean, uuid, timestamp with time zone, text, uuid)
  OWNER TO fn_sis_transfers;
ALTER FUNCTION sis.due_transfers(timestamp with time zone, uuid, integer) OWNER TO fn_sis_transfers;
ALTER FUNCTION sis.complete_due_transfer(uuid, uuid) OWNER TO fn_sis_transfers;
ALTER FUNCTION sis.note_transfer_refusal(uuid) OWNER TO fn_sis_transfers;
REVOKE CREATE ON SCHEMA sis FROM fn_sis_links, fn_sis_transfers;
