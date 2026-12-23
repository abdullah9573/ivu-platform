-- The caller's refund permissions on one tenant, for the finance refund
-- guards (Milestone 1 task 54; SRS CMS-FIN-03, REG-06; milestone Decisions
-- 43, 45; database design D3 "SECURITY DEFINER rules").
--
-- The refund routes check their permission through OpenFGA; the guards on
-- finance.refunds and finance.refund_rule_versions check the same code again
-- in the database, so a route bug cannot let a person without the approver
-- role approve a refund or a rule change. No existing caller_holds_*()
-- definer answers finance codes and none of them is replaced (their owner
-- fn_core_identity is NOINHERIT; see 20261223200000). This NEW definer,
-- owned by fn_core_identity like them, answers one boolean about the
-- signed-in caller (app.person_id(), never a person from a parameter) and
-- one tenant, for exactly three codes; any other code is false:
--   finance.refund.request       finance officers of the book
--   finance.refund.approve       finance approvers of the book
--   finance.refund_rules.manage  the HQ finance approver (on HQ)
-- Only standard grants count, never break-glass: emergency access is for the
-- incident, not for moving money (TEN-05, core.holds_standard_permission()).
-- Only app_api, whose finance guards run as the caller, may execute it.
--
-- migration-safety: allow GRANT, SECURITY_DEFINER, OWNER_TO -- reason: a definer owned by the NOLOGIN fn_core_identity (D3), executable only by app_api as FUNCTION_GRANTS lists; it answers one boolean about the caller's own refund permission on one tenant

CREATE FUNCTION core.caller_holds_refund_permission(p_tenant_id uuid, p_permission_code text)
  RETURNS boolean
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  RETURN p_tenant_id IS NOT NULL
    AND p_permission_code IN ('finance.refund.request', 'finance.refund.approve',
                              'finance.refund_rules.manage')
    AND app.person_id() IS NOT NULL
    AND core.has_permission(app.person_id(), p_tenant_id, p_permission_code)
    -- Requesters, approvers and rule changers count only standard grants,
    -- never break-glass (TEN-05; task 54 security review).
    AND core.holds_standard_permission(app.person_id(), p_tenant_id, p_permission_code);
COMMENT ON FUNCTION core.caller_holds_refund_permission(uuid, text) IS
  'The signed-in caller holds one of the three refund permissions on the tenant (Milestone 1 task 54).';

-- Privileges first: the ACL moves with the ownership.
REVOKE ALL ON FUNCTION core.caller_holds_refund_permission(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION core.caller_holds_refund_permission(uuid, text) TO app_api;

-- ALTER ... OWNER TO needs CREATE on the schema for the new owner; granted
-- only for the hand-over and revoked right after.
GRANT CREATE ON SCHEMA core TO fn_core_identity;
ALTER FUNCTION core.caller_holds_refund_permission(uuid, text) OWNER TO fn_core_identity;
REVOKE CREATE ON SCHEMA core FROM fn_core_identity;
