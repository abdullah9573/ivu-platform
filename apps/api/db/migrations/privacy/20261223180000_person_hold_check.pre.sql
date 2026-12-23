-- Legal holds and duplicate-person matching (Milestone 1 task 25; SRS
-- SEC-08; task 46 legal holds; database design D3 "SECURITY DEFINER
-- rules", D14; decision log 2026-12-23).
--
-- A person under an active legal hold is frozen for duplicate matching:
-- never flagged as a duplicate, never linked to another person and never
-- unlinked, so the held record stays exactly as it was when the hold was
-- placed. A person counts as held while an active hold covers the person
-- or a tenant handling one of their submitted applications (the tenant rule
-- of privacy.lead_on_hold(); coordinator decision 2026-12-23). Core's
-- identity-index definers ask it too, so a held person's fingerprint is
-- neither set nor cleared (commit review of PR #100).
-- privacy.person_on_hold() answers that one question for one person, under the privacy holds lock (advisory key 24, as every
-- hold-sensitive step of task 46), so a hold placed meanwhile is either
-- seen or waits. A NEW definer owned by fn_privacy_requests (as
-- privacy.lead_on_hold(), 20261223130450), executable only by
-- fn_admissions_dedupe, the owner of the duplicate-person definers, and
-- fn_core_identity, the owner of the identity-index definers. It
-- answers one boolean; besides privacy.legal_holds it reads the handling
-- tenant and status of the person's applications (exact column grant; the
-- owner's existing policy on admissions.applications).
--
-- migration-safety: allow GRANT, SECURITY_DEFINER, OWNER_TO -- reason: a definer owned by the NOLOGIN fn_privacy_requests (D3), executable only by fn_admissions_dedupe and fn_core_identity as FUNCTION_GRANTS lists; it answers one boolean about one person's active legal hold (person or handling tenant), with an exact column grant on admissions.applications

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
  -- A hold of the person, or of a tenant handling one of their submitted
  -- applications, withdrawn ones included (the tenant rule of
  -- privacy.lead_on_hold(), task 24: a tenant hold keeps its applicants'
  -- records as they are).
  RETURN EXISTS (SELECT 1 FROM privacy.legal_holds h
                  WHERE h.tenant_id = app.hq_tenant_id() AND h.released_at IS NULL
                    AND ((h.scope_type = 'person' AND h.scope_id = p_person_id)
                         OR (h.scope_type = 'tenant'
                             AND h.scope_id IN (SELECT a.handling_tenant_id
                                                  FROM admissions.applications a
                                                 WHERE a.person_id = p_person_id
                                                   AND a.status <> 'draft'))));
END
$fn$;
COMMENT ON FUNCTION privacy.person_on_hold(uuid) IS
  'Whether a person is under an active legal hold (task 25: held persons never match as duplicates; SEC-08).';

-- Privileges first: the ACL moves with the ownership.
REVOKE ALL ON FUNCTION privacy.person_on_hold(uuid) FROM PUBLIC;
GRANT USAGE ON SCHEMA privacy TO fn_admissions_dedupe;
GRANT EXECUTE ON FUNCTION privacy.person_on_hold(uuid) TO fn_admissions_dedupe, fn_core_identity;
GRANT SELECT (handling_tenant_id, status) ON admissions.applications TO fn_privacy_requests;

GRANT CREATE ON SCHEMA privacy TO fn_privacy_requests;
ALTER FUNCTION privacy.person_on_hold(uuid) OWNER TO fn_privacy_requests;
REVOKE CREATE ON SCHEMA privacy FROM fn_privacy_requests;
