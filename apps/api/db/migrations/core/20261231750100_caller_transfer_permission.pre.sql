-- The caller's transfer permissions, for the student transfer definers
-- (Milestone 1 task 30; SRS OPS-06; owner decision 2026-12-19; database
-- design D3 "SECURITY DEFINER rules").
--
-- The transfer routes check their code through OpenFGA; the definers (owner
-- fn_sis_transfers) check the same code again in the database. This NEW
-- definer, owned by fn_core_identity like the other caller checks, answers
-- one boolean about the signed-in caller (app.person_id(), never a person
-- from a parameter), for exactly two codes; any other code is false:
--   sis.transfer.accept  the franchise admin of the receiving franchise
--                        (accept or decline) or of the sending franchise
--                        (comment), on that franchise tenant; a standard
--                        grant only, never break-glass
--   sis.record.manage    the HQ registrar (request, approve, reject), on HQ
-- Only fn_sis_transfers may execute it.
--
-- migration-safety: allow GRANT, SECURITY_DEFINER, OWNER_TO -- reason: a definer owned by the NOLOGIN fn_core_identity (D3), executable only by fn_sis_transfers as FUNCTION_GRANTS lists; it answers one boolean about the caller's own permission for two fixed codes

CREATE FUNCTION core.caller_holds_transfer_permission(p_tenant_id uuid, p_permission_code text)
  RETURNS boolean
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  RETURN p_tenant_id IS NOT NULL AND app.person_id() IS NOT NULL
    AND CASE
          WHEN p_permission_code = 'sis.transfer.accept'
            THEN core.holds_standard_permission(app.person_id(), p_tenant_id, p_permission_code)
          WHEN p_permission_code = 'sis.record.manage' AND p_tenant_id = app.hq_tenant_id()
            THEN core.has_permission(app.person_id(), p_tenant_id, p_permission_code)
          ELSE false
        END;
COMMENT ON FUNCTION core.caller_holds_transfer_permission(uuid, text) IS
  'The signed-in caller holds sis.transfer.accept on a franchise or sis.record.manage on HQ (Milestone 1 task 30).';

-- Privileges first: the ACL moves with the ownership.
REVOKE ALL ON FUNCTION core.caller_holds_transfer_permission(uuid, text) FROM PUBLIC;
GRANT USAGE ON SCHEMA core TO fn_sis_transfers;
GRANT EXECUTE ON FUNCTION core.caller_holds_transfer_permission(uuid, text) TO fn_sis_transfers;

-- ALTER ... OWNER TO needs CREATE on the schema for the new owner; granted
-- only for the hand-over and revoked right after.
GRANT CREATE ON SCHEMA core TO fn_core_identity;
ALTER FUNCTION core.caller_holds_transfer_permission(uuid, text) OWNER TO fn_core_identity;
REVOKE CREATE ON SCHEMA core FROM fn_core_identity;
