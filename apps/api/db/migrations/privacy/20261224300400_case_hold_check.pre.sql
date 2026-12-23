-- Legal holds and safeguarding cases (Milestone 1 task 45; SRS SEC-08,
-- OPS-09; task 46 legal holds; database design D3 "SECURITY DEFINER rules";
-- decision log 2026-12-24).
--
-- A safeguarding case is never deleted while it is open or while a legal
-- hold covers it. A hold is placed on a person or a tenant (task 46), so a
-- case counts as held while an active hold covers the case's tenant, or its
-- subject person (privacy.person_on_hold(): the person, or a tenant handling
-- one of their applications). privacy.case_on_hold() answers that one
-- question under the privacy holds lock (advisory key 24, as every
-- hold-sensitive step of task 46), so a hold placed meanwhile is either seen
-- or waits. A NEW definer owned by fn_privacy_requests (as
-- privacy.person_on_hold(), 20261223180000), executable only by
-- fn_services_safeguarding, the owner of the case deletion guard. It answers
-- one boolean and names no hold.
--
-- migration-safety: allow GRANT, SECURITY_DEFINER, OWNER_TO -- reason: a definer owned by the NOLOGIN fn_privacy_requests (D3), executable only by fn_services_safeguarding as FUNCTION_GRANTS lists; it answers one boolean about an active legal hold on a case's tenant or subject

CREATE FUNCTION privacy.case_on_hold(p_tenant_id uuid, p_subject_person_id uuid)
  RETURNS boolean
  LANGUAGE plpgsql
  -- VOLATILE, not STABLE: the statement after the lock reads a fresh
  -- snapshot, so a hold committed while this call waited is seen.
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  PERFORM pg_catalog.pg_advisory_xact_lock(738685, 24);
  RETURN EXISTS (SELECT 1 FROM privacy.legal_holds h
                  WHERE h.tenant_id = app.hq_tenant_id() AND h.released_at IS NULL
                    AND h.scope_type = 'tenant' AND h.scope_id = p_tenant_id)
         OR privacy.person_on_hold(p_subject_person_id);
END
$fn$;
COMMENT ON FUNCTION privacy.case_on_hold(uuid, uuid) IS
  'Whether an active legal hold covers a safeguarding case (its tenant or its subject; Milestone 1 task 45, SEC-08).';

-- Privileges first: the ACL moves with the ownership.
REVOKE ALL ON FUNCTION privacy.case_on_hold(uuid, uuid) FROM PUBLIC;
GRANT USAGE ON SCHEMA privacy TO fn_services_safeguarding;
GRANT EXECUTE ON FUNCTION privacy.case_on_hold(uuid, uuid) TO fn_services_safeguarding;

GRANT CREATE ON SCHEMA privacy TO fn_privacy_requests;
ALTER FUNCTION privacy.case_on_hold(uuid, uuid) OWNER TO fn_privacy_requests;
REVOKE CREATE ON SCHEMA privacy FROM fn_privacy_requests;
