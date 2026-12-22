-- Legal holds and the shredding of converted leads (Milestone 1 task 24,
-- commit security review; SRS SEC-08; task 46 legal holds; database design
-- D3 "SECURITY DEFINER rules", D14).
--
-- A converted lead's blind indexes and key are destroyed when the person
-- withdraws their consent to be contacted. Nothing may be destroyed while
-- that person, or the lead's tenant, is under a legal hold. privacy.lead_on_hold() answers
-- that one question for one lead: it resolves the lead's converted
-- application to the person and checks for an active hold of the person or of the lead's tenant, under
-- the privacy holds lock (advisory key 24, as every hold-sensitive step of
-- task 46), so a hold placed meanwhile is either seen or waits. A NEW
-- definer owned by fn_privacy_requests (20261223130150 explains why); its
-- source reads of admissions are exact column grants with owner policies.
-- A signed-in caller asks only about a lead of a tenant in their own scope;
-- the deferred shred of the worker (owner fn_admissions_submit, no person)
-- asks about any converted lead. Unknown or unconverted leads answer false.
--
-- migration-safety: allow GRANT, SECURITY_DEFINER, OWNER_TO -- reason: a definer owned by the NOLOGIN fn_privacy_requests (D3), executable only by app_api (the lead guard's staff branch and the consent withdrawal) and fn_admissions_submit (the deferred shred), with exact source-read grants on admissions.leads and admissions.applications

CREATE FUNCTION privacy.lead_on_hold(p_tenant_id uuid, p_lead_id uuid) RETURNS boolean
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_person uuid;
BEGIN
  IF app.person_id() IS NOT NULL AND NOT (p_tenant_id = ANY (app.tenant_ids())) THEN
    RETURN false;
  END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(738685, 24);
  SELECT a.person_id INTO v_person
    FROM admissions.leads l
    JOIN admissions.applications a ON a.id = l.converted_application_id
   WHERE l.tenant_id = p_tenant_id AND l.id = p_lead_id AND l.status = 'converted';
  IF NOT FOUND THEN
    RETURN false;
  END IF;
  -- A hold of the person, or of the lead's tenant (the predicate of the
  -- export purge, task 46; commit security review of task 24).
  RETURN EXISTS (SELECT 1 FROM privacy.legal_holds h
                  WHERE h.tenant_id = app.hq_tenant_id() AND h.released_at IS NULL
                    AND ((h.scope_type = 'person' AND h.scope_id = v_person)
                         OR (h.scope_type = 'tenant' AND h.scope_id = p_tenant_id)));
END
$fn$;
COMMENT ON FUNCTION privacy.lead_on_hold(uuid, uuid) IS
  'Whether a converted lead is under an active legal hold of its person or its tenant (task 24, SEC-08).';

-- The source reads (02 D3): the lead's conversion and the application's person.
GRANT USAGE ON SCHEMA admissions TO fn_privacy_requests;
GRANT EXECUTE ON FUNCTION app.tenant_ids() TO fn_privacy_requests;
GRANT SELECT (tenant_id, id, status, converted_application_id) ON admissions.leads
  TO fn_privacy_requests;
GRANT SELECT (id, person_id) ON admissions.applications TO fn_privacy_requests;
CREATE POLICY privacy_hold_select ON admissions.leads FOR SELECT TO fn_privacy_requests
  USING (status = 'converted');
CREATE POLICY privacy_hold_select ON admissions.applications FOR SELECT TO fn_privacy_requests
  USING (true);

-- Privileges first: the ACL moves with the ownership.
REVOKE ALL ON FUNCTION privacy.lead_on_hold(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION privacy.lead_on_hold(uuid, uuid) TO app_api, fn_admissions_submit;

GRANT CREATE ON SCHEMA privacy TO fn_privacy_requests;
ALTER FUNCTION privacy.lead_on_hold(uuid, uuid) OWNER TO fn_privacy_requests;
REVOKE CREATE ON SCHEMA privacy FROM fn_privacy_requests;
