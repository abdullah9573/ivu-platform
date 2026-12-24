-- The caller's franchise-side renewal permissions, for the franchise
-- module's renewal policies and triggers (Milestone 1 task 50, FMS-10;
-- owner decision 2026-12-24, role catalog approval m1-owner-role-additions;
-- database design D3 "SECURITY DEFINER rules").
--
-- The franchise admin reads its own franchise's renewal case
-- (`franchise.agreement.read`) and submits evidence for the remediation
-- items HQ assigned to the franchise (`franchise.remediation_evidence.submit`).
-- The routes check the codes through OpenFGA; the franchise policies and
-- triggers (next migration) check them again in the database, so a route
-- bug cannot let other franchise staff read or write the case. As for
-- core.caller_holds_renewal_permission() (20261228900100), a NEW definer
-- owned by fn_core_identity answers one boolean about the signed-in caller
-- (app.person_id(), never a person from a parameter) on one tenant, for
-- exactly these two codes; any other code is false. "Own franchise" means
-- the caller is current staff of that very tenant: a master franchise's
-- admin, whose role inherits down, does not read or write a child
-- franchise's renewal (security review). app_api executes it, because
-- policies and invoker triggers run as the querying role.
--
-- migration-safety: allow GRANT, SECURITY_DEFINER, OWNER_TO -- reason: one definer owned by the NOLOGIN fn_core_identity (D3), executable only by app_api as FUNCTION_GRANTS lists; it answers one boolean about the caller's own permission on one tenant for two fixed codes

CREATE FUNCTION core.caller_holds_remediation_permission(p_tenant_id uuid, p_permission_code text)
  RETURNS boolean
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  RETURN p_tenant_id IS NOT NULL
    AND p_permission_code IN ('franchise.agreement.read', 'franchise.remediation_evidence.submit')
    AND app.person_id() IS NOT NULL
    AND EXISTS (SELECT 1 FROM core.memberships m
                 WHERE m.tenant_id = p_tenant_id AND m.person_id = app.person_id()
                   AND m.status = 'active' AND m.valid_from <= pg_catalog.now()
                   AND (m.valid_to IS NULL OR m.valid_to > pg_catalog.now()))
    AND core.has_permission(app.person_id(), p_tenant_id, p_permission_code);
COMMENT ON FUNCTION core.caller_holds_remediation_permission(uuid, text) IS
  'The signed-in caller is current staff of the tenant and holds franchise.agreement.read or franchise.remediation_evidence.submit on it (task 50, owner decision 2026-12-24).';

-- Privileges first: the ACL moves with the ownership.
REVOKE ALL ON FUNCTION core.caller_holds_remediation_permission(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION core.caller_holds_remediation_permission(uuid, text) TO app_api;

-- ALTER ... OWNER TO needs CREATE on the schema for the new owner; granted
-- only for the hand-over and revoked right after.
GRANT CREATE ON SCHEMA core TO fn_core_identity;
ALTER FUNCTION core.caller_holds_remediation_permission(uuid, text) OWNER TO fn_core_identity;
REVOKE CREATE ON SCHEMA core FROM fn_core_identity;
