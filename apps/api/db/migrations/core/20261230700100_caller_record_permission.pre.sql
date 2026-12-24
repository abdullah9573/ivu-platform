-- The caller's student-record permissions on HQ, for the academic history
-- and accommodation definers (Milestone 1 task 67; SRS CMS-SIS-01, NFR-06;
-- FMS-09, OPS-06: HQ owns the academic record; database design D3, D15).
--
-- The routes check their code through OpenFGA; the definers (owners
-- fn_sis_record and fn_sis_accommodations) check the same code again in the
-- database. This NEW definer, owned by fn_core_identity like the other
-- caller checks, answers one boolean about the signed-in caller
-- (app.person_id(), never a person from a parameter) on the HQ tenant, for
-- exactly three codes; any other code is false (the two accommodation codes
-- count a standard grant only, never break-glass; security review):
--   sis.record.manage               the HQ registrar (academic history)
--   sis.accommodation.read          the HQ registrar (accommodations, the
--                                   only holder, Decisions 46)
--   services.sensitive_case.handle  the HQ support specialist who records an
--                                   accommodation from an agreed case
-- Only fn_sis_record and fn_sis_accommodations may execute it.
--
-- migration-safety: allow GRANT, SECURITY_DEFINER, OWNER_TO -- reason: a definer owned by the NOLOGIN fn_core_identity (D3), executable only by the two student record owners as FUNCTION_GRANTS lists; it answers one boolean about the caller's own permission on HQ for three fixed codes

CREATE FUNCTION core.caller_holds_record_permission(p_permission_code text)
  RETURNS boolean
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  RETURN app.person_id() IS NOT NULL
    AND CASE
          -- The registrar's academic history, as core.caller_holds_sis_permission().
          WHEN p_permission_code = 'sis.record.manage'
            THEN core.has_permission(app.person_id(), app.hq_tenant_id(), p_permission_code)
          -- Special-category data: a standard grant only, never break-glass
          -- (TEN-05; as task 55's core.caller_holds_ticket_permission()).
          WHEN p_permission_code IN ('sis.accommodation.read', 'services.sensitive_case.handle')
            THEN core.holds_standard_permission(app.person_id(), app.hq_tenant_id(),
                                                p_permission_code)
          ELSE false
        END;
COMMENT ON FUNCTION core.caller_holds_record_permission(text) IS
  'The signed-in caller holds one of three student-record codes on the HQ tenant (Milestone 1 task 67).';

-- Privileges first: the ACL moves with the ownership.
REVOKE ALL ON FUNCTION core.caller_holds_record_permission(text) FROM PUBLIC;
GRANT USAGE ON SCHEMA core TO fn_sis_record, fn_sis_accommodations;
GRANT EXECUTE ON FUNCTION core.caller_holds_record_permission(text)
  TO fn_sis_record, fn_sis_accommodations;

-- ALTER ... OWNER TO needs CREATE on the schema for the new owner; granted
-- only for the hand-over and revoked right after.
GRANT CREATE ON SCHEMA core TO fn_core_identity;
ALTER FUNCTION core.caller_holds_record_permission(text) OWNER TO fn_core_identity;
REVOKE CREATE ON SCHEMA core FROM fn_core_identity;
