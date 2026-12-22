-- The privacy permission check on the HQ tenant (Milestone 1 task 46; SRS
-- SEC-08, TEN-06; database design D3 "SECURITY DEFINER rules", D14;
-- decision log 2026-12-22).
--
-- The privacy guards (data-subject requests, legal holds; next migration)
-- run with the writer's rights (app_api) and must know whether the
-- signed-in caller holds a privacy permission on HQ: only a privacy officer
-- (`privacy.dsr.manage`, `privacy.legal_hold.manage`) decides requests and
-- holds, and an export is approved by a holder of
-- `core.data_export.approve` (privacy officer or security auditor, task 65).
-- core.holds_hq_permission() cannot be granted to app_api by a migration
-- (owner fn_core_identity is NOINHERIT; see 20261222141000), so, as there,
-- a NEW definer with its own name, owned by fn_core_identity, answers one
-- boolean about the caller (app.person_id(), never a person from a
-- parameter) and only for privacy codes and `core.data_export.approve`;
-- any other code is false.
--
-- migration-safety: allow GRANT, SECURITY_DEFINER, OWNER_TO -- reason: a definer owned by the NOLOGIN fn_core_identity (D3), executable only by app_api as FUNCTION_GRANTS lists; it answers one boolean about the caller's own privacy permission on HQ

CREATE FUNCTION core.caller_holds_hq_privacy_permission(p_permission_code text)
  RETURNS boolean
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  RETURN p_permission_code IS NOT NULL
    AND (pg_catalog.starts_with(p_permission_code, 'privacy.')
         OR p_permission_code = 'core.data_export.approve')
    AND core.holds_hq_permission(app.person_id(), p_permission_code);
COMMENT ON FUNCTION core.caller_holds_hq_privacy_permission(text) IS
  'The signed-in caller holds the privacy permission (or core.data_export.approve) on the HQ tenant (Milestone 1 task 46).';

-- Privileges first: the ACL moves with the ownership.
REVOKE ALL ON FUNCTION core.caller_holds_hq_privacy_permission(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION core.caller_holds_hq_privacy_permission(text) TO app_api;

-- ALTER ... OWNER TO needs CREATE on the schema for the new owner; granted
-- only for the hand-over and revoked right after.
GRANT CREATE ON SCHEMA core TO fn_core_identity;
ALTER FUNCTION core.caller_holds_hq_privacy_permission(text) OWNER TO fn_core_identity;
REVOKE CREATE ON SCHEMA core FROM fn_core_identity;
