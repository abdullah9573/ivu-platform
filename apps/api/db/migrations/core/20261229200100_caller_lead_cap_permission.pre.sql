-- May the signed-in caller change one tenant's daily lead limit? For the
-- lead-limit definer (Milestone 1 task 23b; owner decision 2026-12-23;
-- SRS OPS-02, TEN-01; database design D3 "SECURITY DEFINER rules").
--
-- The HQ route checks `franchise.lifecycle.activate` on the franchise
-- through OpenFGA; admissions.set_lead_daily_cap() (owner
-- fn_admissions_lead_cap) checks the same rule again here, so a route bug
-- cannot let a franchise raise its own limit. The code is held only by the
-- HQ role `franchise_director` (role-catalog data since Milestone 1 task 1;
-- no catalog change), and its grant inherits down to the franchises.
-- This NEW definer, owned by fn_core_identity like
-- core.caller_holds_equivalence_permission() (20261226100100, not
-- replaced), answers one boolean about the signed-in caller only
-- (app.person_id(), never a person from a parameter): the tenant is not HQ
-- itself, is in the caller's scope (app.tenant_ids(), set from verified
-- identity and server-side membership), and the caller holds the code on
-- it. Only fn_admissions_lead_cap may execute it.
--
-- migration-safety: allow GRANT, SECURITY_DEFINER, OWNER_TO -- reason: a definer owned by the NOLOGIN fn_core_identity (D3), executable only by fn_admissions_lead_cap as FUNCTION_GRANTS lists; it answers one boolean about the caller's own permission on one tenant

CREATE FUNCTION core.caller_may_set_lead_cap(p_tenant_id uuid)
  RETURNS boolean
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  RETURN p_tenant_id IS NOT NULL
    AND p_tenant_id <> app.hq_tenant_id()
    AND p_tenant_id = ANY (app.tenant_ids())
    AND app.person_id() IS NOT NULL
    AND core.has_permission(app.person_id(), p_tenant_id, 'franchise.lifecycle.activate');
COMMENT ON FUNCTION core.caller_may_set_lead_cap(uuid) IS
  'The signed-in caller may change the tenant''s daily lead limit: HQ''s franchise permission on a tenant in scope (Milestone 1 task 23b).';

-- Privileges first: the ACL moves with the ownership.
REVOKE ALL ON FUNCTION core.caller_may_set_lead_cap(uuid) FROM PUBLIC;
GRANT USAGE ON SCHEMA core TO fn_admissions_lead_cap;
GRANT EXECUTE ON FUNCTION core.caller_may_set_lead_cap(uuid) TO fn_admissions_lead_cap;

-- ALTER ... OWNER TO needs CREATE on the schema for the new owner; granted
-- only for the hand-over and revoked right after.
GRANT CREATE ON SCHEMA core TO fn_core_identity;
ALTER FUNCTION core.caller_may_set_lead_cap(uuid) OWNER TO fn_core_identity;
REVOKE CREATE ON SCHEMA core FROM fn_core_identity;
