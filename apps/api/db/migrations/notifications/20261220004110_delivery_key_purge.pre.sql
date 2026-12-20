-- Retention of notifications.delivery_keys (data model 2.15: purged after 30
-- days; database design D3 "SECURITY DEFINER rules"; Milestone 1 task 7). The
-- worker calls notifications.purge_expired_delivery_keys() daily as
-- app_worker; the function runs as its NOLOGIN owner
-- fn_notifications_retention, whose policies (previous file) see and delete
-- only keys older than 30 days. In its own file because it sets a
-- search_path (migration-safety rule on files that change one).
--
-- migration-safety: allow GRANT, SECURITY_DEFINER, OWNER_TO -- reason: the delivery-key purge owned by the NOLOGIN fn_notifications_retention and executable only by app_worker (D3)

-- Deletes at most p_limit keys older than 30 days, oldest first, and returns
-- how many. A cross-tenant system job: it takes no tenant from its caller and
-- touches only expired rows, which hold IDs and codes only, so it writes no
-- audit event (like the idempotency purge, decision log 2026-12-19).
CREATE FUNCTION notifications.purge_expired_delivery_keys(p_limit integer) RETURNS integer
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  purged integer;
BEGIN
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 10000 THEN
    RAISE EXCEPTION 'notifications.purge_limit: the batch size is 1 to 10000'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  DELETE FROM notifications.delivery_keys k
   WHERE (k.tenant_id, k.idempotency_key) IN (
           SELECT e.tenant_id, e.idempotency_key
             FROM notifications.delivery_keys e
            WHERE e.created_at < pg_catalog.now() - interval '30 days'
            ORDER BY e.created_at
            LIMIT p_limit);
  GET DIAGNOSTICS purged = ROW_COUNT;
  RETURN purged;
END
$fn$;
COMMENT ON FUNCTION notifications.purge_expired_delivery_keys(integer) IS
  'Retention purge of notifications.delivery_keys: deletes up to p_limit keys older than 30 days.';

-- Privileges first: the ACL moves with the ownership.
REVOKE ALL ON FUNCTION notifications.purge_expired_delivery_keys(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION notifications.purge_expired_delivery_keys(integer) TO app_worker;
-- ALTER ... OWNER TO needs CREATE on the schema for the new owner; granted
-- only for the hand-over and revoked right after.
GRANT CREATE ON SCHEMA notifications TO fn_notifications_retention;
ALTER FUNCTION notifications.purge_expired_delivery_keys(integer) OWNER TO fn_notifications_retention;
REVOKE CREATE ON SCHEMA notifications FROM fn_notifications_retention;
