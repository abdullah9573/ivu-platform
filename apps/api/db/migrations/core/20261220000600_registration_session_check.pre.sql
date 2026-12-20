-- The session denylist check for an identity that has no account yet
-- (Milestone 1 task 2: POST /v1/registrations; threat model IDN-3, IDN-4).
--
-- The account-based session check (core.is_session_revoked_at()) fails
-- closed for an unknown account (no account, no token cut-off to compare),
-- which is right for every person route but refuses every first
-- registration. The registration route needs only the part that applies
-- before an account exists: is this Keycloak session on the back-channel
-- logout denylist? A known account still goes through
-- core.is_session_revoked_at() (cut-off compared with the last sign-in).
--
-- SECURITY DEFINER, owned by the NOLOGIN fn_core_identity (D3 rules), with
-- SET search_path and schema-qualified names; executable only by app_api.
--
-- migration-safety: allow GRANT, SECURITY_DEFINER, OWNER_TO -- reason: one read-only definer function owned by the NOLOGIN fn_core_identity (D3), executable only by app_api as FUNCTION_GRANTS lists

CREATE FUNCTION core.is_session_denylisted(p_idp_issuer text, p_session_id text)
  RETURNS boolean
  LANGUAGE plpgsql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  -- Fails closed: a token without a session id counts as denylisted.
  RETURN p_session_id IS NULL
      OR EXISTS (SELECT 1 FROM core.session_revocations s
                  WHERE s.idp_issuer = p_idp_issuer AND s.session_id = p_session_id);
END
$fn$;
COMMENT ON FUNCTION core.is_session_denylisted(text, text) IS
  'Session denylist only, for an identity without an account yet (registration, IDN-3, IDN-4).';

-- Privileges first: the ACL moves with the ownership.
REVOKE ALL ON FUNCTION core.is_session_denylisted(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION core.is_session_denylisted(text, text) TO app_api;

-- ALTER ... OWNER TO needs CREATE on the schema for the new owner; granted
-- only for the hand-over and revoked right after.
GRANT CREATE ON SCHEMA core TO fn_core_identity;
ALTER FUNCTION core.is_session_denylisted(text, text) OWNER TO fn_core_identity;
REVOKE CREATE ON SCHEMA core FROM fn_core_identity;
