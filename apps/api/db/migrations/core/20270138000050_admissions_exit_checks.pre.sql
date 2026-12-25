-- Three core answers for the admissions side of a franchise's exit
-- (Milestone 2 task 10; SRS FMS-10; decision log 2026-12-24, the task 51
-- and 52 follow-ups). New wrappers, each owned by the role that already owns
-- what it calls, so no existing core definer gains a grantee:
--
-- - core.franchise_ended_for(p_tenant_id): whether a tenant is, or is below,
--   a terminated, expired or exited franchise (core.tenant_under_ended_franchise(),
--   task 51); owner fn_core_tenancy.
-- - core.caller_exit_tenants(p_tenant_id): the franchise and its centres
--   (core.exit_tenants()) when the caller may work its exit
--   (core.caller_may_exit_franchise(): franchise.exit.approve on HQ, the
--   franchise terminated or expired), else NULL; owner fn_core_identity.
-- - core.person_held_for_admissions(p_person_id): privacy.person_on_hold()
--   (task 25, SEC-08), which fn_core_identity already runs; owner
--   fn_core_identity.
--
-- All three are for fn_admissions_exit (20270138000000), the dedicated
-- owner of the exit's admissions step (20270138000100); the exit caller
-- check also for fn_sis_enrollment (20270138000060).
--
-- migration-safety: allow GRANT, SECURITY_DEFINER, OWNER_TO -- reason: two definers handed to the NOLOGIN owners of the functions they call (D3), executable only by fn_admissions_exit (and the caller check by fn_sis_enrollment) as FUNCTION_GRANTS lists; the temporary CREATE for the hand-over

CREATE FUNCTION core.franchise_ended_for(p_tenant_id uuid)
  RETURNS boolean
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  RETURN p_tenant_id IS NOT NULL AND core.tenant_under_ended_franchise(p_tenant_id);
COMMENT ON FUNCTION core.franchise_ended_for(uuid) IS
  'Whether a tenant is or is below an ended franchise, for admissions (task M2-10).';

CREATE FUNCTION core.caller_exit_tenants(p_tenant_id uuid)
  RETURNS uuid[]
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  RETURN CASE WHEN core.caller_may_exit_franchise(p_tenant_id) IS TRUE
              THEN core.exit_tenants(p_tenant_id) END;
COMMENT ON FUNCTION core.caller_exit_tenants(uuid) IS
  'The franchise and its centres when the caller may work its exit, else NULL (task M2-10).';

-- VOLATILE like the check it wraps: it takes the holds lock (key 24), so a
-- hold committed meanwhile is seen.
CREATE FUNCTION core.person_held_for_admissions(p_person_id uuid)
  RETURNS boolean
  LANGUAGE sql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  RETURN privacy.person_on_hold(p_person_id);
COMMENT ON FUNCTION core.person_held_for_admissions(uuid) IS
  'Whether a legal hold covers a person (privacy.person_on_hold()), for the exit''s admissions step (task M2-10; SEC-08).';

-- Privileges first: the ACL moves with the ownership.
REVOKE ALL ON FUNCTION core.franchise_ended_for(uuid), core.caller_exit_tenants(uuid),
  core.person_held_for_admissions(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION core.franchise_ended_for(uuid), core.caller_exit_tenants(uuid),
  core.person_held_for_admissions(uuid) TO fn_admissions_exit;
-- The sis enrollment check of the same exit step asks the same question.
GRANT EXECUTE ON FUNCTION core.caller_exit_tenants(uuid) TO fn_sis_enrollment;

-- ALTER ... OWNER TO needs CREATE on the schema for the new owner; granted
-- only for the hand-over and revoked right after.
GRANT CREATE ON SCHEMA core TO fn_core_tenancy, fn_core_identity;
ALTER FUNCTION core.franchise_ended_for(uuid) OWNER TO fn_core_tenancy;
ALTER FUNCTION core.caller_exit_tenants(uuid) OWNER TO fn_core_identity;
ALTER FUNCTION core.person_held_for_admissions(uuid) OWNER TO fn_core_identity;
REVOKE CREATE ON SCHEMA core FROM fn_core_tenancy, fn_core_identity;
