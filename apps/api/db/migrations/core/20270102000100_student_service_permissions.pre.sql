-- The student's catalog codes for their own safeguarding reports and help
-- tickets (Milestone 2 task 2; SRS OPS-09, REG-04, CMS-SVC-02; role catalog:
-- the self-scope `student` role holds `safeguarding.report.create` and
-- `services.ticket.create`, Milestone 1 task 65; database design D3, D16).
--
-- As for core.applicant_may_report() and core.applicant_may_open_ticket(),
-- two NEW definers owned by fn_core_identity answer one boolean each:
-- whether the catalog's self-scope `student` role holds the code, so the
-- student routes follow the owner-approved catalog. Only the matching
-- services owner may execute each.
--
-- A third definer, owned by fn_core_tenancy (which reads every tenant),
-- answers whether a tenant is no longer active: the tenant itself, or any
-- franchise or master franchise above it (a centre under a suspended
-- franchise, as core.tenant_lifecycle_refusal() reads it, review S2), has
-- been suspended, has expired, was terminated or has exited. A student's cases
-- then go to HQ (decision 2026-12-25, under standing authority: students
-- are protected and a safeguarding report is never refused). Only the
-- student case-tenant definer's owner, fn_sis_links, may execute it.
--
-- migration-safety: allow GRANT, SECURITY_DEFINER, OWNER_TO -- reason: two definers owned by the NOLOGIN fn_core_identity and one by fn_core_tenancy (D3), executable only by fn_services_safeguarding, fn_services_helpdesk and fn_sis_links as FUNCTION_GRANTS lists

CREATE FUNCTION core.student_may_report()
  RETURNS boolean
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  RETURN EXISTS (SELECT 1 FROM core.roles r
                   JOIN core.role_permissions rp ON rp.role_id = r.id
                  WHERE r.code = 'student' AND r.scope_level = 'self' AND r.status = 'active'
                    AND rp.permission_code = 'safeguarding.report.create');
COMMENT ON FUNCTION core.student_may_report() IS
  'Whether the self-scope student role holds safeguarding.report.create in the catalog (Milestone 2 task 2).';

CREATE FUNCTION core.student_may_open_ticket()
  RETURNS boolean
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  RETURN EXISTS (SELECT 1 FROM core.roles r
                   JOIN core.role_permissions rp ON rp.role_id = r.id
                  WHERE r.code = 'student' AND r.scope_level = 'self' AND r.status = 'active'
                    AND rp.permission_code = 'services.ticket.create');
COMMENT ON FUNCTION core.student_may_open_ticket() IS
  'Whether the self-scope student role holds services.ticket.create in the catalog (Milestone 2 task 2).';

CREATE FUNCTION core.tenant_no_longer_active(p_tenant_id uuid)
  RETURNS boolean
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  RETURN EXISTS (SELECT 1 FROM core.tenant_closure c
                   JOIN core.tenants t ON t.id = c.ancestor_id
                  WHERE c.descendant_id = p_tenant_id
                    AND (c.depth = 0 OR t.type IN ('franchise', 'master_franchise'))
                    AND t.status IN ('suspended', 'expired', 'terminated', 'exited'));
COMMENT ON FUNCTION core.tenant_no_longer_active(uuid) IS
  'Whether a tenant, or a franchise or master franchise above it, has been suspended, has expired, was terminated or has exited (Milestone 2 task 2: its students'' cases go to HQ).';

-- Privileges first: the ACL moves with the ownership.
REVOKE ALL ON FUNCTION core.student_may_report(), core.student_may_open_ticket() FROM PUBLIC;
REVOKE ALL ON FUNCTION core.tenant_no_longer_active(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION core.tenant_no_longer_active(uuid) TO fn_sis_links;
GRANT EXECUTE ON FUNCTION core.student_may_report() TO fn_services_safeguarding;
GRANT EXECUTE ON FUNCTION core.student_may_open_ticket() TO fn_services_helpdesk;

-- ALTER ... OWNER TO needs CREATE on the schema for the new owner; granted
-- only for the hand-over and revoked right after.
GRANT CREATE ON SCHEMA core TO fn_core_identity;
ALTER FUNCTION core.student_may_report() OWNER TO fn_core_identity;
ALTER FUNCTION core.student_may_open_ticket() OWNER TO fn_core_identity;
REVOKE CREATE ON SCHEMA core FROM fn_core_identity;
GRANT CREATE ON SCHEMA core TO fn_core_tenancy;
ALTER FUNCTION core.tenant_no_longer_active(uuid) OWNER TO fn_core_tenancy;
REVOKE CREATE ON SCHEMA core FROM fn_core_tenancy;
