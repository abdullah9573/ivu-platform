-- The program enrollments an exited franchise delivered, for its
-- offboarding export (Milestone 1 task 52; SRS TEN-09; task 28 student
-- record). HQ keeps the authoritative record (FMS-09): the export is a
-- copy for the franchise, never a transfer, and nothing here changes a row.
--
-- sis.offboarding_export_rows(tenant, detailed): a definer owned by
-- fn_tenant_offboarding, for the offboarding caller only
-- (core.offboarding_tenants() refuses anyone else). Without `detailed` it
-- counts the program enrollments made through the franchise or its
-- centres per status; per enrollment (id, status, dates and the student
-- number, all personal data) only while the caller holds an approved
-- offboarding export with a recorded lawful basis
-- (core.offboarding_export_lawful(), 20261230600100).
--
-- migration-safety: allow GRANT, SECURITY_DEFINER, OWNER_TO -- reason: one read definer owned by the NOLOGIN fn_tenant_offboarding (D3), executable only as FUNCTION_GRANTS lists, with the exact column grants and policies of the RLS manifest

CREATE FUNCTION sis.offboarding_export_rows(p_tenant_id uuid, p_detailed boolean)
  RETURNS TABLE (record_type text, record_id uuid, status text, code text, record_date date,
                 end_date date, n bigint, student_id uuid)
  LANGUAGE plpgsql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_tenants uuid[] := core.offboarding_tenants(p_tenant_id);
BEGIN
  IF p_detailed THEN
    IF NOT core.offboarding_export_lawful(p_tenant_id) THEN
      RAISE EXCEPTION 'core.export_lawful_basis_required: per-record rows need an approved export with a recorded lawful basis'
        USING ERRCODE = '42501';
    END IF;
    RETURN QUERY
      SELECT 'program_enrollment'::text, e.id, e.status, s.student_number, e.started_on,
             e.completed_on, 1::bigint, e.student_id
        FROM sis.program_enrollments e
        LEFT JOIN sis.students s ON s.student_id = e.student_id
       WHERE e.enrolled_via_tenant_id = ANY (v_tenants)
       ORDER BY e.id
       LIMIT 100001;
  ELSE
    RETURN QUERY
      SELECT 'program_enrollment'::text, NULL::uuid, e.status, NULL::text, NULL::date,
             NULL::date, count(*)::bigint, NULL::uuid
        FROM sis.program_enrollments e
       WHERE e.enrolled_via_tenant_id = ANY (v_tenants)
       GROUP BY e.status;
  END IF;
END
$fn$;
COMMENT ON FUNCTION sis.offboarding_export_rows(uuid, boolean) IS
  'The program enrollments an exited franchise delivered, for its offboarding export: counts per status, or per enrollment with the student number under a recorded lawful basis (task 52).';

GRANT USAGE ON SCHEMA app, sis TO fn_tenant_offboarding;
GRANT SELECT (id, student_id, enrolled_via_tenant_id, status, started_on, completed_on)
  ON sis.program_enrollments TO fn_tenant_offboarding;
CREATE POLICY offboarding_select ON sis.program_enrollments FOR SELECT
  TO fn_tenant_offboarding USING (true);
GRANT SELECT (student_id, student_number) ON sis.students TO fn_tenant_offboarding;
CREATE POLICY offboarding_select ON sis.students FOR SELECT
  TO fn_tenant_offboarding USING (true);

-- Privileges first: the ACL moves with the ownership.
REVOKE ALL ON FUNCTION sis.offboarding_export_rows(uuid, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION sis.offboarding_export_rows(uuid, boolean) TO app_api;

-- ALTER ... OWNER TO needs CREATE on the schema for the new owner; granted
-- only for the hand-over and revoked right after.
GRANT CREATE ON SCHEMA sis TO fn_tenant_offboarding;
ALTER FUNCTION sis.offboarding_export_rows(uuid, boolean) OWNER TO fn_tenant_offboarding;
REVOKE CREATE ON SCHEMA sis FROM fn_tenant_offboarding;
