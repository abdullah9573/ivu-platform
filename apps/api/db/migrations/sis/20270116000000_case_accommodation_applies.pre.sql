-- Whether an accommodation from an accessibility case still applies
-- (Milestone 1 task 67c follow-up; SRS SEC-08, NFR-06; owner decision
-- 2026-12-25 on task 67c's open items; database design D3, D14, D15).
--
-- The retention rule `helpdesk_ticket` destroys the key of a closed ticket
-- after its period. An accessibility case is the evidence behind the
-- accommodations recorded from it (task 67), so its key is kept while one
-- of them still applies: not ended (sensitive.accommodation_endings, which
-- also ends a replaced row), not past valid_to and with its own key not
-- destroyed. The helpdesk owner asks through this definer of the NOLOGIN
-- fn_sis_accommodations (services never reads sensitive.accommodations).
--
-- migration-safety: allow GRANT, SECURITY_DEFINER, OWNER_TO -- reason: one boolean definer owned by the NOLOGIN fn_sis_accommodations (D3), executable only by fn_services_helpdesk as FUNCTION_GRANTS lists

CREATE FUNCTION sis.case_accommodation_applies(p_ticket_tenant_id uuid, p_ticket_id uuid)
  RETURNS boolean
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  RETURN EXISTS (
    SELECT 1 FROM sensitive.accommodations a
     WHERE a.source_ticket_tenant_id = p_ticket_tenant_id AND a.source_ticket_id = p_ticket_id
       AND (a.valid_to IS NULL OR a.valid_to > pg_catalog.now())
       AND NOT EXISTS (SELECT 1 FROM sensitive.accommodation_endings e
                        WHERE e.accommodation_id = a.id)
       AND NOT EXISTS (SELECT 1 FROM sensitive.accommodation_key_destructions d
                        WHERE d.accommodation_id = a.id));
COMMENT ON FUNCTION sis.case_accommodation_applies(uuid, uuid) IS
  'Whether an accommodation recorded from the accessibility case still applies, so the case key stays (task 67c follow-up).';

-- Privileges first: the ACL moves with the ownership.
REVOKE ALL ON FUNCTION sis.case_accommodation_applies(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION sis.case_accommodation_applies(uuid, uuid) TO fn_services_helpdesk;

-- ALTER ... OWNER TO needs CREATE on the schema for the new owner; granted
-- only for the hand-over and revoked right after.
GRANT CREATE ON SCHEMA sis TO fn_sis_accommodations;
ALTER FUNCTION sis.case_accommodation_applies(uuid, uuid) OWNER TO fn_sis_accommodations;
REVOKE CREATE ON SCHEMA sis FROM fn_sis_accommodations;
