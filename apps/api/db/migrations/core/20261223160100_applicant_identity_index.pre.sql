-- The identity HMAC of an applicant (Milestone 1 task 25; SRS "global
-- student identity"; database design D3 "Source reads across schemas
-- inside definer functions", D14, D23; data model 2.19.3; decision log
-- 2026-12-23).
--
-- core.persons.identity_hmac is the keyed HMAC-SHA-256 of the person's
-- normalised name and date of birth, with its key version (D14). The API
-- computes it through the key-store interface (the HMAC key never enters
-- the database or any database role's reach, threat model PG-10) when an
-- application is submitted, and stores it here. In this single cell the
-- indexed column stands in for the control plane's global student index
-- (D23); duplicates are flagged, never refused (the index is not unique).
--
-- Persons are written only by fn_core_* definers, and the existing ones
-- cannot be replaced (their owners are NOINHERIT; 20261222110300 explains
-- why), so NEW definers owned by fn_core_identity, which already
-- updates these columns for erasure:
--
-- core.index_applicant_identity(p_application_id, p_hmac, p_key_version)
--   sets the signed-in caller's own identity HMAC (app.person_id(), never a
--   person from a parameter), only while the caller is active (never after
--   erasure) and holds the named application, submitted or later and not
--   withdrawn. Safe to repeat.
-- core.unindex_applicant_identity() clears the caller's identity HMAC once
--   none of their applications is live any more (all withdrawn), so a
--   withdrawn applicant never matches as a duplicate (data minimisation);
--   a later submission sets it again.
-- core.person_has_live_application(p_person_id) answers the duplicate
--   match (fn_admissions_dedupe only) whether a candidate still has a live
--   application, so the rule holds even if a clean-up was missed.
-- core.refuse_person_unerase() (trigger) keeps an erased person erased.
--
-- Erasure already clears the HMAC (core.erase_person_identity(),
-- 20261223110200) and both functions lock the person row first, so an
-- erasure and an index step never interleave.
--
-- migration-safety: allow AUDIT_SCHEMA -- reason: the text gate reads the trigger's `UPDATE ON` as unqualified DML in a file whose functions set search_path (as in 20261222141100); the only table the trigger names is the schema-qualified core.persons and no statement touches the audit schema
-- migration-safety: allow GRANT, SECURITY_DEFINER, OWNER_TO -- reason: three definers owned by the NOLOGIN fn_core_identity (D3), executable only by app_api (index, unindex) and fn_admissions_dedupe (the live-application check) as FUNCTION_GRANTS lists; a trigger keeps erased persons erased; the owner gets an exact source-read grant on admissions.applications with an owner policy, and one update policy on core.persons for active persons only

CREATE FUNCTION core.index_applicant_identity(p_application_id uuid, p_hmac bytea,
                                              p_key_version integer)
  RETURNS void
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_me uuid := app.person_id();
  v_status text;
BEGIN
  IF v_me IS NULL THEN
    RAISE EXCEPTION 'core.identity_index_not_allowed: only the signed-in applicant'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_hmac IS NULL OR pg_catalog.length(p_hmac) <> 32 OR p_key_version IS NULL
     OR p_key_version < 1 THEN
    RAISE EXCEPTION 'core.identity_index_invalid: a 32-byte HMAC and its key version'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  -- The person row first: an erasure (which locks it too) either went
  -- before, and the status says so, or waits.
  SELECT p.status INTO v_status FROM core.persons p WHERE p.id = v_me FOR UPDATE;
  IF NOT FOUND OR v_status <> 'active' THEN
    RETURN;
  END IF;
  -- Only at or after a submission of the caller's own (task 25: "set at
  -- submission").
  PERFORM 1 FROM admissions.applications a
   WHERE a.id = p_application_id AND a.person_id = v_me
     AND a.status NOT IN ('draft', 'withdrawn');
  IF NOT FOUND THEN
    RAISE EXCEPTION 'core.identity_index_not_allowed: no submitted application of the caller'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  -- Written on every call (the owner reads no HMAC: its column grants are
  -- for writing only), so a replay only bumps the row version.
  UPDATE core.persons p
     SET identity_hmac = p_hmac, identity_hmac_key_version = p_key_version,
         row_version = p.row_version + 1, updated_at = pg_catalog.now()
   WHERE p.id = v_me;
END
$fn$;
COMMENT ON FUNCTION core.index_applicant_identity(uuid, bytea, integer) IS
  'Sets the signed-in applicant''s identity HMAC at submission (task 25, D14, D23): active persons with a live application only.';

CREATE FUNCTION core.unindex_applicant_identity() RETURNS void
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_me uuid := app.person_id();
  v_status text;
BEGIN
  IF v_me IS NULL THEN
    RETURN;
  END IF;
  SELECT p.status INTO v_status FROM core.persons p WHERE p.id = v_me FOR UPDATE;
  IF NOT FOUND OR v_status <> 'active' THEN
    RETURN;
  END IF;
  PERFORM 1 FROM admissions.applications a
   WHERE a.person_id = v_me AND a.status NOT IN ('draft', 'withdrawn');
  IF FOUND THEN
    RETURN;
  END IF;
  UPDATE core.persons p
     SET identity_hmac = NULL, identity_hmac_key_version = NULL,
         row_version = p.row_version + 1, updated_at = pg_catalog.now()
   WHERE p.id = v_me;
END
$fn$;
COMMENT ON FUNCTION core.unindex_applicant_identity() IS
  'Clears the signed-in person''s identity HMAC once no application of theirs is live (task 25): withdrawn applicants never match.';

-- Whether a person still has a live application (submitted or later, not
-- withdrawn): the duplicate match asks it for every candidate, so a
-- withdrawn applicant never matches even if their HMAC was not cleared
-- (domain review of task 25). One boolean; only fn_admissions_dedupe runs it.
CREATE FUNCTION core.person_has_live_application(p_person_id uuid) RETURNS boolean
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  RETURN EXISTS (SELECT 1 FROM admissions.applications a
                  WHERE a.person_id = p_person_id AND a.status NOT IN ('draft', 'withdrawn'));
COMMENT ON FUNCTION core.person_has_live_application(uuid) IS
  'Whether the person has a submitted, not withdrawn application (task 25 duplicate match).';

-- An erased person stays erased, whatever an fn_core_identity policy would
-- allow (permissive UPDATE policies combine, so the identity-index policy
-- below plus the erasure policy's USING (true) would otherwise let a definer
-- set an erased row back to active; security review of task 25). A trigger
-- function: it runs as the writer and reads no table.
CREATE FUNCTION core.refuse_person_unerase() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF OLD.status = 'erased' AND (NEW.status <> 'erased' OR NEW.identity_hmac IS NOT NULL) THEN
    RAISE EXCEPTION 'core.person_erased: an erased person is never restored'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION core.refuse_person_unerase() IS
  'Refuses any change that restores an erased person or gives them an identity HMAC (task 25, D14).';
REVOKE ALL ON FUNCTION core.refuse_person_unerase() FROM PUBLIC;
CREATE TRIGGER refuse_unerase BEFORE UPDATE ON core.persons
  FOR EACH ROW EXECUTE FUNCTION core.refuse_person_unerase();

-- The source read (02 D3): the caller's own applications, never a draft.
GRANT USAGE ON SCHEMA admissions TO fn_core_identity;
GRANT SELECT (id, person_id, status) ON admissions.applications TO fn_core_identity;
CREATE POLICY identity_index_select ON admissions.applications FOR SELECT TO fn_core_identity
  USING (status <> 'draft');
-- The identity HMAC of an active person; erasure keeps its own policy
-- (persons_fn_identity_erase), and no person is ever un-erased here.
CREATE POLICY persons_fn_identity_index ON core.persons FOR UPDATE TO fn_core_identity
  USING (status = 'active')
  WITH CHECK (status = 'active');

-- Privileges first: the ACL moves with the ownership.
REVOKE ALL ON FUNCTION core.index_applicant_identity(uuid, bytea, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION core.unindex_applicant_identity() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION core.index_applicant_identity(uuid, bytea, integer) TO app_api;
GRANT EXECUTE ON FUNCTION core.unindex_applicant_identity() TO app_api;
REVOKE ALL ON FUNCTION core.person_has_live_application(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION core.person_has_live_application(uuid) TO fn_admissions_dedupe;

-- ALTER ... OWNER TO needs CREATE on the schema for the new owner; granted
-- only for the hand-over and revoked right after.
GRANT CREATE ON SCHEMA core TO fn_core_identity;
ALTER FUNCTION core.index_applicant_identity(uuid, bytea, integer) OWNER TO fn_core_identity;
ALTER FUNCTION core.unindex_applicant_identity() OWNER TO fn_core_identity;
ALTER FUNCTION core.person_has_live_application(uuid) OWNER TO fn_core_identity;
REVOKE CREATE ON SCHEMA core FROM fn_core_identity;
