-- What the student record needs from admissions (Milestone 1 task 28; SRS
-- CMS-ADM-05 "create unique student record only after accepted offer and
-- required checks", OPS-02; database design D3 "Source reads across
-- schemas inside definer functions", D9; decision log 2026-12-25).
--
-- Two new definers owned by fn_admissions_offers (the owner of the offer
-- definers, which already reads applications, offers, conditions and the
-- offer blockers), executable only by fn_sis_enrollment, so only the sis
-- definers of 20261225000300 can ask:
--
-- - admissions.enrollment_facts(p_application_id): under the offers lock of
--   the application (advisory key 33, taken directly rather than through
--   admissions.offers_application(), which raises for a withdrawn
--   application where this answers "not ready"), whether
--   the application is ready to become a student: accepted, its accepted
--   offer's conditions all met, the eligibility and identity blockers empty
--   (task 26), and no unresolved duplicate-person flag of the person (task
--   25: an open or proposed flag waits for an HQ officer; a linked one names
--   the persons HQ found to be the same human, whose existing student
--   record the enrollment then joins, owner decision 2026-12-24; the
--   flags of the person are read under their duplicate-person lock, key 29,
--   so a flag raised meanwhile waits for the enrollment or is seen by it).
--   Codes and ids only; sis.enroll_accepted_application() shows the
--   duplicate code only to the worker or an all-tenant HQ caller.
-- - admissions.enrollment_candidates(p_after, p_limit, p_accepted_since):
--   one page of applications accepted since a time, in id order, with their
--   gate facts, for the worker's repair sweep.
--
-- No existing fn_* function is replaced (they cannot be, 20261222110300).
--
-- migration-safety: allow GRANT, SECURITY_DEFINER, OWNER_TO -- reason: two read definers owned by the NOLOGIN fn_admissions_offers (D3), executable only by fn_sis_enrollment as FUNCTION_GRANTS lists; an exact column read grant and owner policy on the duplicate-person flags (ids and status only)

-- The persons HQ linked to a person, sorted (owner-only helper).
CREATE FUNCTION admissions.linked_persons(p_person_id uuid) RETURNS uuid[]
  LANGUAGE sql
  STABLE
  SET search_path = pg_catalog, pg_temp
AS $fn$
  SELECT COALESCE(pg_catalog.array_agg(DISTINCT CASE WHEN f.person_id = p_person_id
                                                     THEN f.other_person_id
                                                     ELSE f.person_id END
                                       ORDER BY CASE WHEN f.person_id = p_person_id
                                                     THEN f.other_person_id
                                                     ELSE f.person_id END),
                  '{}'::uuid[])
    FROM admissions.duplicate_person_flags f
   WHERE f.tenant_id = app.hq_tenant_id()
     AND p_person_id IN (f.person_id, f.other_person_id)
     AND f.status = 'linked'
$fn$;
COMMENT ON FUNCTION admissions.linked_persons(uuid) IS
  'The persons HQ linked to a person as the same human, sorted (task 28); owner only.';
REVOKE ALL ON FUNCTION admissions.linked_persons(uuid) FROM PUBLIC;

CREATE FUNCTION admissions.enrollment_facts(p_application_id uuid)
  RETURNS TABLE (person_id uuid, handling_tenant_id uuid, program_version_id uuid,
                 intake_id uuid, country_code text, delivery_mode text, offer_id uuid,
                 waiting_code text, linked_person_ids uuid[], application_number text)
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_app record;
  v_offer uuid;
  v_waiting text;
  v_linked uuid[];
  v_seen uuid[];
  v_person uuid;
BEGIN
  -- The offers lock of the application (key 33): a withdrawal, a condition
  -- decision or an eligibility step of the same application waits for the
  -- enrollment that read these facts, and the other way round.
  PERFORM pg_catalog.pg_advisory_xact_lock(73868533, pg_catalog.hashtext(p_application_id::text));
  SELECT a.person_id, a.handling_tenant_id, a.program_version_id, a.intake_id, a.status,
         e.country_code, e.delivery_mode, a.application_number
    INTO v_app
    FROM admissions.applications a
    JOIN admissions.catalog_entries e ON e.id = a.catalog_entry_id
   WHERE a.id = p_application_id AND a.handling_tenant_id IS NOT NULL;
  IF NOT FOUND THEN
    RETURN;
  END IF;
  -- The duplicate-person locks (key 29, after key 33; no path takes key 33
  -- while it holds key 29) of the person and of every person HQ linked to
  -- them, in sorted order as the duplicate-person definers take them: a
  -- match, a decision or a reopening about any of them either commits
  -- before the reads below or waits for the enrollment.
  v_seen := admissions.linked_persons(v_app.person_id);
  FOREACH v_person IN ARRAY (SELECT pg_catalog.array_agg(DISTINCT p ORDER BY p)
                               FROM pg_catalog.unnest(v_app.person_id || v_seen) p) LOOP
    PERFORM pg_catalog.pg_advisory_xact_lock(73868529, pg_catalog.hashtext(v_person::text));
  END LOOP;
  SELECT o.id INTO v_offer
    FROM admissions.offers o
   WHERE o.application_id = p_application_id AND o.status = 'accepted';
  IF v_app.status <> 'accepted' OR v_offer IS NULL THEN
    v_waiting := 'not_accepted';
  ELSIF EXISTS (SELECT 1 FROM admissions.offer_conditions c
                 WHERE c.offer_id = v_offer AND c.status <> 'met') THEN
    v_waiting := 'conditions_not_met';
  ELSIF pg_catalog.cardinality(admissions.offer_blockers(p_application_id)) > 0 THEN
    v_waiting := 'checks_not_passed';
  END IF;
  -- The persons HQ linked to this one (two different officers decided they
  -- are one human, task 25): the student record is the surviving person's
  -- (owner decision 2026-12-24). Read again under the locks: a link made
  -- between the first read and the locks holds the enrollment until the
  -- next step.
  v_linked := admissions.linked_persons(v_app.person_id);
  IF v_waiting IS NULL AND (
       v_linked IS DISTINCT FROM v_seen
       -- An open or proposed flag of the person or of anyone linked to
       -- them waits for an HQ officer.
       OR EXISTS (SELECT 1 FROM admissions.duplicate_person_flags f
                   WHERE f.tenant_id = app.hq_tenant_id()
                     AND (f.person_id = ANY (v_app.person_id || v_linked)
                          OR f.other_person_id = ANY (v_app.person_id || v_linked))
                     AND f.status IN ('open', 'link_proposed'))
       -- A chain of links (a linked person linked further on) is settled
       -- by HQ first, so one human never gets two records (domain review).
       OR EXISTS (SELECT 1 FROM admissions.duplicate_person_flags f
                   WHERE f.tenant_id = app.hq_tenant_id() AND f.status = 'linked'
                     AND ((f.person_id = ANY (v_linked)
                           AND NOT f.other_person_id = ANY (v_app.person_id || v_linked))
                          OR (f.other_person_id = ANY (v_linked)
                              AND NOT f.person_id = ANY (v_app.person_id || v_linked))))) THEN
    v_waiting := 'duplicate_person_review';
  END IF;
  RETURN QUERY SELECT v_app.person_id, v_app.handling_tenant_id, v_app.program_version_id,
                      v_app.intake_id, v_app.country_code, v_app.delivery_mode, v_offer,
                      v_waiting, v_linked, v_app.application_number;
END
$fn$;
COMMENT ON FUNCTION admissions.enrollment_facts(uuid) IS
  'Whether an application is ready to become a student (accepted, conditions met, checks passed, no duplicate review), under advisory key 33 and the person''s key 29 (task 28); for fn_sis_enrollment only.';

CREATE FUNCTION admissions.enrollment_candidates(p_after uuid, p_limit integer,
                                                 p_accepted_since timestamptz)
  RETURNS TABLE (application_id uuid, person_id uuid, handling_tenant_id uuid,
                 program_version_id uuid, intake_id uuid, country_code text,
                 delivery_mode text)
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
  SELECT a.id, a.person_id, a.handling_tenant_id, a.program_version_id, a.intake_id,
         e.country_code, e.delivery_mode
    FROM admissions.applications a
    JOIN admissions.catalog_entries e ON e.id = a.catalog_entry_id
   WHERE a.status = 'accepted' AND a.handling_tenant_id IS NOT NULL
     AND (p_after IS NULL OR a.id > p_after)
     AND EXISTS (SELECT 1 FROM admissions.offers o
                  WHERE o.application_id = a.id AND o.status = 'accepted'
                    AND o.decided_at >= p_accepted_since)
   ORDER BY a.id
   LIMIT LEAST(GREATEST(COALESCE(p_limit, 0), 0), 500)
$fn$;
COMMENT ON FUNCTION admissions.enrollment_candidates(uuid, integer, timestamp with time zone) IS
  'One page of applications accepted since a time, with their gate facts, for the enrollment repair sweep (task 28); for fn_sis_enrollment only.';

-- The duplicate-person flags: ids and status only, never a name or HMAC.
GRANT SELECT (tenant_id, person_id, other_person_id, status) ON admissions.duplicate_person_flags
  TO fn_admissions_offers;
CREATE POLICY offers_enrollment_select ON admissions.duplicate_person_flags FOR SELECT
  TO fn_admissions_offers USING (tenant_id = (SELECT app.hq_tenant_id()));

-- Privileges first: the ACL moves with the ownership.
REVOKE ALL ON FUNCTION admissions.enrollment_facts(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION admissions.enrollment_candidates(uuid, integer, timestamp with time zone) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION admissions.enrollment_facts(uuid),
  admissions.enrollment_candidates(uuid, integer, timestamp with time zone) TO fn_sis_enrollment;
GRANT USAGE ON SCHEMA admissions TO fn_sis_enrollment;

-- ALTER ... OWNER TO needs CREATE on the schema for the new owner; granted
-- only for the hand-over and revoked right after.
GRANT CREATE ON SCHEMA admissions TO fn_admissions_offers;
ALTER FUNCTION admissions.linked_persons(uuid) OWNER TO fn_admissions_offers;
ALTER FUNCTION admissions.enrollment_facts(uuid) OWNER TO fn_admissions_offers;
ALTER FUNCTION admissions.enrollment_candidates(uuid, integer, timestamp with time zone) OWNER TO fn_admissions_offers;
REVOKE CREATE ON SCHEMA admissions FROM fn_admissions_offers;
