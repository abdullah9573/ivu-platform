-- Whether a tenant is under an active legal hold (Milestone 1 task 52;
-- SRS TEN-09 "securely delete eligible local copies", SEC-08; task 46
-- legal holds). The offboarding of an exited franchise deletes nothing of
-- a tenant under a hold: every local copy is kept with the basis
-- `legal_hold` until the hold is released.
--
-- privacy.tenant_on_hold(tenant): a definer owned by fn_privacy_requests,
-- which already reads privacy.legal_holds (the holds of task 46); it takes
-- the holds lock (advisory key 24) like every other hold check, so a hold
-- placed at the same time is seen; the API destroys keys in the same
-- transaction, after the answer and before the lock is released, so a
-- hold placed meanwhile waits and is never missed. Only the offboarding
-- caller (core.caller_may_offboard_tenant()) may ask; any other caller, or
-- a tenant outside the caller's scope, is refused (fail closed).
--
-- migration-safety: allow GRANT, SECURITY_DEFINER, OWNER_TO -- reason: one read definer owned by the NOLOGIN fn_privacy_requests (D3), executable only as FUNCTION_GRANTS lists

CREATE FUNCTION privacy.tenant_on_hold(p_tenant_id uuid) RETURNS boolean
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  -- Only the offboarding caller asks, and an unknown or out-of-scope tenant
  -- is refused, never answered "not held" (fail closed on a deletion path).
  IF p_tenant_id IS NULL OR NOT core.caller_may_offboard_tenant(p_tenant_id) THEN
    RAISE EXCEPTION 'privacy.permission_denied: the caller may not ask about this tenant''s holds'
      USING ERRCODE = '42501';
  END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(738685, 24);
  RETURN EXISTS (SELECT 1 FROM privacy.legal_holds h
                  WHERE h.tenant_id = app.hq_tenant_id() AND h.released_at IS NULL
                    AND h.scope_type = 'tenant' AND h.scope_id = p_tenant_id);
END
$fn$;
COMMENT ON FUNCTION privacy.tenant_on_hold(uuid) IS
  'Whether a tenant is under an active legal hold (SEC-08; the offboarding deletion of task 52).';

-- Privileges first: the ACL moves with the ownership.
REVOKE ALL ON FUNCTION privacy.tenant_on_hold(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION privacy.tenant_on_hold(uuid) TO app_api;

GRANT CREATE ON SCHEMA privacy TO fn_privacy_requests;
ALTER FUNCTION privacy.tenant_on_hold(uuid) OWNER TO fn_privacy_requests;
REVOKE CREATE ON SCHEMA privacy FROM fn_privacy_requests;
