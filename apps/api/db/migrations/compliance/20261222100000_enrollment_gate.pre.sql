-- The enrollment gate (Milestone 1 task 16; REG-01, REG-02, HEF-01, SRS
-- §30; milestone Decisions 16 and 20; decision log 2026-12-20 and
-- 2026-12-22): "may this program version be sold or enrolled here".
--
-- 1. The authorization matrix (SRS §30, owner decision 7): five different
--    named people sign each country policy and program authorization row,
--    one per role: academic board, registrar, legal counsel, security
--    officer and franchise director. `signoffs` holds them on the row
--    itself, so they arrive and stay with the row they approve (the row is
--    immutable, app.refuse_refdata_change()). A signatory is a stable
--    handle, never a name (no personal data in the repository); the owner
--    keeps the register of who holds each handle (Q-29).
-- 2. The REG-01 legal review per area (franchise disclosure, registration,
--    education licensing, consumer protection, tax, privacy, employment, AI
--    delivery), with an evidence reference per area, on the country policy
--    (`legal_review`).
-- 3. The database refuses an approved country policy unless all eight areas
--    are cleared and all five roles signed by five different people, and
--    any program authorization without the five (owner decision 7: "no row
--    is approved until then"). The constraints start NOT VALID here and are
--    validated in the post-deploy file 20261222100100 (D20).
-- 4. compliance.enrollment_refusal(): the country and authorization half of
--    the gate. The tenant half (task 15, core) and the program facts
--    (curriculum) are read in their own transactions by the application
--    (modules/compliance, D9); this function reads only compliance.
-- 5. The plain audit details of `compliance.enrollment.denied` (D12).
--
-- migration-safety: allow GRANT -- reason: app roles call the gate and its checks, and app_refdata_sync's inserts evaluate the check functions; exact grants are in the RLS manifest
-- migration-safety: allow AUDIT_SCHEMA -- reason: registers the plain detail schema of compliance.enrollment.denied (D12); no other statement touches the audit schema

-- ---------------------------------------------------------------------------
-- Shape and completeness checks (IMMUTABLE: they read only their argument)
-- ---------------------------------------------------------------------------

-- A list of at most five sign-offs, one per role, by different people.
CREATE FUNCTION compliance.signoffs_valid(p_signoffs jsonb) RETURNS boolean
  LANGUAGE plpgsql
  IMMUTABLE
  PARALLEL SAFE
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_entry jsonb;
  v_roles text[] := ARRAY[]::text[];
  v_people text[] := ARRAY[]::text[];
BEGIN
  IF p_signoffs IS NULL OR pg_catalog.jsonb_typeof(p_signoffs) <> 'array'
     OR pg_catalog.jsonb_array_length(p_signoffs) > 5 THEN
    RETURN false;
  END IF;
  FOR v_entry IN SELECT e.value FROM pg_catalog.jsonb_array_elements(p_signoffs) AS e LOOP
    IF pg_catalog.jsonb_typeof(v_entry) <> 'object'
       OR (SELECT pg_catalog.array_agg(k.key ORDER BY k.key COLLATE "C")
             FROM pg_catalog.jsonb_object_keys(v_entry) AS k(key))
          IS DISTINCT FROM ARRAY['role', 'signatory', 'signed_on']
       OR pg_catalog.jsonb_typeof(v_entry -> 'role') <> 'string'
       OR pg_catalog.jsonb_typeof(v_entry -> 'signatory') <> 'string'
       OR pg_catalog.jsonb_typeof(v_entry -> 'signed_on') <> 'string'
       OR NOT (v_entry ->> 'role' = ANY (ARRAY['academic_board', 'registrar', 'legal_counsel',
                                               'security_officer', 'franchise_director']))
       OR v_entry ->> 'signatory' !~ '^[a-z][a-z0-9_]{0,63}$'
       OR v_entry ->> 'signed_on' !~ '^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])$'
       OR v_entry ->> 'role' = ANY (v_roles)
       OR v_entry ->> 'signatory' = ANY (v_people) THEN
      RETURN false;
    END IF;
    -- A real calendar date (the pattern alone lets 2026-02-31 through).
    BEGIN
      PERFORM pg_catalog.make_date(pg_catalog.substr(v_entry ->> 'signed_on', 1, 4)::integer,
                                   pg_catalog.substr(v_entry ->> 'signed_on', 6, 2)::integer,
                                   pg_catalog.substr(v_entry ->> 'signed_on', 9, 2)::integer);
    EXCEPTION WHEN datetime_field_overflow THEN
      RETURN false;
    END;
    v_roles := v_roles || (v_entry ->> 'role');
    v_people := v_people || (v_entry ->> 'signatory');
  END LOOP;
  RETURN true;
END
$fn$;
COMMENT ON FUNCTION compliance.signoffs_valid(jsonb) IS
  'At most one sign-off per matrix role, each by a different signatory (SRS §30, task 16).';

-- All five roles signed, by five different people (Decisions 20).
CREATE FUNCTION compliance.signoffs_complete(p_signoffs jsonb) RETURNS boolean
  LANGUAGE sql
  IMMUTABLE
  PARALLEL SAFE
  SET search_path = pg_catalog, pg_temp
  RETURN compliance.signoffs_valid(p_signoffs)
     AND pg_catalog.jsonb_array_length(p_signoffs) = 5;
COMMENT ON FUNCTION compliance.signoffs_complete(jsonb) IS
  'All five matrix roles signed by five different people (SRS §30, Decisions 20, task 16).';

-- At most one entry per REG-01 area, each with an outcome and its evidence.
CREATE FUNCTION compliance.legal_review_valid(p_review jsonb) RETURNS boolean
  LANGUAGE plpgsql
  IMMUTABLE
  PARALLEL SAFE
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_entry jsonb;
  v_areas text[] := ARRAY[]::text[];
BEGIN
  IF p_review IS NULL OR pg_catalog.jsonb_typeof(p_review) <> 'array'
     OR pg_catalog.jsonb_array_length(p_review) > 8 THEN
    RETURN false;
  END IF;
  FOR v_entry IN SELECT e.value FROM pg_catalog.jsonb_array_elements(p_review) AS e LOOP
    IF pg_catalog.jsonb_typeof(v_entry) <> 'object'
       OR (SELECT pg_catalog.array_agg(k.key ORDER BY k.key COLLATE "C")
             FROM pg_catalog.jsonb_object_keys(v_entry) AS k(key))
          IS DISTINCT FROM ARRAY['area', 'evidence_ref', 'outcome', 'reviewed_on']
       OR pg_catalog.jsonb_typeof(v_entry -> 'area') <> 'string'
       OR pg_catalog.jsonb_typeof(v_entry -> 'evidence_ref') <> 'string'
       OR pg_catalog.jsonb_typeof(v_entry -> 'outcome') <> 'string'
       OR pg_catalog.jsonb_typeof(v_entry -> 'reviewed_on') <> 'string'
       OR NOT (v_entry ->> 'area' = ANY (ARRAY['franchise_disclosure', 'registration',
                                               'education_licensing', 'consumer_protection',
                                               'tax', 'privacy', 'employment', 'ai_delivery']))
       OR NOT (v_entry ->> 'outcome' = ANY (ARRAY['cleared', 'not_cleared']))
       OR v_entry ->> 'evidence_ref' !~ '^[a-z0-9][a-z0-9_.:/#-]{0,127}$'
       OR v_entry ->> 'reviewed_on' !~ '^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])$'
       OR v_entry ->> 'area' = ANY (v_areas) THEN
      RETURN false;
    END IF;
    -- A real calendar date (the pattern alone lets 2026-02-31 through).
    BEGIN
      PERFORM pg_catalog.make_date(pg_catalog.substr(v_entry ->> 'reviewed_on', 1, 4)::integer,
                                   pg_catalog.substr(v_entry ->> 'reviewed_on', 6, 2)::integer,
                                   pg_catalog.substr(v_entry ->> 'reviewed_on', 9, 2)::integer);
    EXCEPTION WHEN datetime_field_overflow THEN
      RETURN false;
    END;
    v_areas := v_areas || (v_entry ->> 'area');
  END LOOP;
  RETURN true;
END
$fn$;
COMMENT ON FUNCTION compliance.legal_review_valid(jsonb) IS
  'At most one REG-01 legal-review entry per area, with outcome and evidence (task 16).';

-- Every REG-01 area reviewed and cleared (decision log 2026-12-20).
CREATE FUNCTION compliance.legal_review_complete(p_review jsonb) RETURNS boolean
  LANGUAGE sql
  IMMUTABLE
  PARALLEL SAFE
  SET search_path = pg_catalog, pg_temp
  RETURN compliance.legal_review_valid(p_review)
     AND pg_catalog.jsonb_array_length(p_review) = 8
     AND NOT pg_catalog.jsonb_path_exists(p_review, '$[*] ? (@.outcome != "cleared")');
COMMENT ON FUNCTION compliance.legal_review_complete(jsonb) IS
  'All eight REG-01 areas reviewed and cleared (decision log 2026-12-20, task 16).';

-- ---------------------------------------------------------------------------
-- The matrix columns
-- ---------------------------------------------------------------------------

ALTER TABLE compliance.country_policies
  ADD COLUMN legal_review jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN signoffs jsonb NOT NULL DEFAULT '[]'::jsonb;
COMMENT ON COLUMN compliance.country_policies.legal_review IS 'class=internal';
COMMENT ON COLUMN compliance.country_policies.signoffs IS 'class=internal';
ALTER TABLE compliance.program_authorizations
  ADD COLUMN signoffs jsonb NOT NULL DEFAULT '[]'::jsonb;
COMMENT ON COLUMN compliance.program_authorizations.signoffs IS 'class=internal';

-- New rows are checked at once; existing rows in the post-deploy file.
ALTER TABLE compliance.country_policies ADD CONSTRAINT country_policies_signoffs_shape
  CHECK (compliance.signoffs_valid(signoffs)) NOT VALID;
ALTER TABLE compliance.country_policies ADD CONSTRAINT country_policies_review_shape
  CHECK (compliance.legal_review_valid(legal_review)) NOT VALID;
-- REG-01 and SRS §30: approved only with the full review and five signatories.
ALTER TABLE compliance.country_policies ADD CONSTRAINT country_policies_approved_complete
  CHECK (launch_status <> 'approved'
         OR (compliance.legal_review_complete(legal_review)
             AND compliance.signoffs_complete(signoffs))) NOT VALID;
-- An authorization row is an approval: it exists only with five signatories.
ALTER TABLE compliance.program_authorizations ADD CONSTRAINT program_authorizations_signoffs_complete
  CHECK (compliance.signoffs_complete(signoffs)) NOT VALID;

-- ---------------------------------------------------------------------------
-- The country and authorization half of the gate
-- ---------------------------------------------------------------------------

-- Why this program version may not be sold or enrolled in this place now,
-- or NULL and the authorization that allows it. Fails closed: a missing
-- argument, a missing row or an incomplete approval is a refusal. The
-- program's level and awarding body come from curriculum, read by the
-- caller in its own transaction (D9), as are the tenant's country (NULL
-- for HQ and regions, which have none: then only the delivery country is
-- checked) and the country of a named centre or territory. Invoker rights:
-- kind R tables are readable by every app role, and the answer is codes
-- and ids only.
CREATE FUNCTION compliance.enrollment_refusal(
  p_program_version_id uuid,
  p_program_level text,
  p_awarding_body text,
  p_tenant_country text,
  p_delivery_country text,
  p_delivery_mode text,
  p_location_type text,
  p_location_ref text
) RETURNS TABLE (refusal text, program_authorization_id uuid)
  LANGUAGE plpgsql
  STABLE
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_now timestamptz := pg_catalog.now();
  v_today date := (pg_catalog.now() AT TIME ZONE 'UTC')::date;
  v_country text;
  v_found boolean;
  v_status text;
  v_review jsonb;
  v_signoffs jsonb;
  v_auth_id uuid;
  v_auth_level text;
  v_auth_body text;
  v_auth_signoffs jsonb;
BEGIN
  IF p_program_version_id IS NULL OR p_program_level IS NULL OR p_awarding_body IS NULL
     OR p_delivery_country IS NULL OR p_delivery_mode IS NULL
     OR p_location_type IS NULL OR p_location_ref IS NULL
     OR (p_location_type = 'country' AND p_location_ref NOT IN ('*', p_delivery_country)) THEN
    RETURN QUERY SELECT 'compliance.request_invalid'::text, NULL::uuid;
    RETURN;
  END IF;

  -- REG-01: the franchise's country and the delivery country, each by its
  -- latest policy version in effect today.
  FOREACH v_country IN ARRAY ARRAY[p_tenant_country, p_delivery_country] LOOP
    CONTINUE WHEN v_country IS NULL;
    SELECT true, p.launch_status, p.legal_review, p.signoffs
      INTO v_found, v_status, v_review, v_signoffs
      FROM compliance.country_policies p
     WHERE p.country_code = v_country AND p.effective_from <= v_today
     ORDER BY p.version_no DESC
     LIMIT 1;
    IF v_found IS NOT TRUE OR v_status IS DISTINCT FROM 'approved' THEN
      RETURN QUERY SELECT 'compliance.country_not_approved'::text, NULL::uuid;
      RETURN;
    END IF;
    -- The constraints refuse such a row; checked again so the gate never
    -- depends on a constraint alone (Decisions 20).
    IF NOT compliance.legal_review_complete(v_review) THEN
      RETURN QUERY SELECT 'compliance.country_review_incomplete'::text, NULL::uuid;
      RETURN;
    END IF;
    IF NOT compliance.signoffs_complete(v_signoffs) THEN
      RETURN QUERY SELECT 'compliance.country_signoffs_incomplete'::text, NULL::uuid;
      RETURN;
    END IF;
    v_found := NULL;
  END LOOP;

  -- REG-02, HEF-01: the current authorization of this program version in
  -- the delivery country and mode (the EXCLUDE constraint allows one).
  SELECT a.id, a.qualification_level, a.awarding_body, a.signoffs
    INTO v_auth_id, v_auth_level, v_auth_body, v_auth_signoffs
    FROM compliance.program_authorizations a
   WHERE a.program_version_id = p_program_version_id
     AND a.country_code = p_delivery_country
     AND a.delivery_mode = p_delivery_mode
     AND a.valid_from <= v_now
     AND (a.valid_to IS NULL OR a.valid_to > v_now);
  IF v_auth_id IS NULL THEN
    RETURN QUERY SELECT
      CASE
        WHEN EXISTS (SELECT 1 FROM compliance.program_authorizations a
                      WHERE a.program_version_id = p_program_version_id
                        AND a.country_code = p_delivery_country
                        AND a.delivery_mode = p_delivery_mode
                        AND a.valid_to <= v_now)
          THEN 'compliance.authorization_expired'
        WHEN EXISTS (SELECT 1 FROM compliance.program_authorizations a
                      WHERE a.program_version_id = p_program_version_id
                        AND a.country_code = p_delivery_country
                        AND a.delivery_mode = p_delivery_mode
                        AND a.valid_from > v_now)
          THEN 'compliance.authorization_not_yet_valid'
        ELSE 'compliance.program_not_authorized'
      END::text,
      NULL::uuid;
    RETURN;
  END IF;
  IF NOT compliance.signoffs_complete(v_auth_signoffs) THEN
    RETURN QUERY SELECT 'compliance.authorization_signoffs_incomplete'::text, NULL::uuid;
    RETURN;
  END IF;
  IF v_auth_level IS DISTINCT FROM p_program_level THEN
    RETURN QUERY SELECT 'compliance.authorization_level_mismatch'::text, NULL::uuid;
    RETURN;
  END IF;
  -- HEF-03: the awarding body is shown word for word, so it must match exactly.
  IF v_auth_body IS DISTINCT FROM p_awarding_body THEN
    RETURN QUERY SELECT 'compliance.authorization_awarding_body_mismatch'::text, NULL::uuid;
    RETURN;
  END IF;
  -- HEF-01 permitted locations: the exact location, or a country-wide row
  -- for a territory or centre. Online delivery needs its own online row.
  IF NOT EXISTS (
    SELECT 1 FROM compliance.program_authorization_locations l
     WHERE l.program_authorization_id = v_auth_id
       AND ((l.location_type = p_location_type AND l.location_ref = p_location_ref)
            OR (l.location_type = 'country'
                AND l.location_ref IN ('*', p_delivery_country)
                AND p_location_type IN ('country', 'territory', 'centre')))
  ) THEN
    RETURN QUERY SELECT 'compliance.location_not_authorized'::text, NULL::uuid;
    RETURN;
  END IF;
  RETURN QUERY SELECT NULL::text, v_auth_id;
END
$fn$;
COMMENT ON FUNCTION compliance.enrollment_refusal(uuid, text, text, text, text, text, text, text) IS
  'Why a program version may not be sold or enrolled here now, or the authorization that allows it (REG-01, REG-02, HEF-01, task 16).';

REVOKE ALL ON FUNCTION
  compliance.signoffs_valid(jsonb),
  compliance.signoffs_complete(jsonb),
  compliance.legal_review_valid(jsonb),
  compliance.legal_review_complete(jsonb),
  compliance.enrollment_refusal(uuid, text, text, text, text, text, text, text)
  FROM PUBLIC;
-- The constraints run the checks as the writing role (app_refdata_sync);
-- the gate runs them as the calling app role.
GRANT EXECUTE ON FUNCTION
  compliance.signoffs_valid(jsonb),
  compliance.signoffs_complete(jsonb),
  compliance.legal_review_valid(jsonb),
  compliance.legal_review_complete(jsonb)
  TO app_api, app_api_hq, app_worker, app_refdata_sync;
GRANT EXECUTE ON FUNCTION
  compliance.enrollment_refusal(uuid, text, text, text, text, text, text, text)
  TO app_api, app_api_hq, app_worker;

-- ---------------------------------------------------------------------------
-- Audit details of a refusal (D12): codes and ids only, never the person's
-- country or any other personal data. Also in AUDIT_DETAIL_SCHEMAS.
-- ---------------------------------------------------------------------------
INSERT INTO audit.detail_schemas (action, schema_version, allowed_keys, json_schema, approved_by,
                                  approved_at)
VALUES
  ('compliance.enrollment.denied', 1,
   ARRAY['activity', 'delivery_mode', 'location_type', 'program_version_id'],
   '{"type": "object", "additionalProperties": false,
     "required": ["activity", "delivery_mode", "location_type", "program_version_id"],
     "properties": {
       "activity": {"enum": ["recruit", "enrol"]},
       "delivery_mode": {"enum": ["online", "support_centre", "hybrid"]},
       "location_type": {"enum": ["online", "country", "territory", "centre"]},
       "program_version_id": {"type": "string", "format": "uuid"}}}',
   app.hq_tenant_id(), '2026-12-22T00:00:00Z');
