-- The offboarding export of an exited franchise after student transfers
-- (Milestone 1 task 30 with task 52; SRS TEN-09, OPS-06; task 25: a
-- franchise never learns another franchise's data; security review).
--
-- sis.offboarding_export_rows() (task 52, never replaced) selects by the
-- recruiting tenant, so the export of franchise A would still carry the
-- current status and dates of a student who later transferred to franchise
-- B. sis.offboarding_export_rows_v2() selects by the tenant that serves the
-- enrollment now (the receiving franchise of its latest completed transfer,
-- else the recruiting tenant), as sis.current_serving_enrollment_count()
-- does; an enrollment that moved away from the franchise (or one of its
-- centres) keeps one historical row frozen at that transfer: status
-- `transferred_out`, its start date and the day it left, never what
-- happened after. Same caller and lawful-basis checks as the original
-- (core.offboarding_tenants(), core.offboarding_export_lawful()); the
-- offboarding caller switches to it.
--
-- migration-safety: allow GRANT, SECURITY_DEFINER, OWNER_TO -- reason: one read definer owned by the NOLOGIN fn_tenant_offboarding (D3), executable only as FUNCTION_GRANTS lists, with the exact column grants and policy of the RLS manifest (completed transfers only)

CREATE FUNCTION sis.offboarding_export_rows_v2(p_tenant_id uuid, p_detailed boolean)
  RETURNS TABLE (record_type text, record_id uuid, status text, code text, record_date date,
                 end_date date, n bigint, person_id uuid)
  LANGUAGE plpgsql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_tenants uuid[] := core.offboarding_tenants(p_tenant_id);
BEGIN
  IF p_detailed AND NOT core.offboarding_export_lawful(p_tenant_id) THEN
    RAISE EXCEPTION 'core.export_lawful_basis_required: per-record rows need an approved export with a recorded lawful basis'
      USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
    WITH facts AS (
      SELECT e.id, e.student_id, e.started_on,
             -- Served by the franchise now: the current row.
             CASE WHEN COALESCE(latest.to_tenant_id, e.enrolled_via_tenant_id) = ANY (v_tenants)
                  THEN e.status ELSE 'transferred_out' END AS status,
             CASE WHEN COALESCE(latest.to_tenant_id, e.enrolled_via_tenant_id) = ANY (v_tenants)
                  THEN e.completed_on ELSE away.left_on END AS end_date
        FROM sis.program_enrollments e
        LEFT JOIN LATERAL (
          SELECT t.to_tenant_id FROM sis.transfers t
           WHERE t.program_enrollment_id = e.id AND t.status = 'completed'
           ORDER BY t.completed_at DESC, t.id DESC LIMIT 1) latest ON true
        -- The last day the franchise served it, when it moved away.
        LEFT JOIN LATERAL (
          SELECT (t.completed_at AT TIME ZONE 'UTC')::date AS left_on FROM sis.transfers t
           WHERE t.program_enrollment_id = e.id AND t.status = 'completed'
             AND t.from_tenant_id = ANY (v_tenants)
           ORDER BY t.completed_at DESC, t.id DESC LIMIT 1) away ON true
       WHERE COALESCE(latest.to_tenant_id, e.enrolled_via_tenant_id) = ANY (v_tenants)
          OR away.left_on IS NOT NULL
    )
    SELECT 'program_enrollment'::text, f.id, f.status, s.student_number, f.started_on,
           f.end_date, 1::bigint, f.student_id
      FROM facts f
      LEFT JOIN sis.students s ON s.student_id = f.student_id
     WHERE p_detailed
    UNION ALL
    SELECT 'program_enrollment'::text, NULL::uuid, f.status, NULL::text, NULL::date, NULL::date,
           count(*)::bigint, NULL::uuid
      FROM facts f
     WHERE NOT p_detailed
     GROUP BY f.status
     ORDER BY 2, 3
     LIMIT 100001;
END
$fn$;
COMMENT ON FUNCTION sis.offboarding_export_rows_v2(uuid, boolean) IS
  'The program enrollments an exited franchise serves, or that moved away from it (frozen at the transfer), for its offboarding export (tasks 52 and 30).';

-- The narrow read it needs: completed transfers, these columns only.
GRANT SELECT (id, program_enrollment_id, from_tenant_id, to_tenant_id, status, completed_at)
  ON sis.transfers TO fn_tenant_offboarding;
CREATE POLICY offboarding_select ON sis.transfers FOR SELECT TO fn_tenant_offboarding
  USING (status = 'completed');

-- Privileges first: the ACL moves with the ownership.
REVOKE ALL ON FUNCTION sis.offboarding_export_rows_v2(uuid, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION sis.offboarding_export_rows_v2(uuid, boolean) TO app_api;

-- ALTER ... OWNER TO needs CREATE on the schema for the new owner; granted
-- only for the hand-over and revoked right after.
GRANT CREATE ON SCHEMA sis TO fn_tenant_offboarding;
ALTER FUNCTION sis.offboarding_export_rows_v2(uuid, boolean) OWNER TO fn_tenant_offboarding;
REVOKE CREATE ON SCHEMA sis FROM fn_tenant_offboarding;
