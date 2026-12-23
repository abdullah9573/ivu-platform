-- The helpdesk permission checks (Milestone 1 task 55; SRS CMS-SVC-02,
-- NFR-06, OPS-09, REG-06; database design D3 "SECURITY DEFINER rules",
-- D15, D16; decision log 2026-12-26).
--
-- The helpdesk routes check their permission through OpenFGA; the helpdesk
-- definers (owner fn_services_helpdesk) check the same code again in the
-- database, so a route bug cannot let a franchise read a sensitive case, a
-- complaint about itself or another franchise's ticket. As for
-- core.caller_holds_safeguarding_permission() (20261224300300), NEW definers
-- owned by fn_core_identity answer one boolean or id each, for exactly the
-- three helpdesk codes of the role catalog (task 65):
--
--   core.caller_holds_ticket_permission(tenant, code): the signed-in caller
--     (app.person_id(), never a parameter).
--     services.ticket.create          core.has_permission() on the tenant
--                                     (franchise staff; the ticket's tenant
--                                     comes from this verified membership).
--     services.ticket.manage          a standard grant (never break-glass,
--                                     never while a suspected-takeover
--                                     removal is pending) held ON the tenant
--                                     itself, never inherited from above
--                                     (core.holds_own_tenant_permission()):
--                                     the franchise's support_agent, or the
--                                     HQ support agent on the HQ tenant. An
--                                     HQ agent's role inherits down, so
--                                     without this it could work a
--                                     franchise's queue through the
--                                     franchise seat and skip the routing
--                                     to HQ (need to know, commit review).
--     services.sensitive_case.handle  on the HQ tenant only, standard grant.
--   core.person_holds_ticket_manage(person, tenant): whether a person may be
--     given a ticket of that tenant's queue (the assignment rule).
--   core.person_holds_sensitive_case_handle(person): whether a person is a
--     current support specialist (the routing and hand-over rule).
--   core.current_support_specialists(): every current specialist, for the
--     automatic routing of a sensitive case.
--   core.applicant_may_open_ticket(): whether the catalog's self-scope
--     `applicant` role holds `services.ticket.create` (task 65), so the
--     applicant route follows the owner-approved catalog.
--   core.tenant_subtree(tenant): the tenant and every tenant below it, so
--     the helpdesk queries name their tenants and use indexes that lead
--     with the tenant (D3).
--   core.ticket_handling_tenant(tenant): whose support agents handle a
--     non-sensitive ticket raised on a tenant: the nearest franchise (or
--     master franchise) at or above it, so a centre's tickets go to its
--     franchise; HQ for HQ, a region or a country. Owned by fn_core_grants,
--     which already reads the tenant type (the role-grant checks, task 12).
--
-- migration-safety: allow GRANT, SECURITY_DEFINER, OWNER_TO -- reason: definers owned by the NOLOGIN fn_core_identity and fn_core_grants (D3); executable only by fn_services_helpdesk, as FUNCTION_GRANTS lists

-- core.holds_standard_permission() without inheritance: the grant's own
-- tenant is the tenant asked about. Its owner only (the two helpdesk
-- checks below call it).
CREATE FUNCTION core.holds_own_tenant_permission(p_person_id uuid, p_tenant_id uuid,
                                                 p_permission_code text)
  RETURNS boolean
  LANGUAGE sql
  STABLE
  SET search_path = pg_catalog, pg_temp
  RETURN p_person_id IS NOT NULL AND p_tenant_id IS NOT NULL AND EXISTS (
    SELECT 1
      FROM core.role_grants g
      JOIN core.memberships m ON m.tenant_id = g.tenant_id AND m.id = g.membership_id
      JOIN core.roles r ON r.id = g.role_id
      JOIN core.role_permissions rp
        ON rp.role_id = g.role_id AND rp.permission_code = p_permission_code
     WHERE m.person_id = p_person_id
       AND m.status = 'active'
       AND m.valid_from <= pg_catalog.now()
       AND (m.valid_to IS NULL OR m.valid_to > pg_catalog.now())
       AND g.tenant_id = p_tenant_id
       AND g.status = 'approved'
       AND g.kind <> 'break_glass'
       AND g.revoked_at IS NULL
       AND g.valid_from <= pg_catalog.now()
       AND (g.valid_to IS NULL OR g.valid_to > pg_catalog.now())
       AND g.scope_object_id IS NULL
       AND r.status = 'active'
       AND NOT (r.scope_level <> 'self' AND core.privileged_grants_suspended(p_person_id)));
COMMENT ON FUNCTION core.holds_own_tenant_permission(uuid, uuid, text) IS
  'A standard grant of a permission on the tenant itself, never inherited (Milestone 1 task 55); its owner only.';

CREATE FUNCTION core.caller_holds_ticket_permission(p_tenant_id uuid, p_permission_code text)
  RETURNS boolean
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  RETURN p_tenant_id IS NOT NULL
    AND app.person_id() IS NOT NULL
    AND CASE p_permission_code
          WHEN 'services.ticket.create'
            THEN core.has_permission(app.person_id(), p_tenant_id, p_permission_code)
          WHEN 'services.ticket.manage'
            THEN core.holds_own_tenant_permission(app.person_id(), p_tenant_id,
                                                  p_permission_code)
          WHEN 'services.sensitive_case.handle'
            THEN p_tenant_id = app.hq_tenant_id()
                 AND core.holds_standard_permission(app.person_id(), p_tenant_id,
                                                    p_permission_code)
          ELSE false
        END;
COMMENT ON FUNCTION core.caller_holds_ticket_permission(uuid, text) IS
  'The signed-in caller holds one of the three helpdesk permissions on a tenant (Milestone 1 task 55).';

CREATE FUNCTION core.person_holds_ticket_manage(p_person_id uuid, p_tenant_id uuid)
  RETURNS boolean
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  RETURN p_person_id IS NOT NULL AND p_tenant_id IS NOT NULL
    AND core.holds_own_tenant_permission(p_person_id, p_tenant_id, 'services.ticket.manage');
COMMENT ON FUNCTION core.person_holds_ticket_manage(uuid, uuid) IS
  'Whether a person works a tenant''s helpdesk queue through a standard grant on that tenant itself (Milestone 1 task 55).';

CREATE FUNCTION core.person_holds_sensitive_case_handle(p_person_id uuid)
  RETURNS boolean
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  RETURN p_person_id IS NOT NULL
    AND core.holds_standard_permission(p_person_id, app.hq_tenant_id(),
                                       'services.sensitive_case.handle');
COMMENT ON FUNCTION core.person_holds_sensitive_case_handle(uuid) IS
  'Whether a person is a current HQ support specialist through a standard grant (Milestone 1 task 55).';

CREATE FUNCTION core.current_support_specialists()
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
                                          'services.sensitive_case.handle');
END
$fn$;
COMMENT ON FUNCTION core.current_support_specialists() IS
  'Every current HQ support specialist through a standard grant (Milestone 1 task 55, CMS-SVC-02).';

CREATE FUNCTION core.applicant_may_open_ticket()
  RETURNS boolean
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  RETURN EXISTS (SELECT 1 FROM core.roles r
                   JOIN core.role_permissions rp ON rp.role_id = r.id
                  WHERE r.code = 'applicant' AND r.scope_level = 'self' AND r.status = 'active'
                    AND rp.permission_code = 'services.ticket.create');
COMMENT ON FUNCTION core.applicant_may_open_ticket() IS
  'Whether the self-scope applicant role holds services.ticket.create in the catalog (Milestone 1 task 55).';

CREATE FUNCTION core.tenant_subtree(p_tenant_id uuid)
  RETURNS uuid[]
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  RETURN (SELECT pg_catalog.array_agg(c.descendant_id) FROM core.tenant_closure c
           WHERE c.ancestor_id = p_tenant_id);
COMMENT ON FUNCTION core.tenant_subtree(uuid) IS
  'A tenant and every tenant below it (Milestone 1 task 55, the helpdesk queries).';

CREATE FUNCTION core.ticket_handling_tenant(p_tenant_id uuid)
  RETURNS uuid
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  RETURN COALESCE(
    (SELECT c.ancestor_id
       FROM core.tenant_closure c
       JOIN core.tenants t ON t.id = c.ancestor_id
      WHERE c.descendant_id = p_tenant_id
        AND t.type IN ('franchise', 'master_franchise')
      ORDER BY c.depth
      LIMIT 1),
    app.hq_tenant_id());
COMMENT ON FUNCTION core.ticket_handling_tenant(uuid) IS
  'The nearest franchise at or above a tenant, or HQ: whose support agents handle its tickets (Milestone 1 task 55).';

-- Privileges first: the ACL moves with the ownership.
REVOKE ALL ON FUNCTION core.holds_own_tenant_permission(uuid, uuid, text),
  core.caller_holds_ticket_permission(uuid, text),
  core.person_holds_ticket_manage(uuid, uuid), core.person_holds_sensitive_case_handle(uuid),
  core.current_support_specialists(), core.applicant_may_open_ticket(),
  core.tenant_subtree(uuid), core.ticket_handling_tenant(uuid)
  FROM PUBLIC;
GRANT USAGE ON SCHEMA core TO fn_services_helpdesk;
GRANT EXECUTE ON FUNCTION core.caller_holds_ticket_permission(uuid, text),
  core.person_holds_ticket_manage(uuid, uuid), core.person_holds_sensitive_case_handle(uuid),
  core.current_support_specialists(), core.applicant_may_open_ticket(),
  core.tenant_subtree(uuid), core.ticket_handling_tenant(uuid)
  TO fn_services_helpdesk;

-- ALTER ... OWNER TO needs CREATE on the schema for the new owner; granted
-- only for the hand-over and revoked right after.
GRANT CREATE ON SCHEMA core TO fn_core_identity;
ALTER FUNCTION core.holds_own_tenant_permission(uuid, uuid, text) OWNER TO fn_core_identity;
ALTER FUNCTION core.caller_holds_ticket_permission(uuid, text) OWNER TO fn_core_identity;
ALTER FUNCTION core.person_holds_ticket_manage(uuid, uuid) OWNER TO fn_core_identity;
ALTER FUNCTION core.person_holds_sensitive_case_handle(uuid) OWNER TO fn_core_identity;
ALTER FUNCTION core.current_support_specialists() OWNER TO fn_core_identity;
ALTER FUNCTION core.applicant_may_open_ticket() OWNER TO fn_core_identity;
ALTER FUNCTION core.tenant_subtree(uuid) OWNER TO fn_core_identity;
REVOKE CREATE ON SCHEMA core FROM fn_core_identity;
GRANT CREATE ON SCHEMA core TO fn_core_grants;
ALTER FUNCTION core.ticket_handling_tenant(uuid) OWNER TO fn_core_grants;
REVOKE CREATE ON SCHEMA core FROM fn_core_grants;
