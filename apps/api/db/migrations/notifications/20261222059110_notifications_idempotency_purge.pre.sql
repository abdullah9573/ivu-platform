-- Retention of notifications.idempotency_keys (database design D3 "SECURITY
-- DEFINER rules", D13; threat model OBX-6; Milestone 1 task 59). The worker
-- calls notifications.purge_expired_idempotency_keys() with the core purge,
-- on the same schedule, as app_worker; the function runs as the NOLOGIN
-- owner fn_notifications_retention (already the delivery-key purge owner),
-- whose policies see and delete expired rows only. In its own file because
-- it sets a search_path (migration-safety rule on files that change one).
--
-- migration-safety: allow GRANT, SECURITY_DEFINER, OWNER_TO -- reason: the notifications idempotency purge owned by the NOLOGIN fn_notifications_retention and executable only by app_worker (D3)

-- Deletes at most p_limit expired keys, oldest first, and returns how many.
-- A cross-tenant system job: it takes no tenant from its caller and touches
-- only rows past their retention, which hold IDs and hashes only, so it
-- writes no audit event (like the core purge, decision log 2026-12-19).
CREATE FUNCTION notifications.purge_expired_idempotency_keys(p_limit integer) RETURNS integer
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  purged integer;
BEGIN
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 10000 THEN
    RAISE EXCEPTION 'idempotency.purge_limit: the batch size is 1 to 10000'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  DELETE FROM notifications.idempotency_keys k
   WHERE (k.tenant_id, k.principal_id, k.key) IN (
           SELECT e.tenant_id, e.principal_id, e.key
             FROM notifications.idempotency_keys e
            WHERE e.expires_at < pg_catalog.now()
            ORDER BY e.expires_at
            LIMIT p_limit);
  GET DIAGNOSTICS purged = ROW_COUNT;
  RETURN purged;
END
$fn$;
COMMENT ON FUNCTION notifications.purge_expired_idempotency_keys(integer) IS
  'Retention purge of notifications.idempotency_keys (OBX-6): deletes up to p_limit expired rows.';

-- Privileges first: the ACL moves with the ownership.
REVOKE ALL ON FUNCTION notifications.purge_expired_idempotency_keys(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION notifications.purge_expired_idempotency_keys(integer) TO app_worker;
-- ALTER ... OWNER TO needs CREATE on the schema for the new owner; granted
-- only for the hand-over and revoked right after.
GRANT CREATE ON SCHEMA notifications TO fn_notifications_retention;
ALTER FUNCTION notifications.purge_expired_idempotency_keys(integer) OWNER TO fn_notifications_retention;
REVOKE CREATE ON SCHEMA notifications FROM fn_notifications_retention;
