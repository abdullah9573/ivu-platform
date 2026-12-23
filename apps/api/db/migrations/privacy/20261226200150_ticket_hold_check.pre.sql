-- The legal-hold check of the helpdesk's deletion guard (Milestone 1 task
-- 55; SEC-08; database design D3 "SECURITY DEFINER rules"). The same rule
-- as privacy.case_on_hold() of task 45 (a hold on the ticket's tenant or on
-- its requester, under the holds lock, advisory key 24), as a function of
-- its own: case_on_hold() stays executable by the safeguarding owner only.
--
-- migration-safety: allow GRANT, SECURITY_DEFINER, OWNER_TO -- reason: a definer owned by the NOLOGIN fn_privacy_requests, executable only by fn_services_helpdesk, as FUNCTION_GRANTS lists

CREATE FUNCTION privacy.ticket_on_hold(p_tenant_id uuid, p_person_id uuid)
  RETURNS boolean
  LANGUAGE plpgsql
  -- VOLATILE, not STABLE: the statement after the lock reads a fresh
  -- snapshot, so a hold committed while this call waited is seen.
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  PERFORM pg_catalog.pg_advisory_xact_lock(738685, 24);
  RETURN EXISTS (SELECT 1 FROM privacy.legal_holds h
                  WHERE h.tenant_id = app.hq_tenant_id() AND h.released_at IS NULL
                    AND h.scope_type = 'tenant' AND h.scope_id = p_tenant_id)
         OR privacy.person_on_hold(p_person_id);
END
$fn$;
COMMENT ON FUNCTION privacy.ticket_on_hold(uuid, uuid) IS
  'Whether an active legal hold covers a helpdesk ticket (its tenant or its requester; Milestone 1 task 55, SEC-08).';

REVOKE ALL ON FUNCTION privacy.ticket_on_hold(uuid, uuid) FROM PUBLIC;
GRANT USAGE ON SCHEMA privacy TO fn_services_helpdesk;
GRANT EXECUTE ON FUNCTION privacy.ticket_on_hold(uuid, uuid) TO fn_services_helpdesk;

GRANT CREATE ON SCHEMA privacy TO fn_privacy_requests;
ALTER FUNCTION privacy.ticket_on_hold(uuid, uuid) OWNER TO fn_privacy_requests;
REVOKE CREATE ON SCHEMA privacy FROM fn_privacy_requests;
