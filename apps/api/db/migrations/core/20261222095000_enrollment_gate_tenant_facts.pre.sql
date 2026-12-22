-- The tenant facts the enrollment gate needs (Milestone 1 task 16; REG-01,
-- HEF-01; PR review round 1). The gate reads the tenant's country, and
-- the country of a centre named as the place of delivery, for every
-- caller, including an applicant who is not a member of the franchise and
-- the worker, which has no read on core.tenants. Like
-- core.tenant_lifecycle_refusal() (task 15), these definers answer a code
-- only and are not limited to the caller's scope; they never return a
-- tenant's name or any other column.
--
-- String bodies (not SQL-standard RETURN bodies), so the functions add no
-- catalog dependency on core.tenants (the dump order stays as it was).
--
-- migration-safety: allow GRANT, SECURITY_DEFINER, OWNER_TO -- reason: two read-only definers owned by the NOLOGIN fn_core_tenancy (D3), executable only as FUNCTION_GRANTS lists

-- The country a tenant operates in; NULL for an unknown tenant or one
-- without a country (HQ, regions).
CREATE FUNCTION core.tenant_country_code(p_tenant_id uuid) RETURNS text
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
  SELECT t.country_code FROM core.tenants t WHERE t.id = p_tenant_id
$fn$;
COMMENT ON FUNCTION core.tenant_country_code(uuid) IS
  'The country a tenant operates in, for the enrollment gate (REG-01, task 16).';

-- The country of an active centre in the tenant's own subtree; NULL when
-- the id is not such a centre, so a franchise cannot name another
-- franchise's centre, or a centre in another country, as its place of
-- delivery (HEF-01 permitted locations).
CREATE FUNCTION core.centre_country_code(p_tenant_id uuid, p_centre_id uuid) RETURNS text
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
  SELECT t.country_code
    FROM core.tenant_closure c
    JOIN core.tenants t ON t.id = c.descendant_id
   WHERE c.ancestor_id = p_tenant_id AND c.descendant_id = p_centre_id
     AND t.type = 'centre' AND t.status = 'active'
$fn$;
COMMENT ON FUNCTION core.centre_country_code(uuid, uuid) IS
  'The country of an active centre under the tenant, for the enrollment gate (HEF-01, task 16).';

REVOKE ALL ON FUNCTION core.tenant_country_code(uuid), core.centre_country_code(uuid, uuid)
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION core.tenant_country_code(uuid), core.centre_country_code(uuid, uuid)
  TO app_api, app_api_hq, app_worker;

-- Ownership last: the ACL moves with it.
GRANT CREATE ON SCHEMA core TO fn_core_tenancy;
ALTER FUNCTION core.tenant_country_code(uuid) OWNER TO fn_core_tenancy;
ALTER FUNCTION core.centre_country_code(uuid, uuid) OWNER TO fn_core_tenancy;
REVOKE CREATE ON SCHEMA core FROM fn_core_tenancy;
