-- Legal holds and duplicate-person matching (Milestone 1 task 25; SRS
-- SEC-08; task 46 legal holds; database design D3 "SECURITY DEFINER
-- rules", D14; decision log 2026-12-23).
--
-- A person under an active legal hold is frozen for duplicate matching:
-- never flagged as a duplicate, never linked to another person and never
-- unlinked, so the held record stays exactly as it was when the hold was
-- placed. privacy.person_on_hold() answers that one question for one
-- person, under the privacy holds lock (advisory key 24, as every
-- hold-sensitive step of task 46), so a hold placed meanwhile is either
-- seen or waits. A NEW definer owned by fn_privacy_requests (as
-- privacy.lead_on_hold(), 20261223130450), executable only by
-- fn_admissions_dedupe, the owner of the duplicate-person definers. It
-- answers one boolean and reads only privacy.legal_holds, which its owner
-- already reads.
--
-- migration-safety: allow GRANT, SECURITY_DEFINER, OWNER_TO -- reason: a definer owned by the NOLOGIN fn_privacy_requests (D3), executable only by fn_admissions_dedupe as FUNCTION_GRANTS lists; it answers one boolean about one person's active legal hold

CREATE FUNCTION privacy.person_on_hold(p_person_id uuid) RETURNS boolean
  LANGUAGE plpgsql
  -- VOLATILE, not STABLE: the statement after the lock reads a fresh
  -- snapshot, so a hold committed while this call waited is seen.
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF p_person_id IS NULL THEN
    RETURN false;
  END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(738685, 24);
  RETURN EXISTS (SELECT 1 FROM privacy.legal_holds h
                  WHERE h.tenant_id = app.hq_tenant_id() AND h.released_at IS NULL
                    AND h.scope_type = 'person' AND h.scope_id = p_person_id);
END
$fn$;
COMMENT ON FUNCTION privacy.person_on_hold(uuid) IS
  'Whether a person is under an active legal hold (task 25: held persons never match as duplicates; SEC-08).';

-- Privileges first: the ACL moves with the ownership.
REVOKE ALL ON FUNCTION privacy.person_on_hold(uuid) FROM PUBLIC;
GRANT USAGE ON SCHEMA privacy TO fn_admissions_dedupe;
GRANT EXECUTE ON FUNCTION privacy.person_on_hold(uuid) TO fn_admissions_dedupe;

GRANT CREATE ON SCHEMA privacy TO fn_privacy_requests;
ALTER FUNCTION privacy.person_on_hold(uuid) OWNER TO fn_privacy_requests;
REVOKE CREATE ON SCHEMA privacy FROM fn_privacy_requests;
