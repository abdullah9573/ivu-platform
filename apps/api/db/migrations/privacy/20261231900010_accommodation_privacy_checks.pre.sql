-- Privacy's answers to the accommodation and ticket-key steps of task 67c
-- (Milestone 1; SRS SEC-08, TEN-06; owner decision 2026-12-24; database
-- design D3, D14; decision log 2026-12-24, task 67c).
--
-- privacy.request_allows() is owned by the NOINHERIT fn_privacy_requests,
-- so no migration can grant on it (20261223130150 explains why). As there,
-- NEW definers each answer one question (the first three owned by the same
-- role):
-- - privacy.erasure_allows_sis(person, request): an approved erasure
--   without a hold allows sis to destroy the person's accommodation keys;
-- - privacy.export_allows_sis(person, request): a data-access request in
--   progress allows sis to list the person's accommodations for the export;
--   both only for a privacy officer (`privacy.dsr.manage`, checked by
--   core.caller_holds_privacy_request_permission(), 20261231900000) who is
--   not the person;
-- - privacy.retention_on_hold(person, tenants): whether an active legal
--   hold covers the person (or a tenant handling their applications) or any
--   of the tenants, under the privacy holds lock (advisory key 24), so a
--   retention destruction never runs past a hold;
-- - privacy.erasure_started(person): whether an erasure of the person is
--   approved or completed, under the same lock, so no new accommodation
--   (with a key the erasure would miss) is recorded once it runs;
-- - privacy.retention_cutoff(category): the instant before which a row of
--   the category is past its current published default retention rule
--   (NULL when none applies, the rule keeps, or a country rule exists: a
--   country is never silently given the default, as the erasure plan).
--   It is owned by fn_privacy_retention, which already reads the rules for
--   the retention purges of task 46.
-- Only fn_sis_accommodations (and, for the cutoff, fn_services_helpdesk) may
-- run them; the helpdesk asks its holds through privacy.ticket_on_hold().
--
-- migration-safety: allow GRANT, SECURITY_DEFINER, OWNER_TO -- reason: definers owned by the NOLOGIN fn_privacy_requests and fn_privacy_retention (D3), executable only by fn_sis_accommodations (and the cutoff by fn_services_helpdesk) as FUNCTION_GRANTS lists; each answers one boolean or instant

CREATE FUNCTION privacy.erasure_allows_sis(p_person_id uuid, p_request_id uuid)
  RETURNS boolean
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  -- Only a privacy officer, never about themself (as core's record export;
  -- security review of task 67c).
  IF NOT core.caller_holds_privacy_request_permission()
     OR app.person_id() IS NOT DISTINCT FROM p_person_id THEN
    RETURN false;
  END IF;
  RETURN privacy.request_allows('erase', p_person_id, p_request_id);
END
$fn$;
COMMENT ON FUNCTION privacy.erasure_allows_sis(uuid, uuid) IS
  'Whether an approved erasure without a hold allows sis to destroy the person''s accommodation keys (task 67c).';

CREATE FUNCTION privacy.export_allows_sis(p_person_id uuid, p_request_id uuid)
  RETURNS boolean
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  -- Only a privacy officer, never about themself (as core's record export;
  -- security review of task 67c).
  IF NOT core.caller_holds_privacy_request_permission()
     OR app.person_id() IS NOT DISTINCT FROM p_person_id THEN
    RETURN false;
  END IF;
  RETURN privacy.request_allows('export', p_person_id, p_request_id);
END
$fn$;
COMMENT ON FUNCTION privacy.export_allows_sis(uuid, uuid) IS
  'Whether a data-access request in progress allows sis to list the person''s accommodations (task 67c).';

CREATE FUNCTION privacy.retention_on_hold(p_person_id uuid, p_tenant_ids uuid[])
  RETURNS boolean
  LANGUAGE plpgsql
  -- VOLATILE: the statement after the lock reads a fresh snapshot.
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  PERFORM pg_catalog.pg_advisory_xact_lock(738685, 24);
  RETURN privacy.person_on_hold(p_person_id)
    OR EXISTS (SELECT 1 FROM privacy.legal_holds h
                WHERE h.tenant_id = app.hq_tenant_id() AND h.released_at IS NULL
                  AND h.scope_type = 'tenant' AND h.scope_id = ANY (p_tenant_ids));
END
$fn$;
COMMENT ON FUNCTION privacy.retention_on_hold(uuid, uuid[]) IS
  'Whether a legal hold covers a person or any of the tenants, for a retention key destruction (task 67c; SEC-08).';

CREATE FUNCTION privacy.erasure_started(p_person_id uuid) RETURNS boolean
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  PERFORM pg_catalog.pg_advisory_xact_lock(738685, 24);
  RETURN EXISTS (SELECT 1 FROM privacy.dsr_requests r
                  WHERE r.tenant_id = app.hq_tenant_id() AND r.subject_person_id = p_person_id
                    AND r.kind = 'erase' AND r.status IN ('approved', 'completed'));
END
$fn$;
COMMENT ON FUNCTION privacy.erasure_started(uuid) IS
  'Whether an erasure of the person is approved or completed, under the holds lock (task 67c; D14).';

CREATE FUNCTION privacy.retention_cutoff(p_category text) RETURNS timestamptz
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  RETURN (SELECT CASE WHEN r.action = 'keep' OR r.keep_for_months IS NULL THEN NULL
                      ELSE pg_catalog.now() - pg_catalog.make_interval(months => r.keep_for_months)
                 END
            FROM privacy.retention_rules r
           WHERE r.data_category = p_category AND r.country_code IS NULL
             AND r.status = 'published' AND r.valid_from <= current_date
             AND NOT EXISTS (SELECT 1 FROM privacy.retention_rules c
                              WHERE c.data_category = p_category AND c.country_code IS NOT NULL
                                AND c.status = 'published')
           ORDER BY r.version_no DESC LIMIT 1);
COMMENT ON FUNCTION privacy.retention_cutoff(text) IS
  'The instant before which a row of a category is past its current default retention rule, or NULL (task 67c).';

-- Privileges first: the ACL moves with the ownership.
REVOKE ALL ON FUNCTION privacy.erasure_allows_sis(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION privacy.export_allows_sis(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION privacy.retention_on_hold(uuid, uuid[]) FROM PUBLIC;
REVOKE ALL ON FUNCTION privacy.erasure_started(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION privacy.retention_cutoff(text) FROM PUBLIC;
GRANT USAGE ON SCHEMA privacy TO fn_sis_accommodations, fn_services_helpdesk;
GRANT EXECUTE ON FUNCTION privacy.erasure_allows_sis(uuid, uuid),
  privacy.export_allows_sis(uuid, uuid), privacy.retention_on_hold(uuid, uuid[]),
  privacy.erasure_started(uuid) TO fn_sis_accommodations;
GRANT EXECUTE ON FUNCTION privacy.retention_cutoff(text)
  TO fn_sis_accommodations, fn_services_helpdesk;

-- ALTER ... OWNER TO needs CREATE on the schema for the new owner; granted
-- only for the hand-over and revoked right after.
GRANT CREATE ON SCHEMA privacy TO fn_privacy_requests;
ALTER FUNCTION privacy.erasure_allows_sis(uuid, uuid) OWNER TO fn_privacy_requests;
ALTER FUNCTION privacy.export_allows_sis(uuid, uuid) OWNER TO fn_privacy_requests;
ALTER FUNCTION privacy.retention_on_hold(uuid, uuid[]) OWNER TO fn_privacy_requests;
ALTER FUNCTION privacy.erasure_started(uuid) OWNER TO fn_privacy_requests;
REVOKE CREATE ON SCHEMA privacy FROM fn_privacy_requests;
GRANT CREATE ON SCHEMA privacy TO fn_privacy_retention;
ALTER FUNCTION privacy.retention_cutoff(text) OWNER TO fn_privacy_retention;
REVOKE CREATE ON SCHEMA privacy FROM fn_privacy_retention;
