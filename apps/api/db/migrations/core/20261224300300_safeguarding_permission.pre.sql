-- The safeguarding permission checks and the officer's alert address
-- (Milestone 1 task 45, go-live gate (b); SRS OPS-09, REG-04; database
-- design D3 "SECURITY DEFINER rules", D15; decision log 2026-12-24).
--
-- The safeguarding routes check their permission through OpenFGA; the
-- safeguarding definers (owner fn_services_safeguarding) check the same code
-- again in the database, so a route bug cannot let a franchise read a case
-- or a lead hand a case to someone who may not handle it. As for
-- core.caller_holds_admissions_permission() (20261224110200), NEW definers
-- owned by fn_core_identity answer one boolean each, for exactly the three
-- safeguarding codes:
--
--   core.caller_holds_safeguarding_permission(tenant, code): the signed-in
--     caller (app.person_id(), never a parameter).
--     safeguarding.report.create  core.has_permission() on the reporting
--                                 tenant: a current grant on an active
--                                 membership (the case tenant comes from
--                                 this verified membership, never a form).
--     safeguarding.case.handle    on the HQ tenant only, through a standard
--     safeguarding.case.assign    grant (core.holds_standard_permission():
--                                 never break-glass, never while a
--                                 suspected-takeover removal is pending);
--                                 emergency access never reads or routes a
--                                 safeguarding case.
--   core.person_holds_safeguarding_handle(person): whether one person is a
--     current safeguarding officer (standard grant of a role holding
--     safeguarding.case.handle on HQ): the routing and assignment rule.
--
--   core.person_exists(person): whether a person id names a person, so a
--     report's subject is validated on insert (D9 loose references).
--
-- core.safeguarding_officer_address(person) gives the email job the
-- encrypted address of a current safeguarding officer, and nothing for
-- anyone else (the pattern of core.hq_access_alert_address(), task 57).
--
-- migration-safety: allow GRANT, SECURITY_DEFINER, OWNER_TO -- reason: definers owned by the NOLOGIN fn_core_identity (D3); the three checks are executable only by fn_services_safeguarding and the address read only by app_worker, as FUNCTION_GRANTS lists

CREATE FUNCTION core.caller_holds_safeguarding_permission(p_tenant_id uuid,
                                                          p_permission_code text)
  RETURNS boolean
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  RETURN p_tenant_id IS NOT NULL
    AND app.person_id() IS NOT NULL
    AND CASE p_permission_code
          WHEN 'safeguarding.report.create'
            THEN core.has_permission(app.person_id(), p_tenant_id, p_permission_code)
          WHEN 'safeguarding.case.handle'
            THEN p_tenant_id = app.hq_tenant_id()
                 AND core.holds_standard_permission(app.person_id(), p_tenant_id,
                                                    p_permission_code)
          WHEN 'safeguarding.case.assign'
            THEN p_tenant_id = app.hq_tenant_id()
                 AND core.holds_standard_permission(app.person_id(), p_tenant_id,
                                                    p_permission_code)
          ELSE false
        END;
COMMENT ON FUNCTION core.caller_holds_safeguarding_permission(uuid, text) IS
  'The signed-in caller holds one of the three safeguarding permissions (report on the tenant; handle or assign on HQ through a standard grant; Milestone 1 task 45).';

CREATE FUNCTION core.person_holds_safeguarding_handle(p_person_id uuid)
  RETURNS boolean
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  RETURN p_person_id IS NOT NULL
    AND core.holds_standard_permission(p_person_id, app.hq_tenant_id(),
                                       'safeguarding.case.handle');
COMMENT ON FUNCTION core.person_holds_safeguarding_handle(uuid) IS
  'Whether a person is a current HQ safeguarding officer through a standard grant (Milestone 1 task 45, OPS-09).';

CREATE FUNCTION core.person_exists(p_person_id uuid)
  RETURNS boolean
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  RETURN EXISTS (SELECT 1 FROM core.persons p WHERE p.id = p_person_id);
COMMENT ON FUNCTION core.person_exists(uuid) IS
  'Whether a person id names a person (the safeguarding subject check, Milestone 1 task 45).';

CREATE FUNCTION core.safeguarding_officer_address(p_person_id uuid)
  RETURNS TABLE (dek_id_out uuid, email_enc_out bytea)
  LANGUAGE plpgsql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF NOT core.person_holds_safeguarding_handle(p_person_id) THEN
    RETURN;
  END IF;
  RETURN QUERY
    SELECT p.dek_id, p.email_enc FROM core.person_pii p WHERE p.person_id = p_person_id;
END
$fn$;
COMMENT ON FUNCTION core.safeguarding_officer_address(uuid) IS
  'Encrypted email of a current HQ safeguarding officer, for the case alert email job (Milestone 1 task 45).';

-- Privileges first: the ACL moves with the ownership.
REVOKE ALL ON FUNCTION core.caller_holds_safeguarding_permission(uuid, text),
  core.person_holds_safeguarding_handle(uuid), core.person_exists(uuid),
  core.safeguarding_officer_address(uuid)
  FROM PUBLIC;
GRANT USAGE ON SCHEMA core TO fn_services_safeguarding;
GRANT EXECUTE ON FUNCTION core.caller_holds_safeguarding_permission(uuid, text),
  core.person_holds_safeguarding_handle(uuid), core.person_exists(uuid)
  TO fn_services_safeguarding;
GRANT EXECUTE ON FUNCTION core.safeguarding_officer_address(uuid) TO app_worker;

-- ALTER ... OWNER TO needs CREATE on the schema for the new owner; granted
-- only for the hand-over and revoked right after.
GRANT CREATE ON SCHEMA core TO fn_core_identity;
ALTER FUNCTION core.caller_holds_safeguarding_permission(uuid, text) OWNER TO fn_core_identity;
ALTER FUNCTION core.person_holds_safeguarding_handle(uuid) OWNER TO fn_core_identity;
ALTER FUNCTION core.person_exists(uuid) OWNER TO fn_core_identity;
ALTER FUNCTION core.safeguarding_officer_address(uuid) OWNER TO fn_core_identity;
REVOKE CREATE ON SCHEMA core FROM fn_core_identity;
