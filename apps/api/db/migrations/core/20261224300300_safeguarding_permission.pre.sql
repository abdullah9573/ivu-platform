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
--   core.person_related_to_tenant(person, tenant): whether a person has, or
--     had (a concern about someone who has left is common), a staff
--     membership or person link on the reporting tenant, one
--     of its ancestors (HQ staff) or one of its descendants (its centres),
--     so a report's subject is validated on insert (D9) and a reporter
--     cannot probe for persons elsewhere.
--   core.applicant_may_report(): whether the catalog's self-scope
--     `applicant` role holds `safeguarding.report.create` (owner decision
--     2026-12-24), so the applicant route follows the owner-approved catalog.
--   core.current_safeguarding_officers(): every person who currently
--     handles cases (standard grant on HQ), the lead's list of officers.
--
-- core.safeguarding_officer_address(person) gives the email job the
-- encrypted address of a current safeguarding officer, and nothing for
-- anyone else (the pattern of core.hq_access_alert_address(), task 57).
--
-- migration-safety: allow GRANT, SECURITY_DEFINER, OWNER_TO -- reason: definers owned by the NOLOGIN fn_core_identity (D3); the five checks are executable only by fn_services_safeguarding and the address read only by app_worker, as FUNCTION_GRANTS lists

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

CREATE FUNCTION core.person_related_to_tenant(p_person_id uuid, p_tenant_id uuid)
  RETURNS boolean
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  RETURN p_person_id IS NOT NULL AND p_tenant_id IS NOT NULL AND (
    EXISTS (SELECT 1 FROM core.memberships m
             WHERE m.person_id = p_person_id
               AND EXISTS (SELECT 1 FROM core.tenant_closure c
                            WHERE (c.ancestor_id = m.tenant_id AND c.descendant_id = p_tenant_id)
                               OR (c.ancestor_id = p_tenant_id AND c.descendant_id = m.tenant_id)))
    OR EXISTS (SELECT 1 FROM core.person_tenant_links l
                WHERE l.person_id = p_person_id
                  AND EXISTS (SELECT 1 FROM core.tenant_closure c
                               WHERE (c.ancestor_id = l.tenant_id
                                      AND c.descendant_id = p_tenant_id)
                                  OR (c.ancestor_id = p_tenant_id
                                      AND c.descendant_id = l.tenant_id))));
COMMENT ON FUNCTION core.person_related_to_tenant(uuid, uuid) IS
  'Whether a person is or was staff of, or linked to, a tenant, its ancestors or its descendants (the safeguarding subject check, Milestone 1 task 45).';

CREATE FUNCTION core.applicant_may_report()
  RETURNS boolean
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  RETURN EXISTS (SELECT 1 FROM core.roles r
                   JOIN core.role_permissions rp ON rp.role_id = r.id
                  WHERE r.code = 'applicant' AND r.scope_level = 'self' AND r.status = 'active'
                    AND rp.permission_code = 'safeguarding.report.create');
COMMENT ON FUNCTION core.applicant_may_report() IS
  'Whether the self-scope applicant role holds safeguarding.report.create in the catalog (Milestone 1 task 45).';

CREATE FUNCTION core.current_safeguarding_officers()
  RETURNS SETOF uuid
  LANGUAGE plpgsql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  RETURN QUERY
    SELECT DISTINCT m.person_id
      FROM core.memberships m
     WHERE m.tenant_id = app.hq_tenant_id() AND m.status = 'active'
       AND core.holds_standard_permission(m.person_id, app.hq_tenant_id(),
                                          'safeguarding.case.handle');
END
$fn$;
COMMENT ON FUNCTION core.current_safeguarding_officers() IS
  'Every current HQ safeguarding officer through a standard grant (Milestone 1 task 45, OPS-09).';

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
  core.person_holds_safeguarding_handle(uuid), core.person_related_to_tenant(uuid, uuid),
  core.current_safeguarding_officers(), core.applicant_may_report(),
  core.safeguarding_officer_address(uuid)
  FROM PUBLIC;
GRANT USAGE ON SCHEMA core TO fn_services_safeguarding;
GRANT EXECUTE ON FUNCTION core.caller_holds_safeguarding_permission(uuid, text),
  core.person_holds_safeguarding_handle(uuid), core.person_related_to_tenant(uuid, uuid),
  core.current_safeguarding_officers(), core.applicant_may_report()
  TO fn_services_safeguarding;
GRANT EXECUTE ON FUNCTION core.safeguarding_officer_address(uuid) TO app_worker;

-- ALTER ... OWNER TO needs CREATE on the schema for the new owner; granted
-- only for the hand-over and revoked right after.
GRANT CREATE ON SCHEMA core TO fn_core_identity;
ALTER FUNCTION core.caller_holds_safeguarding_permission(uuid, text) OWNER TO fn_core_identity;
ALTER FUNCTION core.person_holds_safeguarding_handle(uuid) OWNER TO fn_core_identity;
ALTER FUNCTION core.person_related_to_tenant(uuid, uuid) OWNER TO fn_core_identity;
ALTER FUNCTION core.current_safeguarding_officers() OWNER TO fn_core_identity;
ALTER FUNCTION core.applicant_may_report() OWNER TO fn_core_identity;
ALTER FUNCTION core.safeguarding_officer_address(uuid) OWNER TO fn_core_identity;
REVOKE CREATE ON SCHEMA core FROM fn_core_identity;
