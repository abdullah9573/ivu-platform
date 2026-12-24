-- The domains of an exited franchise stop working (Milestone 1 task 52;
-- SRS TEN-09 "revoke ... domains"; FMS-07 domains of task 21).
--
-- 1. franchise.check_tenant_domain() (the invoker row trigger of task 21,
--    owned by the migration role, not an fn_* definer) is replaced to let
--    the offboarding caller (core.caller_may_offboard_tenant(): HQ
--    `core.tenant.offboard`, the franchise exited) revoke a pending or
--    verified domain of the franchise or its centres, and nothing else.
--    Every other rule of task 21 is kept word for word.
-- 2. franchise.offboarding_live_domains(tenant) (new definer, owner
--    fn_tenant_offboarding): how many domains of the franchise and its
--    centres are not revoked, for the offboarding caller only; the
--    checklist guard asks it before the domains step is stamped.
--
-- migration-safety: allow GRANT, SECURITY_DEFINER, OWNER_TO -- reason: one read definer owned by the NOLOGIN fn_tenant_offboarding (D3), executable only as FUNCTION_GRANTS lists, with the exact column grant and policy of the RLS manifest

CREATE OR REPLACE FUNCTION franchise.check_tenant_domain() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_me uuid := app.person_id();
BEGIN
  -- The offboarding of an exited franchise revokes its domains (task 52):
  -- only the status and the revoker change, from pending or verified.
  -- Nested, so the core check runs only for such a revocation (PL/pgSQL
  -- does not promise to stop at the first false operand).
  IF TG_OP = 'UPDATE' AND NEW.status = 'revoked' AND OLD.status IN ('pending', 'verified')
     AND app.person_id() IS NOT NULL THEN
    IF core.caller_may_offboard_tenant(NEW.tenant_id) THEN
      IF NEW.revoked_by IS DISTINCT FROM v_me OR NEW.revoked_at IS NULL
         OR NEW.domain IS DISTINCT FROM OLD.domain
         OR NEW.verification_token IS DISTINCT FROM OLD.verification_token
         OR NEW.added_by IS DISTINCT FROM OLD.added_by
         OR NEW.verified_by IS DISTINCT FROM OLD.verified_by
         OR NEW.verified_at IS DISTINCT FROM OLD.verified_at
         OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
        RAISE EXCEPTION 'franchise.domain_fixed: the offboarding only revokes the domain'
          USING ERRCODE = '23514';
      END IF;
      RETURN NEW;
    END IF;
  END IF;
  IF NOT franchise.onboarding_writer(TG_RELID, NEW.tenant_id) THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'pending' OR NEW.added_by IS DISTINCT FROM v_me OR NEW.row_version <> 1
       OR NEW.verified_by IS NOT NULL OR NEW.revoked_by IS NOT NULL THEN
      RAISE EXCEPTION 'franchise.domain_start: a domain starts pending, added by the caller'
        USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.domain IS DISTINCT FROM OLD.domain
     OR NEW.verification_token IS DISTINCT FROM OLD.verification_token
     OR NEW.added_by IS DISTINCT FROM OLD.added_by
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'franchise.domain_fixed: a domain and its token never change'
      USING ERRCODE = '23514';
  END IF;
  IF NEW.status IS DISTINCT FROM OLD.status THEN
    IF NOT ((OLD.status = 'pending' AND NEW.status = 'verified'
             AND NEW.verified_by IS NOT DISTINCT FROM v_me AND NEW.verified_at IS NOT NULL)
            OR (OLD.status IN ('pending', 'verified') AND NEW.status = 'revoked'
                AND NEW.revoked_by IS NOT DISTINCT FROM v_me AND NEW.revoked_at IS NOT NULL)) THEN
      RAISE EXCEPTION 'franchise.domain_transition_invalid: % -> % is not allowed',
        OLD.status, NEW.status
        USING ERRCODE = '22023';
    END IF;
  ELSIF NEW.verified_by IS DISTINCT FROM OLD.verified_by
        OR NEW.revoked_by IS DISTINCT FROM OLD.revoked_by THEN
    RAISE EXCEPTION 'franchise.domain_fixed: the actors change only with the status'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION franchise.check_tenant_domain() IS
  'Row trigger before writes: HQ adds, verifies and revokes a franchise''s domains (FMS-07); the offboarding of an exited franchise revokes them (task 52).';

CREATE FUNCTION franchise.offboarding_live_domains(p_tenant_id uuid)
  RETURNS bigint
  LANGUAGE plpgsql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  RETURN (SELECT count(*) FROM franchise.tenant_domains d
           WHERE d.tenant_id = ANY (core.offboarding_tenants(p_tenant_id))
             AND d.status <> 'revoked');
END
$fn$;
COMMENT ON FUNCTION franchise.offboarding_live_domains(uuid) IS
  'How many domains of an exited franchise and its centres are not revoked, for the offboarding caller only (task 52).';

GRANT USAGE ON SCHEMA app, franchise TO fn_tenant_offboarding;
GRANT EXECUTE ON FUNCTION app.person_id(), app.tenant_ids(), app.hq_tenant_id()
  TO fn_tenant_offboarding;
GRANT SELECT (tenant_id, status) ON franchise.tenant_domains TO fn_tenant_offboarding;
CREATE POLICY offboarding_select ON franchise.tenant_domains FOR SELECT
  TO fn_tenant_offboarding USING (true);

-- Privileges first: the ACL moves with the ownership.
REVOKE ALL ON FUNCTION franchise.offboarding_live_domains(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION franchise.offboarding_live_domains(uuid) TO app_api;

-- ALTER ... OWNER TO needs CREATE on the schema for the new owner; granted
-- only for the hand-over and revoked right after.
GRANT CREATE ON SCHEMA franchise TO fn_tenant_offboarding;
ALTER FUNCTION franchise.offboarding_live_domains(uuid) OWNER TO fn_tenant_offboarding;
REVOKE CREATE ON SCHEMA franchise FROM fn_tenant_offboarding;
