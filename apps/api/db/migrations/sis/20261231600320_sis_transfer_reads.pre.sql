-- The reads, policies and notices of student transfers (Milestone 1 task
-- 30; OPS-06; task 25: a franchise never learns another franchise;
-- database design D3, D4, D9; security review): the student's and the
-- registrar's read, the franchise's read that never names the other
-- franchise, the gate facts, the restrictive policies that hide a
-- transferred program enrollment and its courses from every franchise it
-- left, the delivering-tenant trigger of later course enrollments (task
-- 29's TODO(M1-30)), the serving count, the link repair (owner
-- fn_sis_links) and the worker's notices to the student.
--
-- migration-safety: allow GRANT, SECURITY_DEFINER, OWNER_TO -- reason: definers owned by the NOLOGIN fn_sis_transfers and fn_sis_links (D3), executable only as FUNCTION_GRANTS lists; restrictive read policies only

-- ---------------------------------------------------------------------------
-- Reads (owner fn_sis_transfers; app_api)
-- ---------------------------------------------------------------------------

-- A student's transfers (or one transfer), for the student or the HQ
-- registrar: both franchises named (the student knows them; HQ owns the
-- record). The student reads only their own; a transfer id alone is the
-- registrar's.
CREATE FUNCTION sis.student_transfers(p_student_id uuid, p_transfer_id uuid)
  RETURNS TABLE (id uuid, student_id uuid, program_enrollment_id uuid, from_tenant_id uuid,
                 to_tenant_id uuid, status text, requested_at timestamptz,
                 comment_deadline timestamptz, sender_comment_code text, accepted_at timestamptz,
                 effective_at timestamptz, completed_at timestamptz, decided_at timestamptz,
                 decision_reason_code text, row_version integer)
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
  -- Never the staff ids on the row (security review).
  RETURN QUERY SELECT t.id, t.student_id, t.program_enrollment_id, t.from_tenant_id,
                      t.to_tenant_id, t.status, t.requested_at, t.comment_deadline,
                      t.sender_comment_code, t.accepted_at, t.effective_at, t.completed_at,
                      t.decided_at, t.decision_reason_code, t.row_version
                 FROM sis.transfers t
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

-- The delivering tenant of a new course enrollment is the tenant that
-- serves the program now (task 29's TODO(M1-30)): the receiving franchise
-- of the latest completed transfer, else the recruiting tenant the
-- definer set, while it holds an open delivering or successor link to the
-- student; otherwise HQ when it teaches the student out (task 51). Earlier
-- course enrollments keep theirs (D4: history).
CREATE FUNCTION sis.set_transfer_delivering_tenant() RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_serving uuid := NEW.delivering_tenant_id;
BEGIN
  SELECT t.to_tenant_id INTO v_serving FROM sis.transfers t
   WHERE t.program_enrollment_id = NEW.program_enrollment_id AND t.status = 'completed'
   ORDER BY t.completed_at DESC, t.id DESC LIMIT 1;
  v_serving := COALESCE(v_serving, NEW.delivering_tenant_id);
  IF NOT EXISTS (SELECT 1 FROM sis.student_tenant_links l
                  WHERE l.student_id = NEW.student_id AND l.tenant_id = v_serving
                    AND l.reason IN ('delivering', 'successor') AND l.valid_to IS NULL)
     AND EXISTS (SELECT 1 FROM sis.student_tenant_links l
                  WHERE l.student_id = NEW.student_id AND l.tenant_id = app.hq_tenant_id()
                    AND l.reason IN ('teach_out', 'successor') AND l.valid_to IS NULL) THEN
    v_serving := app.hq_tenant_id();
  END IF;
  NEW.delivering_tenant_id := v_serving;
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION sis.set_transfer_delivering_tenant() IS
  'Makes the tenant serving the program now the delivering tenant of a new course enrollment (task 30).';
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

-- A franchise's active program enrollments by the tenant that serves them
-- now (the receiving franchise of the latest completed transfer, else the
-- recruiting tenant), for the teach-out funding re-check (task 21; FMS-08;
-- domain review): a franchise that grows by transfers in is counted. A
-- count only, for the worker.
CREATE FUNCTION sis.current_serving_enrollment_count(p_tenant_id uuid) RETURNS integer
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  RETURN (SELECT pg_catalog.count(*)::integer FROM sis.program_enrollments e
           WHERE e.status = 'active'
             AND COALESCE((SELECT t.to_tenant_id FROM sis.transfers t
                            WHERE t.program_enrollment_id = e.id AND t.status = 'completed'
                            ORDER BY t.completed_at DESC, t.id DESC LIMIT 1),
                          e.enrolled_via_tenant_id) = p_tenant_id);
COMMENT ON FUNCTION sis.current_serving_enrollment_count(uuid) IS
  'The active program enrollments a tenant serves now, for the worker''s funding re-check (task 30).';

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
  'Closes links of a tenant a completed transfer left once it serves no program of the student (task 30); for the worker.';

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

-- Privileges first: the ACL moves with the ownership.
REVOKE ALL ON FUNCTION sis.tenant_serves_student(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION sis.repair_transfer_links(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION sis.repair_transfer_links(integer) TO app_worker;
REVOKE ALL ON FUNCTION sis.current_serving_enrollment_count(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION sis.current_serving_enrollment_count(uuid) TO app_worker;
REVOKE ALL ON FUNCTION sis.student_transfers(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION sis.tenant_transfers(uuid, uuid, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION sis.transfer_gate_facts(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION sis.transferred_away_from_caller(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION sis.set_transfer_delivering_tenant() FROM PUBLIC;
REVOKE ALL ON FUNCTION sis.pending_transfer_notices(integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION sis.mark_transfer_notice_published(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION sis.transfer_notice(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION sis.student_transfers(uuid, uuid) TO app_api;
GRANT EXECUTE ON FUNCTION sis.tenant_transfers(uuid, uuid, integer) TO app_api;
GRANT EXECUTE ON FUNCTION sis.transfer_gate_facts(uuid) TO app_api;
GRANT EXECUTE ON FUNCTION sis.transferred_away_from_caller(uuid) TO app_api;
GRANT EXECUTE ON FUNCTION sis.pending_transfer_notices(integer) TO app_worker;
GRANT EXECUTE ON FUNCTION sis.mark_transfer_notice_published(uuid) TO app_worker;
GRANT EXECUTE ON FUNCTION sis.transfer_notice(uuid) TO app_worker;

-- ALTER ... OWNER TO needs CREATE on the schema for the new owner; granted
-- only for the hand-over and revoked right after.
GRANT CREATE ON SCHEMA sis TO fn_sis_links, fn_sis_transfers;
ALTER FUNCTION sis.student_transfers(uuid, uuid) OWNER TO fn_sis_transfers;
ALTER FUNCTION sis.tenant_transfers(uuid, uuid, integer) OWNER TO fn_sis_transfers;
ALTER FUNCTION sis.transfer_gate_facts(uuid) OWNER TO fn_sis_transfers;
ALTER FUNCTION sis.transferred_away_from_caller(uuid) OWNER TO fn_sis_transfers;
ALTER FUNCTION sis.set_transfer_delivering_tenant() OWNER TO fn_sis_transfers;
ALTER FUNCTION sis.tenant_serves_student(uuid, uuid) OWNER TO fn_sis_links;
ALTER FUNCTION sis.repair_transfer_links(integer) OWNER TO fn_sis_links;
ALTER FUNCTION sis.current_serving_enrollment_count(uuid) OWNER TO fn_sis_transfers;
ALTER FUNCTION sis.pending_transfer_notices(integer) OWNER TO fn_sis_transfers;
ALTER FUNCTION sis.mark_transfer_notice_published(uuid) OWNER TO fn_sis_transfers;
ALTER FUNCTION sis.transfer_notice(uuid) OWNER TO fn_sis_transfers;
REVOKE CREATE ON SCHEMA sis FROM fn_sis_links, fn_sis_transfers;
