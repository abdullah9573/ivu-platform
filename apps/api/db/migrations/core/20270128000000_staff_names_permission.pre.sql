-- Whether the caller may see the staff list's display names (Milestone 2
-- task 4, the Milestone 1 task 3 follow-up; SRS OPS-05, SEC-08; database
-- design D3 "SECURITY DEFINER rules").
--
-- The membership routes already need `core.membership.manage` on the path's
-- tenant (OpenFGA); the names, decrypted on the server, go only to a caller
-- who holds that code on that very tenant as its current staff: a master
-- franchise's or HQ's administrator, whose role inherits down, manages a
-- child franchise's staff but does not read their names (row 4: "only for
-- callers holding core.membership.manage on the same tenant"). As
-- core.caller_holds_remediation_permission() (20270120000000), a NEW
-- definer owned by fn_core_identity answers one boolean about the signed-in
-- caller (app.person_id(), never a person from a parameter) on one tenant.
-- app_api executes it.
--
-- migration-safety: allow GRANT, SECURITY_DEFINER, OWNER_TO -- reason: one definer owned by the NOLOGIN fn_core_identity (D3), executable only by app_api as FUNCTION_GRANTS lists; it answers one boolean about the caller's own permission on one tenant for one fixed code

CREATE FUNCTION core.caller_reads_staff_names(p_tenant_id uuid)
  RETURNS boolean
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  RETURN p_tenant_id IS NOT NULL
    AND app.person_id() IS NOT NULL
    AND EXISTS (SELECT 1 FROM core.memberships m
                 WHERE m.tenant_id = p_tenant_id AND m.person_id = app.person_id()
                   AND m.status = 'active' AND m.valid_from <= pg_catalog.now()
                   AND (m.valid_to IS NULL OR m.valid_to > pg_catalog.now()))
    AND core.has_permission(app.person_id(), p_tenant_id, 'core.membership.manage');
COMMENT ON FUNCTION core.caller_reads_staff_names(uuid) IS
  'The signed-in caller is current staff of the tenant and holds core.membership.manage on it: the staff list shows names (Milestone 2 task 4).';

-- Privileges first: the ACL moves with the ownership.
REVOKE ALL ON FUNCTION core.caller_reads_staff_names(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION core.caller_reads_staff_names(uuid) TO app_api;

-- ALTER ... OWNER TO needs CREATE on the schema for the new owner; granted
-- only for the hand-over and revoked right after.
GRANT CREATE ON SCHEMA core TO fn_core_identity;
ALTER FUNCTION core.caller_reads_staff_names(uuid) OWNER TO fn_core_identity;
REVOKE CREATE ON SCHEMA core FROM fn_core_identity;
