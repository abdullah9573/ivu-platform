-- The franchise whose agreement governs a tenant's sales (Milestone 1 task
-- 20; FMS-02, FMS-06; the agreement step of the task 16 enrollment gate).
-- A franchise or master franchise is governed by its own agreement; a
-- centre by the nearest franchise above it; HQ, regions and countries by
-- none (HQ sells under its own authority). Like core.tenant_country_code()
-- (task 16), this definer answers for every caller, an applicant included,
-- with an id only, and is not limited to the caller's scope; the gate then
-- reads the agreement through franchise.agreement_refusal() in its own
-- transaction (D9).
--
-- A string body (not an SQL-standard RETURN body), so the function adds no
-- catalog dependency on core.tenants.
--
-- migration-safety: allow GRANT, SECURITY_DEFINER, OWNER_TO -- reason: one read-only definer owned by the NOLOGIN fn_core_tenancy (D3), executable only as FUNCTION_GRANTS lists

CREATE FUNCTION core.governing_franchise_id(p_tenant_id uuid) RETURNS uuid
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
  SELECT t.id
    FROM core.tenant_closure c
    JOIN core.tenants t ON t.id = c.ancestor_id
   WHERE c.descendant_id = p_tenant_id AND t.type IN ('franchise', 'master_franchise')
   ORDER BY c.depth
   LIMIT 1
$fn$;
COMMENT ON FUNCTION core.governing_franchise_id(uuid) IS
  'The nearest franchise or master franchise at or above a tenant, whose agreement governs its sales (task 20).';

REVOKE ALL ON FUNCTION core.governing_franchise_id(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION core.governing_franchise_id(uuid) TO app_api, app_api_hq, app_worker;

-- Ownership last: the ACL moves with it.
GRANT CREATE ON SCHEMA core TO fn_core_tenancy;
ALTER FUNCTION core.governing_franchise_id(uuid) OWNER TO fn_core_tenancy;
REVOKE CREATE ON SCHEMA core FROM fn_core_tenancy;
