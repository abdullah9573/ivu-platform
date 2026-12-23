-- Privacy's answer to admissions' erasure step (Milestone 1 task 24; SRS
-- SEC-08; database design D3 "SECURITY DEFINER rules", D14 "Erasure
-- clears every keyed hash too ... the email_hmac / phone_hmac of any lead
-- converted from the person"; decision log 2026-12-23).
--
-- admissions.shred_converted_leads() (previous migration) may act only for
-- an approved erasure without a legal hold, the same answer core's erasure
-- gets from privacy.request_allows(). That function's owner is NOINHERIT and
-- app_migrator holds it with SET but not INHERIT, so no migration can add a
-- grant on it (as 20261222141000 explains for core). So, as there, a NEW
-- definer with its own name, owned by the same fn_privacy_requests, answers
-- the one question for erasure only, and only fn_admissions_submit may run
-- it.
--
-- migration-safety: allow GRANT, SECURITY_DEFINER, OWNER_TO -- reason: a definer owned by the NOLOGIN fn_privacy_requests (D3), executable only by fn_admissions_submit as FUNCTION_GRANTS lists; it answers whether an approved erasure without a hold exists for the person

CREATE FUNCTION privacy.erasure_allows_admissions(p_person_id uuid, p_request_id uuid)
  RETURNS boolean
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  RETURN privacy.request_allows('erase', p_person_id, p_request_id);
END
$fn$;
COMMENT ON FUNCTION privacy.erasure_allows_admissions(uuid, uuid) IS
  'Whether an approved erasure without a hold allows admissions to shred the person''s converted leads (task 24).';

-- Privileges first: the ACL moves with the ownership.
REVOKE ALL ON FUNCTION privacy.erasure_allows_admissions(uuid, uuid) FROM PUBLIC;
GRANT USAGE ON SCHEMA privacy TO fn_admissions_submit;
GRANT EXECUTE ON FUNCTION privacy.erasure_allows_admissions(uuid, uuid) TO fn_admissions_submit;

-- ALTER ... OWNER TO needs CREATE on the schema for the new owner; granted
-- only for the hand-over and revoked right after.
GRANT CREATE ON SCHEMA privacy TO fn_privacy_requests;
ALTER FUNCTION privacy.erasure_allows_admissions(uuid, uuid) OWNER TO fn_privacy_requests;
REVOKE CREATE ON SCHEMA privacy FROM fn_privacy_requests;
