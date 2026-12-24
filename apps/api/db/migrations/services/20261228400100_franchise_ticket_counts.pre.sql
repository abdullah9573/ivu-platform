-- The franchise dashboard's ticket counts (Milestone 1 task 34; SRS OPS-01
-- "support tickets and service metrics scoped to authorized entities",
-- OPS-09 service-level timers, CMS-SVC-02; database design D3, D15;
-- decision log 2026-12-24).
--
-- No login role reads services.tickets (task 55): every read is a definer of
-- fn_services_helpdesk, whose policies never see a safeguarding case. This
-- NEW definer answers two numbers for one franchise and nothing else: its
-- open support tickets and how many of them are past a time limit (the
-- first response or the resolution, OPS-09). It counts only what the
-- franchise's own support agents already see in their queue
-- (services.staff_tickets()): non-sensitive tickets the franchise handles,
-- raised on the franchise or a centre below it. It never counts a
-- sensitive case (accessibility, counselling, or a ticket marked
-- sensitive), a complaint or appeal (a complaint about the franchise sits
-- on the HQ tenant, REG-06), or a safeguarding case, so no count can point
-- at a person in a small group. The caller must hold the tenant in their
-- server-side scope and `franchise.dashboard.read` on it
-- (core.caller_holds_dashboard_permission(), previous migration); HQ's own
-- queue is never counted here.
--
-- Counts only, no ids and no personal data, so no audit event (D12: data
-- access events are for records that name a person). "Past a time limit"
-- uses the database clock, as the helpdesk's own timers do (task 55); the
-- caller cannot pass a time.
--
-- migration-safety: allow GRANT, SECURITY_DEFINER, OWNER_TO -- reason: one read-only definer owned by the NOLOGIN fn_services_helpdesk (D3, D15), executable only by app_api as FUNCTION_GRANTS lists

CREATE FUNCTION services.franchise_ticket_counts(p_tenant_id uuid)
  RETURNS TABLE (open_count bigint, past_limit_count bigint)
  LANGUAGE plpgsql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF p_tenant_id IS NULL
     OR app.person_id() IS NULL
     OR p_tenant_id = app.hq_tenant_id()
     OR NOT (p_tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]))
     OR NOT core.caller_holds_dashboard_permission(p_tenant_id) THEN
    RAISE EXCEPTION 'services.permission_denied: the caller may not do this'
      USING ERRCODE = '42501';
  END IF;
  -- tickets_handling_idx: the franchise's tenants, then its handling tenant.
  RETURN QUERY
    SELECT pg_catalog.count(*),
           pg_catalog.count(*) FILTER (
             WHERE t.resolution_due_at < pg_catalog.now()
                OR (t.first_responded_at IS NULL
                    AND t.first_response_due_at < pg_catalog.now()))
      FROM services.tickets t
     WHERE t.tenant_id = ANY (core.tenant_subtree(p_tenant_id))
       AND t.handling_tenant_id = p_tenant_id
       AND t.kind = 'support'
       AND t.sensitive IS FALSE
       AND t.status IN ('open', 'in_progress');
END
$fn$;
COMMENT ON FUNCTION services.franchise_ticket_counts(uuid) IS
  'A franchise''s open non-sensitive support tickets and those past a time limit, counts only (franchise dashboard, task 34).';

-- Privileges first: the ACL moves with the ownership.
REVOKE ALL ON FUNCTION services.franchise_ticket_counts(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION services.franchise_ticket_counts(uuid) TO app_api;

-- ALTER ... OWNER TO needs CREATE on the schema for the new owner; granted
-- only for the hand-over and revoked right after.
GRANT CREATE ON SCHEMA services TO fn_services_helpdesk;
ALTER FUNCTION services.franchise_ticket_counts(uuid) OWNER TO fn_services_helpdesk;
REVOKE CREATE ON SCHEMA services FROM fn_services_helpdesk;
