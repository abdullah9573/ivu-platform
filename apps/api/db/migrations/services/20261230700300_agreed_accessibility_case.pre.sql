-- The agreed accessibility case behind an accommodation (Milestone 1 task
-- 67; SRS CMS-SIS-01, CMS-SVC-02, NFR-06; database design D3, D9, D15;
-- decision log 2026-12-24, task 67).
--
-- An accessibility request of task 55 that its HQ support specialist closed
-- with the outcome `accommodation_agreed` becomes an accommodation on the
-- student record (sis, fn_sis_accommodations). The case and its reason stay
-- in services, under the case's own key; the record only learns who asked.
--
-- services.agreed_accessibility_case(p_ticket_id) (owner
-- fn_services_helpdesk, executable only by fn_sis_accommodations) answers the
-- requester and the ticket's tenant only when the signed-in caller is the
-- specialist who holds the case now (task 55's services.helpdesk_staff_ticket():
-- a current grant of theirs, never their own ticket) and the case is an
-- accessibility request closed as agreed. Anything else raises the helpdesk's
-- fixed codes, so the record never learns about a case its caller may not
-- work.
--
-- migration-safety: allow GRANT, SECURITY_DEFINER, OWNER_TO -- reason: a definer owned by the NOLOGIN fn_services_helpdesk (D3), executable only by fn_sis_accommodations as FUNCTION_GRANTS lists; it answers the requester and tenant of a case the caller holds

CREATE FUNCTION services.agreed_accessibility_case(p_ticket_id uuid)
  RETURNS TABLE (requester_person_id uuid, ticket_tenant_id uuid)
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_ticket services.tickets;
BEGIN
  -- The specialist's own case only (permission, current grant, not their
  -- own ticket); task 55's checks, unchanged.
  v_ticket := services.helpdesk_staff_ticket(NULL, p_ticket_id, false);
  IF v_ticket.kind IS DISTINCT FROM 'accessibility' OR v_ticket.status IS DISTINCT FROM 'closed'
     OR v_ticket.outcome IS DISTINCT FROM 'accommodation_agreed' OR v_ticket.person_id IS NULL THEN
    RAISE EXCEPTION 'services.accommodation_not_agreed: the case is not an agreed accessibility request'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN QUERY SELECT v_ticket.person_id, v_ticket.tenant_id;
END
$fn$;
COMMENT ON FUNCTION services.agreed_accessibility_case(uuid) IS
  'The requester of an accessibility case closed as agreed, for the specialist who holds it (task 67); for fn_sis_accommodations only.';

-- Privileges first: the ACL moves with the ownership.
REVOKE ALL ON FUNCTION services.agreed_accessibility_case(uuid) FROM PUBLIC;
GRANT USAGE ON SCHEMA services TO fn_sis_accommodations;
GRANT EXECUTE ON FUNCTION services.agreed_accessibility_case(uuid) TO fn_sis_accommodations;

-- ALTER ... OWNER TO needs CREATE on the schema for the new owner; granted
-- only for the hand-over and revoked right after.
GRANT CREATE ON SCHEMA services TO fn_services_helpdesk;
ALTER FUNCTION services.agreed_accessibility_case(uuid) OWNER TO fn_services_helpdesk;
REVOKE CREATE ON SCHEMA services FROM fn_services_helpdesk;
