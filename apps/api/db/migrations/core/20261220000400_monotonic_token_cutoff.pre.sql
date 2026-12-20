-- An account's token cut-off never moves backwards (Milestone 1 task 3,
-- PR #29 review R2-N1; threat model IDN-4). The sign-out job ends every
-- Keycloak session that started at or before the account's CURRENT cut-off,
-- and the API refuses every token whose sign-in was before it, so a later
-- write must never make the cut-off earlier: core.revoke_account_tokens()
-- and core.revoke_grantee_tokens() set it to now(), which an earlier
-- core.record_idp_logout() (issue time plus one second) can exceed. Those
-- definer functions cannot be replaced by a migration (their owner
-- fn_core_identity is NOINHERIT and role switching is forbidden here), so a
-- BEFORE UPDATE trigger keeps the later of the old and the new cut-off for
-- every writer. A cut-off is never cleared either.
--
-- The trigger function runs with the writer's rights and changes only the
-- row being written; it reads no table.
-- migration-safety: allow AUDIT_SCHEMA -- reason: the text gate reads the trigger's `UPDATE ON` as unqualified DML in a file whose function sets search_path (as in 20261219002200); the only table here is the schema-qualified core.accounts and no statement touches the audit schema

CREATE FUNCTION core.keep_token_cutoff() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF OLD.tokens_revoked_before IS NOT NULL
     AND (NEW.tokens_revoked_before IS NULL
          OR NEW.tokens_revoked_before < OLD.tokens_revoked_before) THEN
    NEW.tokens_revoked_before := OLD.tokens_revoked_before;
  END IF;
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION core.keep_token_cutoff() IS
  'Keeps an account''s token cut-off from moving backwards or being cleared (task 3 review R2-N1, IDN-4).';
-- A trigger function: triggers run it without an EXECUTE check.
REVOKE ALL ON FUNCTION core.keep_token_cutoff() FROM PUBLIC;

CREATE TRIGGER accounts_keep_token_cutoff BEFORE UPDATE ON core.accounts
  FOR EACH ROW EXECUTE FUNCTION core.keep_token_cutoff();
