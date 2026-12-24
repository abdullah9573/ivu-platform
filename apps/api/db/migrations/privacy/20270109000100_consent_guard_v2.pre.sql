-- The consent guard's second version (Milestone 1 task 33; SRS OPS-02;
-- coordinator decision 2026-12-25, option A; database design D3, D8).
--
-- A public website inquiry records the lead's own web consent with no
-- signed-in person. privacy.check_consent_event_insert() refuses every
-- insert without one. privacy.check_consent_event_insert_v2() is that
-- function copied word for word with one exception: without a signed-in
-- person, only the inquiry definer's owner fn_admissions_inquiries may
-- insert, and only a lead's own `given` consent by `web`; the capturing id
-- is then the fixed public-website id 019b2a00-0000-7000-8000-000000000033,
-- never a person's. The trigger moves to the new function; the old trigger
-- goes in the post-deploy file 20270109000110 (both run during the deploy,
-- and for a signed-in person they do the same).
--
-- migration-safety: allow GRANT -- reason: the inquiry owner's exact insert column grant and policy on privacy.consent_events and its reads of the notice tables, as the RLS manifest lists

CREATE FUNCTION privacy.check_consent_event_insert_v2() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_me uuid := app.person_id();
  -- Milestone 1 task 33: the public website inquiry definer records a lead's
  -- own web consent without a signed-in person; nobody else may.
  v_inquiry boolean := CURRENT_USER = 'fn_admissions_inquiries';
BEGIN
  IF v_me IS NULL AND NOT v_inquiry THEN
    RAISE EXCEPTION 'privacy.consent_needs_person: a consent event is recorded by a signed-in person'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF v_inquiry AND (NEW.subject_type <> 'lead' OR NEW.method <> 'web' OR NEW.action <> 'given'
                    OR NEW.given_by_person_id IS NOT NULL) THEN
    RAISE EXCEPTION 'privacy.consent_needs_person: the website records only a lead''s own web consent'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  NEW.captured_by := CASE WHEN v_inquiry THEN '019b2a00-0000-7000-8000-000000000033'::uuid
                          ELSE v_me END;
  NEW.occurred_at := pg_catalog.now();
  IF NOT EXISTS (
    SELECT 1
      FROM privacy.notice_versions v
      JOIN privacy.notice_version_purposes p ON p.notice_version_id = v.id
      JOIN privacy.purposes u ON u.code = p.purpose_code
     WHERE v.id = NEW.notice_version_id
       AND p.purpose_code = NEW.purpose_code
       AND v.status = 'published'
       AND v.effective_from <= CURRENT_DATE
       AND u.requires_consent
  ) THEN
    RAISE EXCEPTION 'privacy.notice_not_valid: the notice version is not published, not in effect or does not cover the purpose'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION privacy.check_consent_event_insert_v2() IS
  'Consent insert guard (task 23) with one exception: the public inquiry definer records a lead''s own web consent without a person (task 33).';
-- A trigger function: triggers run it without an EXECUTE check.
REVOKE ALL ON FUNCTION privacy.check_consent_event_insert_v2() FROM PUBLIC;
CREATE TRIGGER check_insert_v2 BEFORE INSERT ON privacy.consent_events
  FOR EACH ROW EXECUTE FUNCTION privacy.check_consent_event_insert_v2();

-- The inquiry definer's owner records a lead's consent only, and reads the
-- notice tables the guard checks as the invoker.
GRANT USAGE ON SCHEMA privacy TO fn_admissions_inquiries;
GRANT INSERT (tenant_id, subject_type, subject_id, purpose_code, notice_version_id, action,
              method)
  ON privacy.consent_events TO fn_admissions_inquiries;
CREATE POLICY inquiries_insert ON privacy.consent_events FOR INSERT TO fn_admissions_inquiries
  WITH CHECK (subject_type = 'lead' AND tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
GRANT SELECT ON privacy.notice_versions, privacy.notice_version_purposes, privacy.purposes
  TO fn_admissions_inquiries;
