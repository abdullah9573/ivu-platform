-- Which accepted applications already became a program enrollment
-- (Milestone 2 task 10; SRS FMS-10, REG-06): the exit's admissions step
-- moves an accepted application of an ended franchise to HQ only while it
-- waits for its enrollment (the enrollment gate refuses an ended tenant,
-- so it could never enrol there); an enrolled one keeps its history. The
-- database of admissions cannot read sis (D9), so the API asks here first,
-- in a sis transaction of its own.
--
-- sis.enrolled_application_ids(tenant, ids): the given application ids
-- that have a program enrollment; ids only, at most 5000 per call, for the
-- operator of that franchise's exit (core.caller_exit_tenants()). Owner fn_sis_enrollment, which already
-- reads program enrollments; executable by app_api only.
--
-- migration-safety: allow GRANT, SECURITY_DEFINER, OWNER_TO -- reason: one read definer owned by the NOLOGIN fn_sis_enrollment (D3), executable only by app_api as FUNCTION_GRANTS lists; the temporary CREATE for the hand-over

CREATE FUNCTION sis.enrolled_application_ids(p_tenant_id uuid, p_application_ids uuid[])
  RETURNS SETOF uuid
  LANGUAGE plpgsql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  -- Only the operator of this franchise's exit (franchise.exit.approve on
  -- HQ, the franchise ended), as every exit step (D3).
  IF core.caller_exit_tenants(p_tenant_id) IS NULL THEN
    RAISE EXCEPTION 'sis.permission_denied: only the exit operator asks which applications are enrolled'
      USING ERRCODE = '42501';
  END IF;
  IF pg_catalog.cardinality(p_application_ids) > 5000 THEN
    RAISE EXCEPTION 'sis.input_too_large: at most 5000 application ids'
      USING ERRCODE = '22023';
  END IF;
  RETURN QUERY
    SELECT DISTINCT e.application_id FROM sis.program_enrollments e
     WHERE e.application_id = ANY (COALESCE(p_application_ids, ARRAY[]::uuid[]));
END
$fn$;
COMMENT ON FUNCTION sis.enrolled_application_ids(uuid, uuid[]) IS
  'The given application ids that have a program enrollment, for the exit operator (task M2-10).';

REVOKE ALL ON FUNCTION sis.enrolled_application_ids(uuid, uuid[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION sis.enrolled_application_ids(uuid, uuid[]) TO app_api;

-- ALTER ... OWNER TO needs CREATE on the schema for the new owner; granted
-- only for the hand-over and revoked right after.
GRANT CREATE ON SCHEMA sis TO fn_sis_enrollment;
ALTER FUNCTION sis.enrolled_application_ids(uuid, uuid[]) OWNER TO fn_sis_enrollment;
REVOKE CREATE ON SCHEMA sis FROM fn_sis_enrollment;
