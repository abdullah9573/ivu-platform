-- The caller's royalty-rule permissions on HQ, for the finance royalty rule
-- guard (Milestone 2 task 20; SRS FINF-01, FINF-02; database design D3
-- "SECURITY DEFINER rules", D16).
--
-- The royalty rule routes check their code through OpenFGA; the guard on
-- finance.royalty_rules checks the same code again in the database, so a
-- route bug cannot let a person without the role propose or approve a
-- royalty rule. The rules are part of a franchise's fee schedule (FINF-01
-- lists the recurring royalty there), so they use the two fee codes of
-- Milestone 1 task 18 on the HQ tenant (decision log 2026-12-25, task 20):
--   finance.fee.manage   the HQ finance officer proposes a rule
--   finance.fee.approve  the HQ finance approver approves or rejects it
-- A franchise's own finance staff hold these codes on their franchise, never
-- on HQ, so they never pass. This NEW definer, owned by fn_core_identity
-- like the other caller checks, answers one boolean about the signed-in
-- caller (app.person_id(), never a person from a parameter) on the HQ
-- tenant, for exactly these two codes; any other code is false. Only
-- standard grants count, never break-glass: emergency access is for the
-- incident, not for setting what money is owed (TEN-05, as task 54).
-- Only app_api, whose finance guards run as the caller, may execute it.
--
-- migration-safety: allow GRANT, SECURITY_DEFINER, OWNER_TO -- reason: a definer owned by the NOLOGIN fn_core_identity (D3), executable only by app_api as FUNCTION_GRANTS lists; it answers one boolean about the caller's own permission on HQ for two fixed codes

CREATE FUNCTION core.caller_holds_royalty_rule_permission(p_permission_code text)
  RETURNS boolean
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  RETURN p_permission_code IN ('finance.fee.manage', 'finance.fee.approve')
    AND app.person_id() IS NOT NULL
    AND core.has_permission(app.person_id(), app.hq_tenant_id(), p_permission_code)
    AND core.holds_standard_permission(app.person_id(), app.hq_tenant_id(), p_permission_code);
COMMENT ON FUNCTION core.caller_holds_royalty_rule_permission(text) IS
  'The signed-in caller holds one of the two royalty-rule codes on the HQ tenant by a standard grant (Milestone 2 task 20).';

-- Privileges first: the ACL moves with the ownership.
REVOKE ALL ON FUNCTION core.caller_holds_royalty_rule_permission(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION core.caller_holds_royalty_rule_permission(text) TO app_api;

-- ALTER ... OWNER TO needs CREATE on the schema for the new owner; granted
-- only for the hand-over and revoked right after.
GRANT CREATE ON SCHEMA core TO fn_core_identity;
ALTER FUNCTION core.caller_holds_royalty_rule_permission(text) OWNER TO fn_core_identity;
REVOKE CREATE ON SCHEMA core FROM fn_core_identity;
