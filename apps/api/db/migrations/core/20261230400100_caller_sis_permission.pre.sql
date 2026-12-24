-- The caller's registrar permission on HQ, for the course enrollment
-- definers (Milestone 1 task 29; SRS CMS-SIS-03; FMS-09, OPS-06: HQ owns the
-- academic record; database design D3 "SECURITY DEFINER rules").
--
-- The course enrollment routes check `sis.record.manage` on the fixed HQ
-- object through OpenFGA; the definers (owner fn_sis_courses) check the same
-- code again in the database, so a route bug cannot let a franchise or a
-- student change an enrollment, approve an override or place a hold. This
-- NEW definer, owned by fn_core_identity like the other caller checks,
-- answers one boolean about the signed-in caller (app.person_id(), never a
-- person from a parameter) on one tenant, for exactly three codes; any other
-- code is false. Only fn_sis_courses may execute it:
--   sis.record.manage              the HQ registrar (on HQ only)
--   admissions.equivalence.decide  an HQ equivalence approver (on HQ only),
--                                  who may copy approved transfer credit
--   admissions.application.review  a counsellor of the recruiting tenant,
--                                  who may copy it too (task 56 hand-over)
--
-- migration-safety: allow GRANT, SECURITY_DEFINER, OWNER_TO -- reason: a definer owned by the NOLOGIN fn_core_identity (D3), executable only by fn_sis_courses as FUNCTION_GRANTS lists; it answers one boolean about the caller's own permission on one tenant for three fixed codes

CREATE FUNCTION core.caller_holds_sis_permission(p_tenant_id uuid, p_permission_code text)
  RETURNS boolean
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  RETURN p_tenant_id IS NOT NULL
    AND ((p_permission_code IN ('sis.record.manage', 'admissions.equivalence.decide')
          AND p_tenant_id = app.hq_tenant_id())
         OR p_permission_code = 'admissions.application.review')
    AND app.person_id() IS NOT NULL
    AND core.has_permission(app.person_id(), p_tenant_id, p_permission_code);
COMMENT ON FUNCTION core.caller_holds_sis_permission(uuid, text) IS
  'The signed-in caller holds one of three registrar, equivalence or counsellor codes on a tenant (Milestone 1 task 29).';

-- Privileges first: the ACL moves with the ownership.
REVOKE ALL ON FUNCTION core.caller_holds_sis_permission(uuid, text) FROM PUBLIC;
GRANT USAGE ON SCHEMA core TO fn_sis_courses;
GRANT EXECUTE ON FUNCTION core.caller_holds_sis_permission(uuid, text) TO fn_sis_courses;

-- ALTER ... OWNER TO needs CREATE on the schema for the new owner; granted
-- only for the hand-over and revoked right after.
GRANT CREATE ON SCHEMA core TO fn_core_identity;
ALTER FUNCTION core.caller_holds_sis_permission(uuid, text) OWNER TO fn_core_identity;
REVOKE CREATE ON SCHEMA core FROM fn_core_identity;
