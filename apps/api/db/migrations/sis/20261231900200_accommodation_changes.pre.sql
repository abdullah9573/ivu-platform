-- Ending and correcting an accommodation (Milestone 1 task 67c; SRS
-- CMS-SIS-01, NFR-06; owner decision 2026-12-24; data model 2.16; database
-- design D3, D8, D12, D15; decision log 2026-12-24, task 67c).
--
-- Definers owned by the NOLOGIN fn_sis_accommodations, run by app_api:
-- - sis.end_accommodation(): an accommodation stops applying now (one
--   append-only ending row with a reason code);
-- - sis.replace_accommodation(): a correction, a new row that names the row
--   it replaces (same case), and an ending `replaced` of the old row, in one
--   transaction;
-- - sis.student_accommodations_v2(): the task 67 read with the ending, the
--   replaced row and whether the row's key was destroyed (the task 67 read
--   stays as it was; never CREATE OR REPLACE).
-- Who may change one (owner decision 2026-12-24): the HQ support
-- specialist who holds the accommodation's own case now (p_ticket_id; task
-- 55's checks through services.agreed_accessibility_case()), or the HQ
-- registrar, who holds both `sis.record.manage` and a standard grant of
-- `sis.accommodation.read` (p_student_id). Exactly one of the two is given,
-- and it must match the row, so a caller never learns about an
-- accommodation of another case or student (a mismatch is "not found").
-- Never the student's own (no self-approval). Every change is audited with
-- codes and ids only, never the type or the details (D12, D15).
--
-- migration-safety: allow GRANT, SECURITY_DEFINER, OWNER_TO, AUDIT_SCHEMA -- reason: definers owned by the NOLOGIN fn_sis_accommodations (D3), executable only by app_api as FUNCTION_GRANTS lists; their audit events need the owner's insert policy on audit.events limited to their three new actions on HQ's stream (D12)

-- The caller may change this accommodation; returns the row or raises.
CREATE FUNCTION sis.accommodation_for_change(p_accommodation_id uuid, p_student_id uuid,
                                             p_ticket_id uuid)
  RETURNS sensitive.accommodations
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_me uuid := app.person_id();
  v_row sensitive.accommodations;
BEGIN
  IF v_me IS NULL OR (p_student_id IS NULL) = (p_ticket_id IS NULL) THEN
    RAISE EXCEPTION 'sis.request_invalid: give either the student or the case'
      USING ERRCODE = '22023';
  END IF;
  IF p_ticket_id IS NOT NULL THEN
    IF core.caller_holds_record_permission('services.sensitive_case.handle') IS NOT TRUE THEN
      RAISE EXCEPTION 'sis.permission_denied: the specialist who holds the case changes it'
        USING ERRCODE = '42501';
    END IF;
    -- The specialist holds the agreed case now (raises services' codes).
    PERFORM 1 FROM services.agreed_accessibility_case(p_ticket_id);
  ELSIF core.caller_holds_record_permission('sis.record.manage') IS NOT TRUE
        OR core.caller_holds_record_permission('sis.accommodation.read') IS NOT TRUE THEN
    RAISE EXCEPTION 'sis.permission_denied: the HQ registrar changes an accommodation'
      USING ERRCODE = '42501';
  END IF;
  SELECT a.* INTO v_row FROM sensitive.accommodations a
   WHERE a.id = p_accommodation_id
     AND (a.student_id = p_student_id OR a.source_ticket_id = p_ticket_id);
  IF NOT FOUND THEN
    RAISE EXCEPTION 'sis.accommodation_not_found: no such accommodation' USING ERRCODE = 'P0002';
  END IF;
  IF v_row.student_id = v_me THEN
    RAISE EXCEPTION 'sis.self_approval: never your own accommodation' USING ERRCODE = '42501';
  END IF;
  PERFORM 1 FROM sensitive.accommodation_endings e WHERE e.accommodation_id = v_row.id;
  IF FOUND OR (v_row.valid_to IS NOT NULL AND v_row.valid_to <= pg_catalog.now()) THEN
    RAISE EXCEPTION 'sis.accommodation_ended: the accommodation no longer applies'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN v_row;
END
$fn$;
COMMENT ON FUNCTION sis.accommodation_for_change(uuid, uuid, uuid) IS
  'The accommodation the specialist holding its case or the HQ registrar may change, or a fixed refusal (task 67c).';

CREATE FUNCTION sis.end_accommodation(p_accommodation_id uuid, p_student_id uuid,
                                      p_ticket_id uuid, p_reason_code text,
                                      p_correlation_id uuid)
  RETURNS void
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_row sensitive.accommodations;
BEGIN
  IF p_reason_code IS NULL OR p_reason_code NOT IN ('no_longer_needed', 'recorded_in_error') THEN
    RAISE EXCEPTION 'sis.request_invalid: an ending needs a known reason' USING ERRCODE = '22023';
  END IF;
  v_row := sis.accommodation_for_change(p_accommodation_id, p_student_id, p_ticket_id);
  INSERT INTO sensitive.accommodation_endings (accommodation_id, student_id, reason_code, ended_by)
  VALUES (v_row.id, v_row.student_id, p_reason_code, app.person_id());
  INSERT INTO audit.events (tenant_id, occurred_at, schema_version, category, action, outcome,
                            reason_code, severity, actor_type, actor_id, target_type, target_id,
                            target_tenant_id, correlation_id)
  VALUES (app.hq_tenant_id(), pg_catalog.now(), 1, 'academic', 'sis.accommodation.ended',
          'success', p_reason_code, 'medium', 'person', app.person_id(), 'sis.accommodation',
          v_row.id, app.hq_tenant_id(), p_correlation_id);
END
$fn$;
COMMENT ON FUNCTION sis.end_accommodation(uuid, uuid, uuid, text, uuid) IS
  'Ends an accommodation now, with a reason code (task 67c; CMS-SIS-01).';

CREATE FUNCTION sis.replace_accommodation(p_accommodation_id uuid, p_student_id uuid,
                                          p_ticket_id uuid, p_accommodation_type text,
                                          p_dek_id uuid, p_details_enc bytea,
                                          p_valid_to timestamptz, p_correlation_id uuid)
  RETURNS uuid
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_row sensitive.accommodations;
  v_extra integer;
  v_id uuid;
BEGIN
  v_row := sis.accommodation_for_change(p_accommodation_id, p_student_id, p_ticket_id);
  SELECT t.extra_time_bp INTO v_extra
    FROM ref.accommodation_types t
   WHERE t.code = p_accommodation_type AND t.status = 'active';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'sis.accommodation_type_unknown: no active accommodation type with this code'
      USING ERRCODE = 'check_violation';
  END IF;
  IF p_dek_id IS NULL OR (p_valid_to IS NOT NULL AND p_valid_to <= pg_catalog.now()) THEN
    RAISE EXCEPTION 'sis.request_invalid: a data key and a future end are needed'
      USING ERRCODE = '22023';
  END IF;
  -- The ending first: its primary key lets only one change of the row win.
  INSERT INTO sensitive.accommodation_endings (accommodation_id, student_id, reason_code, ended_by)
  VALUES (v_row.id, v_row.student_id, 'replaced', app.person_id());
  INSERT INTO sensitive.accommodations (student_id, accommodation_type, extra_time_bp, dek_id,
                                        details_enc, source_ticket_id, source_ticket_tenant_id,
                                        approved_by, valid_to, replaces_id)
  VALUES (v_row.student_id, p_accommodation_type, v_extra, p_dek_id, p_details_enc,
          v_row.source_ticket_id, v_row.source_ticket_tenant_id, app.person_id(), p_valid_to,
          v_row.id)
  RETURNING id INTO v_id;
  INSERT INTO audit.events (tenant_id, occurred_at, schema_version, category, action, outcome,
                            reason_code, severity, actor_type, actor_id, target_type, target_id,
                            target_tenant_id, correlation_id)
  VALUES (app.hq_tenant_id(), pg_catalog.now(), 1, 'academic', 'sis.accommodation.replaced',
          'success', CASE WHEN p_ticket_id IS NULL THEN 'registrar' ELSE 'specialist' END,
          'medium', 'person', app.person_id(), 'sis.accommodation', v_id, app.hq_tenant_id(),
          p_correlation_id);
  RETURN v_id;
END
$fn$;
COMMENT ON FUNCTION sis.replace_accommodation(uuid, uuid, uuid, text, uuid, bytea, timestamp with time zone, uuid) IS
  'Corrects an accommodation: a new row naming the one it replaces, which ends as replaced (task 67c).';

CREATE FUNCTION sis.student_accommodations_v2(p_student_id uuid, p_correlation_id uuid)
  RETURNS TABLE (id uuid, accommodation_type text, label text, extra_time_bp integer,
                 dek_id uuid, details_enc bytea, valid_from timestamptz, valid_to timestamptz,
                 replaces_id uuid, ended_at timestamptz, end_reason text, key_destroyed boolean)
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
#variable_conflict use_column
DECLARE
  v_me uuid := app.person_id();
  v_self boolean;
BEGIN
  v_self := p_student_id IS NOT NULL AND v_me IS NOT NULL AND v_me = p_student_id;
  IF NOT v_self AND core.caller_holds_record_permission('sis.accommodation.read') IS NOT TRUE THEN
    RAISE EXCEPTION 'sis.permission_denied: the student or the HQ registrar reads accommodations'
      USING ERRCODE = '42501';
  END IF;
  PERFORM 1 FROM sis.students s WHERE s.student_id = p_student_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'sis.student_not_found: no such student' USING ERRCODE = 'P0002';
  END IF;
  -- As the task 67 read: audited whether or not any row exists (D15).
  INSERT INTO audit.events (tenant_id, occurred_at, schema_version, category, action, outcome,
                            reason_code, severity, actor_type, actor_id, target_type, target_id,
                            target_tenant_id, correlation_id)
  VALUES (app.hq_tenant_id(), pg_catalog.now(), 1, 'academic', 'sis.accommodation.read',
          'success', CASE WHEN v_self THEN 'self' ELSE 'registrar' END, 'medium', 'person', v_me,
          'sis.student', p_student_id, app.hq_tenant_id(), p_correlation_id);
  RETURN QUERY
    SELECT a.id, a.accommodation_type, t.label, a.extra_time_bp, a.dek_id,
           -- A destroyed key leaves nothing to decrypt (D14).
           CASE WHEN d.accommodation_id IS NULL THEN a.details_enc END,
           a.valid_from, a.valid_to, a.replaces_id, e.ended_at, e.reason_code,
           d.accommodation_id IS NOT NULL
      FROM sensitive.accommodations a
      LEFT JOIN ref.accommodation_types t ON t.code = a.accommodation_type
      LEFT JOIN sensitive.accommodation_endings e ON e.accommodation_id = a.id
      LEFT JOIN sensitive.accommodation_key_destructions d ON d.accommodation_id = a.id
     WHERE a.student_id = p_student_id
     ORDER BY a.valid_from, a.id;
END
$fn$;
COMMENT ON FUNCTION sis.student_accommodations_v2(uuid, uuid) IS
  'A student''s accommodations with endings and corrections, for the student or the HQ registrar; every read audited (task 67c).';

-- Their audit events: the three new actions on HQ's stream only (D12).
CREATE POLICY events_insert_sis_accommodation_changes ON audit.events FOR INSERT
  TO fn_sis_accommodations
  WITH CHECK (tenant_id = app.hq_tenant_id() AND category = 'academic'
              AND action IN ('sis.accommodation.ended', 'sis.accommodation.replaced',
                             'sis.accommodation.key_destroyed'));

-- Privileges first: the ACL moves with the ownership.
REVOKE ALL ON FUNCTION sis.accommodation_for_change(uuid, uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION sis.end_accommodation(uuid, uuid, uuid, text, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION sis.replace_accommodation(uuid, uuid, uuid, text, uuid, bytea, timestamp with time zone, uuid)
  FROM PUBLIC;
REVOKE ALL ON FUNCTION sis.student_accommodations_v2(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION sis.end_accommodation(uuid, uuid, uuid, text, uuid) TO app_api;
GRANT EXECUTE ON FUNCTION sis.replace_accommodation(uuid, uuid, uuid, text, uuid, bytea, timestamp with time zone, uuid)
  TO app_api;
GRANT EXECUTE ON FUNCTION sis.student_accommodations_v2(uuid, uuid) TO app_api;

-- ALTER ... OWNER TO needs CREATE on the schema for the new owner; granted
-- only for the hand-over and revoked right after.
GRANT CREATE ON SCHEMA sis TO fn_sis_accommodations;
ALTER FUNCTION sis.accommodation_for_change(uuid, uuid, uuid) OWNER TO fn_sis_accommodations;
ALTER FUNCTION sis.end_accommodation(uuid, uuid, uuid, text, uuid) OWNER TO fn_sis_accommodations;
ALTER FUNCTION sis.replace_accommodation(uuid, uuid, uuid, text, uuid, bytea, timestamp with time zone, uuid)
  OWNER TO fn_sis_accommodations;
ALTER FUNCTION sis.student_accommodations_v2(uuid, uuid) OWNER TO fn_sis_accommodations;
REVOKE CREATE ON SCHEMA sis FROM fn_sis_accommodations;
