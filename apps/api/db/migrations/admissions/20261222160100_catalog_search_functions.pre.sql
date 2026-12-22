-- Public catalog search and markets (Milestone 1 task 22b; CMS-ADM-01;
-- design "2. Public site and sign-in", page 04; database design D3
-- "SECURITY DEFINER rules", D9). Two new readers beside task 22's
-- admissions.published_catalog_entries(), which stays as it is (an
-- existing function is never replaced in place; the API stops calling it
-- in this release and a later post-deploy file may drop it):
--
-- - search_published_catalog_entries(): one keyset page of the entries
--   published now, filtered in the database before paging, so a page never
--   hides a match on a later page. Level, subject and text belong to
--   curriculum, another module's schema (D9: no join across module
--   schemas), so the API resolves them to program version ids first and
--   passes the list here; country and delivery mode are the entry's own.
-- - published_catalog_countries(): the countries with at least one entry
--   published now. The API keeps only those with an entry the enrollment
--   gate lets the public list show (task 22's visibility rule).
--
-- Both are definers owned by the NOLOGIN fn_admissions_catalog, whose only
-- policy sees published rows (20261222130310): no tenant scope, and the
-- tenant never comes from the request (TEN-01). Every argument is checked
-- here again (allow-listed modes, country format, bounded lists and page
-- size), and the clock is the database's.
--
-- migration-safety: allow GRANT, SECURITY_DEFINER, OWNER_TO -- reason: the two public catalog readers are definers owned by the NOLOGIN fn_admissions_catalog and executable by app_api only (D3), as in 20261222130300; the temporary CREATE on the schema is for the hand-over

CREATE FUNCTION admissions.search_published_catalog_entries(
    p_country text, p_program_versions uuid[], p_modes text[], p_after uuid, p_limit integer)
  RETURNS TABLE (id uuid, tenant_id uuid, program_version_id uuid, intake_id uuid,
                 country_code text, delivery_mode text, program_authorization_id uuid,
                 published_from timestamptz, published_to timestamptz)
  LANGUAGE plpgsql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 101 THEN
    RAISE EXCEPTION 'admissions.page_size: a page holds 1 to 101 rows'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_country IS NOT NULL AND p_country !~ '^[A-Z]{2}$' THEN
    RAISE EXCEPTION 'admissions.country_invalid: a country is an ISO 3166-1 alpha-2 code'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  -- At most every program version HQ could approve; NULL means any.
  IF p_program_versions IS NOT NULL
     AND (pg_catalog.cardinality(p_program_versions) > 5000
          OR pg_catalog.array_position(p_program_versions, NULL) IS NOT NULL) THEN
    RAISE EXCEPTION 'admissions.filter_invalid: at most 5000 program versions, none null'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_modes IS NOT NULL
     AND (pg_catalog.cardinality(p_modes) NOT BETWEEN 1 AND 3
          OR NOT p_modes <@ ARRAY['online', 'support_centre', 'hybrid']::text[]) THEN
    RAISE EXCEPTION 'admissions.filter_invalid: delivery modes are online, support_centre or hybrid'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  RETURN QUERY
    SELECT e.id, e.tenant_id, e.program_version_id, e.intake_id, e.country_code, e.delivery_mode,
           e.program_authorization_id, e.published_from, e.published_to
      FROM admissions.catalog_entries e
     WHERE e.status = 'published'
       AND e.published_from <= pg_catalog.now()
       AND (e.published_to IS NULL OR e.published_to > pg_catalog.now())
       AND (p_country IS NULL OR e.country_code = p_country)
       AND (p_program_versions IS NULL OR e.program_version_id = ANY (p_program_versions))
       AND (p_modes IS NULL OR e.delivery_mode = ANY (p_modes))
       AND (p_after IS NULL OR e.id > p_after)
     ORDER BY e.id
     LIMIT p_limit;
END
$fn$;
COMMENT ON FUNCTION admissions.search_published_catalog_entries(text, uuid[], text[], uuid, integer) IS
  'Public catalog: a keyset page of the entries published now, filtered before paging (CMS-ADM-01; task 22b).';

-- The countries of the entries published now, in code order. ISO 3166-1
-- has fewer than 300 codes, so the list is bounded.
CREATE FUNCTION admissions.published_catalog_countries()
  RETURNS TABLE (country_code text)
  LANGUAGE plpgsql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  RETURN QUERY
    SELECT DISTINCT e.country_code
      FROM admissions.catalog_entries e
     WHERE e.status = 'published'
       AND e.published_from <= pg_catalog.now()
       AND (e.published_to IS NULL OR e.published_to > pg_catalog.now())
     ORDER BY e.country_code
     LIMIT 300;
END
$fn$;
COMMENT ON FUNCTION admissions.published_catalog_countries() IS
  'Public catalog: the countries with an entry published now (CMS-ADM-01; task 22b).';

REVOKE ALL ON FUNCTION admissions.search_published_catalog_entries(text, uuid[], text[], uuid, integer)
  FROM PUBLIC;
REVOKE ALL ON FUNCTION admissions.published_catalog_countries() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION admissions.search_published_catalog_entries(text, uuid[], text[], uuid, integer)
  TO app_api;
GRANT EXECUTE ON FUNCTION admissions.published_catalog_countries() TO app_api;

-- Hand-over. ALTER ... OWNER TO needs CREATE on the schema for the new
-- owner; granted only for the hand-over and revoked right after.
GRANT CREATE ON SCHEMA admissions TO fn_admissions_catalog;
ALTER FUNCTION admissions.search_published_catalog_entries(text, uuid[], text[], uuid, integer)
  OWNER TO fn_admissions_catalog;
ALTER FUNCTION admissions.published_catalog_countries() OWNER TO fn_admissions_catalog;
REVOKE CREATE ON SCHEMA admissions FROM fn_admissions_catalog;
