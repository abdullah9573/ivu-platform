-- Core reads of the franchise renewal work (Milestone 1 task 50, go-live
-- gate (e); SRS FMS-10 "notify owners before expiry, track remediation and
-- renewal", FMS-08; database design D3 "SECURITY DEFINER rules"; decision
-- log 2026-12-24).
--
-- Three new code-only definers, each with its own name (no migration can
-- replace a function owned by a NOINHERIT fn_* role, 20261223200000):
--
-- * core.caller_holds_renewal_permission(tenant): whether the signed-in
--   caller (app.person_id(), never a parameter) holds
--   `franchise.renewal.manage` on one tenant, for the franchise module's
--   renewal triggers. Owner fn_core_identity; app_api only.
-- * core.renewal_notice_recipients(tenant, audience, person): who a renewal
--   notice goes to and on which tenant it goes out (the tenant whose staff
--   link lets the email job read the address): the franchise's current
--   owner memberships (FMS-10 "notify owners") on the franchise, and the HQ
--   staff who hold `franchise.renewal.manage` through a standard grant on
--   HQ; or one named person (a remediation item's owner) where they are
--   current staff. Ids only. Owner fn_core_identity; fn_franchise_renewal
--   only.
-- * core.franchise_lifecycle_status(tenant): the lifecycle status of a
--   franchise or master franchise tenant (NULL for any other tenant), for
--   the reminder job, which sends reminders only to live franchises. Owner
--   fn_core_tenancy; fn_franchise_renewal only.
--
-- migration-safety: allow GRANT, SECURITY_DEFINER, OWNER_TO -- reason: definers owned by the NOLOGIN fn_core_identity and fn_core_tenancy (D3), executable only by app_api or fn_franchise_renewal as FUNCTION_GRANTS lists; they answer a boolean, a status code or ids

CREATE FUNCTION core.caller_holds_renewal_permission(p_tenant_id uuid)
  RETURNS boolean
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  RETURN p_tenant_id IS NOT NULL
    AND app.person_id() IS NOT NULL
    AND core.has_permission(app.person_id(), p_tenant_id, 'franchise.renewal.manage');
COMMENT ON FUNCTION core.caller_holds_renewal_permission(uuid) IS
  'The signed-in caller holds franchise.renewal.manage on the tenant (renewal and remediation, task 50).';

CREATE FUNCTION core.renewal_notice_recipients(p_tenant_id uuid, p_audience text,
                                               p_person_id uuid)
  RETURNS TABLE (person_id uuid, notice_tenant_id uuid)
  LANGUAGE plpgsql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF p_tenant_id IS NULL OR p_audience IS NULL
     OR p_audience NOT IN ('owners_and_hq', 'hq', 'person') THEN
    RAISE EXCEPTION 'core.recipients_invalid: a tenant and a known audience are required'
      USING ERRCODE = '22023';
  END IF;
  IF p_audience = 'person' THEN
    -- The named person where they are current staff: the franchise first,
    -- else HQ; nobody when they are neither (a leaver is not told).
    RETURN QUERY
      SELECT m.person_id, m.tenant_id
        FROM core.memberships m
       WHERE m.person_id = p_person_id
         AND m.tenant_id IN (p_tenant_id, app.hq_tenant_id())
         AND m.status = 'active'
         AND m.valid_from <= pg_catalog.now()
         AND (m.valid_to IS NULL OR m.valid_to > pg_catalog.now())
       ORDER BY (m.tenant_id = p_tenant_id) DESC
       LIMIT 1;
    RETURN;
  END IF;
  IF p_audience = 'owners_and_hq' THEN
    RETURN QUERY
      SELECT DISTINCT m.person_id, m.tenant_id
        FROM core.memberships m
       WHERE m.tenant_id = p_tenant_id
         AND m.kind = 'owner'
         AND m.status = 'active'
         AND m.valid_from <= pg_catalog.now()
         AND (m.valid_to IS NULL OR m.valid_to > pg_catalog.now());
  END IF;
  RETURN QUERY
    SELECT DISTINCT m.person_id, m.tenant_id
      FROM core.memberships m
     WHERE m.tenant_id = app.hq_tenant_id()
       AND m.status = 'active'
       AND m.valid_from <= pg_catalog.now()
       AND (m.valid_to IS NULL OR m.valid_to > pg_catalog.now())
       AND core.holds_standard_permission(m.person_id, app.hq_tenant_id(),
                                          'franchise.renewal.manage');
END
$fn$;
COMMENT ON FUNCTION core.renewal_notice_recipients(uuid, text, uuid) IS
  'Who a renewal notice goes to, and on which tenant: franchise owners, HQ renewal managers or one current staff member (task 50, FMS-10).';

CREATE FUNCTION core.franchise_lifecycle_status(p_tenant_id uuid)
  RETURNS text
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  RETURN (SELECT t.status FROM core.tenants t
           WHERE t.id = p_tenant_id AND t.type IN ('franchise', 'master_franchise'));
COMMENT ON FUNCTION core.franchise_lifecycle_status(uuid) IS
  'The lifecycle status of a franchise tenant, NULL for any other tenant (the renewal reminder job, task 50).';

-- Privileges first: the ACL moves with the ownership.
REVOKE ALL ON FUNCTION core.caller_holds_renewal_permission(uuid),
  core.renewal_notice_recipients(uuid, text, uuid),
  core.franchise_lifecycle_status(uuid)
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION core.caller_holds_renewal_permission(uuid) TO app_api;
GRANT EXECUTE ON FUNCTION core.renewal_notice_recipients(uuid, text, uuid),
  core.franchise_lifecycle_status(uuid)
  TO fn_franchise_renewal;
GRANT USAGE ON SCHEMA core TO fn_franchise_renewal;

-- ALTER ... OWNER TO needs CREATE on the schema for the new owner; granted
-- only for the hand-over and revoked right after.
GRANT CREATE ON SCHEMA core TO fn_core_identity, fn_core_tenancy;
ALTER FUNCTION core.caller_holds_renewal_permission(uuid) OWNER TO fn_core_identity;
ALTER FUNCTION core.renewal_notice_recipients(uuid, text, uuid) OWNER TO fn_core_identity;
ALTER FUNCTION core.franchise_lifecycle_status(uuid) OWNER TO fn_core_tenancy;
REVOKE CREATE ON SCHEMA core FROM fn_core_identity, fn_core_tenancy;
