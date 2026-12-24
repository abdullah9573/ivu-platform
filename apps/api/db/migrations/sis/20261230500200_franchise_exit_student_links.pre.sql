-- Students leave an ended franchise (Milestone 1 task 51, go-live gate (e);
-- SRS FMS-10 "transfer students to HQ or approved successor", FMS-08,
-- REG-06 "uninterrupted learning and record access", HEF-12; database
-- design D2, D4 (scope-defining writes); milestone Decisions 18; decision
-- log 2026-12-24).
--
-- A franchise sees a student only through a current row of
-- sis.student_tenant_links (the scope-defining table, written only by
-- fn_sis_links). At exit every student of the franchise and its centres
-- moves to the teach-out successor: a `teach_out` link to the successor
-- opens (source: the teach-out plan) and then every open link of the
-- franchise closes, in one transaction, so the student is never without a
-- tenant that serves them and the franchise's people see no student any
-- more. The pilot's successor is HQ (Decisions 18); a successor franchise
-- and its wider read rules come with student transfers (task 30). Nothing
-- academic changes: no program enrollment, status, history row or
-- `enrolled_via_tenant_id` (CMS-SIS-02, D4: history), and the student keeps
-- reading their own record and learning in self scope without a gap.
--
-- HQ serves a taught-out student through the link: their record, person
-- data (core.link_student()) and, through the new policy below, every one
-- of their program enrollments, also those made through the exited
-- franchise (HQ owns the academic record).
--
--   sis.open_student_link(student, tenant, reason, source type, source,
--     correlation) (owner only): opens one link now and audits it.
--   sis.close_student_link(link, reason, correlation) (owner only): closes
--     one open link now and audits it on the linked tenant's stream.
--   sis.end_franchise_student_links(tenant, successor, plan, correlation)
--     (app_api): for an HQ holder of `franchise.exit.approve` while the
--     franchise is terminated or expired (core.caller_may_exit_franchise()),
--     moves every student as above; returns each student once (the API then
--     aligns their person links, core.link_student()).
--   sis.franchise_open_links(tenant) (fn_franchise_exit): how many links of
--     the franchise and its centres are still open, for the exit check.
--
-- migration-safety: allow GRANT, SECURITY_DEFINER, OWNER_TO -- reason: definers owned by the NOLOGIN fn_sis_links (D3), the only writer of the scope-defining links, executable only as FUNCTION_GRANTS lists; fn_sis_links asks core.exit_tenants() for the franchise's centres
-- migration-safety: allow AUDIT_SCHEMA -- reason: one insert policy for the links' own close events (category authorization, action sis.student_link.closed, on the linked tenant's stream, codes and ids only, D12), beside the open policy of task 28 that the teach-out link uses

CREATE FUNCTION sis.close_student_link(p_link_id uuid, p_reason_code text, p_correlation_id uuid)
  RETURNS boolean
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_link record;
BEGIN
  IF p_reason_code IS NULL OR p_reason_code !~ '^[a-z][a-z0-9_]{0,63}$' THEN
    RAISE EXCEPTION 'sis.link_reason_invalid: a link closes with a reason code'
      USING ERRCODE = '22023';
  END IF;
  UPDATE sis.student_tenant_links l
     SET valid_to = pg_catalog.clock_timestamp()
   WHERE l.id = p_link_id AND l.valid_to IS NULL
  RETURNING l.student_id, l.tenant_id INTO v_link;
  IF NOT FOUND THEN
    RETURN false;
  END IF;
  -- The scope-defining write audits itself (02 D4), on the linked tenant's
  -- stream: codes and ids only (D12).
  INSERT INTO audit.events (tenant_id, occurred_at, schema_version, category, action, outcome,
                            reason_code, actor_type, actor_id, target_type, target_id,
                            target_tenant_id, subject_person_id, correlation_id)
  VALUES (v_link.tenant_id, pg_catalog.now(), 1, 'authorization', 'sis.student_link.closed',
          'success', p_reason_code,
          CASE WHEN app.person_id() IS NULL THEN 'system' ELSE 'person' END, app.person_id(),
          'sis.student', v_link.student_id, v_link.tenant_id, v_link.student_id,
          p_correlation_id);
  RETURN true;
END
$fn$;
COMMENT ON FUNCTION sis.close_student_link(uuid, text, uuid) IS
  'Closes one open student link now and audits it (D4; task 51); owner only.';

CREATE FUNCTION sis.open_student_link(p_student_id uuid, p_tenant_id uuid, p_reason text,
                                      p_source_type text, p_source_id uuid,
                                      p_correlation_id uuid)
  RETURNS uuid
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_link uuid;
BEGIN
  -- An open link of the same reason to the same tenant already gives the access.
  SELECT l.id INTO v_link FROM sis.student_tenant_links l
   WHERE l.student_id = p_student_id AND l.tenant_id = p_tenant_id AND l.reason = p_reason
     AND l.valid_to IS NULL;
  IF FOUND THEN
    RETURN v_link;
  END IF;
  INSERT INTO sis.student_tenant_links (student_id, tenant_id, valid_from, reason, source_type,
                                        source_id, created_by)
  VALUES (p_student_id, p_tenant_id, pg_catalog.clock_timestamp(), p_reason, p_source_type,
          p_source_id, app.person_id())
  RETURNING id INTO v_link;
  INSERT INTO audit.events (tenant_id, occurred_at, schema_version, category, action, outcome,
                            reason_code, actor_type, actor_id, target_type, target_id,
                            target_tenant_id, subject_person_id, correlation_id)
  VALUES (p_tenant_id, pg_catalog.now(), 1, 'authorization', 'sis.student_link.opened',
          'success', p_reason,
          CASE WHEN app.person_id() IS NULL THEN 'system' ELSE 'person' END, app.person_id(),
          'sis.student', p_student_id, p_tenant_id, p_student_id, p_correlation_id);
  RETURN v_link;
END
$fn$;
COMMENT ON FUNCTION sis.open_student_link(uuid, uuid, text, text, uuid, uuid) IS
  'Opens one student link now (or returns the open one) and audits it (D4; task 51); owner only.';

CREATE FUNCTION sis.end_franchise_student_links(p_tenant_id uuid, p_successor_tenant_id uuid,
                                                p_teach_out_plan_id uuid,
                                                p_correlation_id uuid)
  RETURNS TABLE (moved_student_id uuid)
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_link record;
  v_students uuid[] := ARRAY[]::uuid[];
BEGIN
  IF NOT core.caller_may_exit_franchise(p_tenant_id) THEN
    RAISE EXCEPTION 'sis.permission_denied: the caller may not move this franchise''s students'
      USING ERRCODE = '42501';
  END IF;
  -- The pilot's teach-out successor is HQ (Decisions 18); another
  -- successor comes with student transfers (task 30).
  IF p_successor_tenant_id IS DISTINCT FROM app.hq_tenant_id() THEN
    RAISE EXCEPTION 'sis.successor_invalid: the teach-out successor is HQ'
      USING ERRCODE = '22023';
  END IF;
  -- The links name the plan of the franchise's exit case, nothing else
  -- (franchise.exit_case_plan(), 20261230500300, resolved at call time).
  IF p_teach_out_plan_id IS DISTINCT FROM franchise.exit_case_plan(p_tenant_id) THEN
    RAISE EXCEPTION 'sis.teach_out_plan_required: students move under the exit case''s plan'
      USING ERRCODE = '22023';
  END IF;
  FOR v_link IN
    SELECT l.id, l.student_id, l.reason
      FROM sis.student_tenant_links l
     WHERE l.tenant_id = ANY (core.exit_tenants(p_tenant_id))
       AND l.valid_to IS NULL
     ORDER BY l.student_id, l.id
       FOR UPDATE
  LOOP
    -- Only the students the franchise serves move; an exam or support
    -- centre link of a student another tenant serves just closes.
    IF v_link.reason IN ('delivering', 'successor', 'teach_out')
       AND NOT (v_link.student_id = ANY (v_students)) THEN
      IF p_teach_out_plan_id IS NULL THEN
        RAISE EXCEPTION 'sis.teach_out_plan_required: students move under a teach-out plan'
          USING ERRCODE = '22023';
      END IF;
      PERFORM sis.open_student_link(v_link.student_id, p_successor_tenant_id, 'teach_out',
                                    'teach_out_plan', p_teach_out_plan_id, p_correlation_id);
      v_students := v_students || v_link.student_id;
    END IF;
    PERFORM sis.close_student_link(v_link.id, 'franchise_exit', p_correlation_id);
  END LOOP;
  RETURN QUERY SELECT s FROM pg_catalog.unnest(v_students) AS s;
END
$fn$;
COMMENT ON FUNCTION sis.end_franchise_student_links(uuid, uuid, uuid, uuid) IS
  'Moves every student of an ended franchise and its centres to the teach-out successor (HQ): a teach-out link opens, the franchise links close; academic rows untouched (FMS-10, REG-06; task 51).';

CREATE FUNCTION sis.franchise_open_links(p_tenant_id uuid)
  RETURNS integer
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  RETURN (SELECT pg_catalog.count(*)::integer FROM sis.student_tenant_links l
           WHERE l.tenant_id = ANY (core.exit_tenants(p_tenant_id)) AND l.valid_to IS NULL);
COMMENT ON FUNCTION sis.franchise_open_links(uuid) IS
  'How many student links of a franchise and its centres are open (the exit check, task 51).';

-- The close events of the links (D12): codes and ids on the linked
-- tenant's stream, like the open events of task 28.
CREATE POLICY events_insert_sis_links_closed ON audit.events FOR INSERT TO fn_sis_links
  WITH CHECK (category = 'authorization' AND action = 'sis.student_link.closed'
              AND tenant_id = target_tenant_id);

-- HQ serves a taught-out student: with a current `teach_out` or
-- `successor` link to HQ, HQ staff (HQ in their scope) read every program
-- enrollment of the student, also those made through the exited franchise
-- (HQ owns the record; a successor franchise's narrower rule comes with
-- task 30). The status history follows the enrollment's visibility.
CREATE POLICY teach_out_select ON sis.program_enrollments FOR SELECT TO app_api
  USING (app.hq_tenant_id() = ANY ((SELECT app.tenant_ids())::uuid[])
         AND EXISTS (SELECT 1 FROM sis.student_tenant_links l
                      WHERE l.student_id = program_enrollments.student_id
                        AND l.tenant_id = app.hq_tenant_id()
                        AND l.reason IN ('teach_out', 'successor')
                        AND l.valid_from <= pg_catalog.now()
                        AND (l.valid_to IS NULL OR l.valid_to > pg_catalog.now())));

-- Privileges first: the ACL moves with the ownership.
REVOKE ALL ON FUNCTION sis.open_student_link(uuid, uuid, text, text, uuid, uuid),
  sis.close_student_link(uuid, text, uuid), sis.end_franchise_student_links(uuid, uuid, uuid, uuid),
  sis.franchise_open_links(uuid)
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION sis.end_franchise_student_links(uuid, uuid, uuid, uuid) TO app_api;
GRANT USAGE ON SCHEMA sis TO fn_franchise_exit;
GRANT EXECUTE ON FUNCTION sis.franchise_open_links(uuid) TO fn_franchise_exit;

-- ALTER ... OWNER TO needs CREATE on the schema for the new owner; granted
-- only for the hand-over and revoked right after.
GRANT CREATE ON SCHEMA sis TO fn_sis_links;
ALTER FUNCTION sis.open_student_link(uuid, uuid, text, text, uuid, uuid) OWNER TO fn_sis_links;
ALTER FUNCTION sis.close_student_link(uuid, text, uuid) OWNER TO fn_sis_links;
ALTER FUNCTION sis.end_franchise_student_links(uuid, uuid, uuid, uuid) OWNER TO fn_sis_links;
ALTER FUNCTION sis.franchise_open_links(uuid) OWNER TO fn_sis_links;
REVOKE CREATE ON SCHEMA sis FROM fn_sis_links;
