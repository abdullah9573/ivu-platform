-- Hardening of the equivalence workflow (Milestone 1 task 56, push review of
-- PR #109; SRS HEF-02, CMS-ADM-03; milestone Decisions 50; database design
-- D3, D20; decision log 2026-12-24):
--
-- 1. One spelling per source course. admissions.source_course_key()
--    (an invoker owned by app_migrator, so it is replaced here; every
--    definer that calls it picks up the new body) now normalises the
--    institution with Unicode NFKC, turns every run of whitespace into one
--    ASCII space, then trims and lowercases (the course code part, ASCII
--    by its format, keeps dropping spaces, dots, slashes and hyphens). New
--    checks (NOT VALID here and
--    in 20261227800010, validated after the deploy in 20261227800100 and
--    20261227800110) store an institution
--    only in that canonical shape on both admissions.credit_transfer_requests
--    and curriculum.equivalence_mappings: NFKC, no whitespace but single
--    ASCII spaces, no leading or trailing space. With both institutions
--    canonical, the case-insensitive institution comparison of
--    admissions.matching_equivalence_mappings() (owned by
--    fn_admissions_equivalence, so it cannot be replaced, and called by
--    decide_credit_transfer()) equals the key's. Its course code comparison
--    stays exact (case aside): a request spelled `XC.300` counts as the
--    same course as `XC-300` for the credit guards, but only a mapping
--    written `XC.300` fits it, which fails closed (no approval through a
--    mapping that does not match).
-- 2. Separation of duties on the exception path (CMS-ADM-03, Decisions 50):
--    nobody who requested or decided any credit-transfer request of an
--    application approves or refuses its eligibility exception. Task 26's
--    exception definer cannot see those tables, so a definer trigger owned
--    by fn_admissions_equivalence keeps the rule for every writer, under the
--    application lock the decision guard already holds (advisory key 33).
--    The other order too: a second definer trigger on
--    admissions.credit_transfer_decisions refuses an approver who already
--    took an exception step of the application or decided its appeal.
--
-- migration-safety: allow GRANT, SECURITY_DEFINER, OWNER_TO -- reason: the two trigger functions are definers owned by the NOLOGIN fn_admissions_equivalence (D3), with no EXECUTE for anyone; the replaced key function keeps its grants; the owner gets the read grant on appeals of the RLS manifest

-- ---------------------------------------------------------------------------
-- 1. The source course key and the canonical institution
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION admissions.source_course_key(p_institution text, p_course_code text)
  RETURNS text
  LANGUAGE sql
  IMMUTABLE
  SET search_path = pg_catalog, pg_temp
  RETURN pg_catalog.lower(pg_catalog.btrim(pg_catalog.regexp_replace(
           pg_catalog.normalize(p_institution, 'NFKC'),
           '[ \t\n\v\f\r\u0085\u00a0\u1680\u180e\u2000-\u200b\u2028\u2029\u202f\u205f\u3000\ufeff]+', ' ', 'g')))
    || '|' || pg_catalog.regexp_replace(pg_catalog.lower(p_course_code), '[ ._/-]', '', 'g');
COMMENT ON FUNCTION admissions.source_course_key(text, text) IS
  'The spelling-independent key of a source course: NFKC, whitespace as one space, trimmed, lower case (HEF-02; task 56).';

-- The canonical shape: NFKC (so no compatibility forms such as a no-break
-- space), only single ASCII spaces as whitespace, no invisible character
-- (the class lists every other Unicode space and every default-ignorable
-- code point, as the API contract's Default_Ignorable_Code_Point), nothing
-- to trim. Look-alike letters and case folding no rule catches: the
-- approver's case view lists all of an application's transfer requests. The
-- same check on curriculum.equivalence_mappings is in 20261227800010.
ALTER TABLE admissions.credit_transfer_requests
  ADD CONSTRAINT credit_transfer_requests_institution_canonical CHECK (
    source_institution IS NULL
    OR (pg_catalog.is_normalized(source_institution, 'NFKC')
        AND source_institution !~ '[\t\n\v\f\r\u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\u180e\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\U0001bca0-\U0001bca3\U0001d173-\U0001d17a\U000e0000-\U000e0fff]'
        AND source_institution !~ '  '
        AND source_institution = pg_catalog.btrim(source_institution))) NOT VALID;

-- ---------------------------------------------------------------------------
-- 2. The exception's independence from the equivalence decision
-- ---------------------------------------------------------------------------

CREATE FUNCTION admissions.guard_exception_equivalence_independence() RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF NEW.decided_by_kind = 'person'
     AND NEW.outcome IN ('exception_first_approval', 'exception_approved', 'not_eligible')
     AND EXISTS (SELECT 1 FROM admissions.credit_transfer_requests r
                  WHERE r.application_id = NEW.application_id
                    AND (r.requested_by = NEW.decided_by
                         OR EXISTS (SELECT 1 FROM admissions.credit_transfer_decisions d
                                     WHERE d.request_id = r.id
                                       AND d.decided_by = NEW.decided_by))) THEN
    RAISE EXCEPTION 'admissions.exception_independence_required: a person with no part in the application''s equivalence decides the exception'
      USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION admissions.guard_exception_equivalence_independence() IS
  'No requester or approver of the application''s equivalence requests decides its eligibility exception (CMS-ADM-03, Decisions 50; task 56).';
REVOKE ALL ON FUNCTION admissions.guard_exception_equivalence_independence() FROM PUBLIC;
CREATE TRIGGER guard_equivalence_independence BEFORE INSERT ON admissions.eligibility_decisions
  FOR EACH ROW EXECUTE FUNCTION admissions.guard_exception_equivalence_independence();

-- The other order: nobody who took an HQ exception step of the application
-- (an approval or a person's not_eligible) or a part in deciding its appeal
-- decides one of its credit-transfer requests. The guard of the decisions
-- takes the application lock (key 33) first; this trigger runs after it
-- (triggers fire in name order).
CREATE FUNCTION admissions.guard_transfer_exception_independence() RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_application uuid;
BEGIN
  SELECT r.application_id INTO v_application
    FROM admissions.credit_transfer_requests r WHERE r.id = NEW.request_id;
  IF EXISTS (SELECT 1 FROM admissions.eligibility_decisions e
              WHERE e.application_id = v_application AND e.decided_by_kind = 'person'
                AND e.outcome IN ('exception_first_approval', 'exception_approved',
                                  'not_eligible')
                AND e.decided_by = NEW.decided_by)
     OR EXISTS (SELECT 1 FROM admissions.decision_appeals p
                 WHERE p.application_id = v_application
                   AND (p.first_upheld_by = NEW.decided_by OR p.decided_by = NEW.decided_by)) THEN
    RAISE EXCEPTION 'admissions.exception_independence_required: a person who decided the application''s exception or appeal never decides its equivalence'
      USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION admissions.guard_transfer_exception_independence() IS
  'No decider of the application''s exception or appeal decides its equivalence requests (CMS-ADM-03, Decisions 50; task 56).';
REVOKE ALL ON FUNCTION admissions.guard_transfer_exception_independence() FROM PUBLIC;
CREATE TRIGGER guard_independence BEFORE INSERT ON admissions.credit_transfer_decisions
  FOR EACH ROW EXECUTE FUNCTION admissions.guard_transfer_exception_independence();

-- The owner reads the appeal deciders for that check.
GRANT SELECT ON admissions.decision_appeals TO fn_admissions_equivalence;
CREATE POLICY equivalence_select ON admissions.decision_appeals FOR SELECT
  TO fn_admissions_equivalence USING (true);

-- ALTER ... OWNER TO needs CREATE on the schema for the new owner; granted
-- only for the hand-over and revoked right after.
GRANT CREATE ON SCHEMA admissions TO fn_admissions_equivalence;
ALTER FUNCTION admissions.guard_exception_equivalence_independence()
  OWNER TO fn_admissions_equivalence;
ALTER FUNCTION admissions.guard_transfer_exception_independence()
  OWNER TO fn_admissions_equivalence;
REVOKE CREATE ON SCHEMA admissions FROM fn_admissions_equivalence;
