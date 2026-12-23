-- The functions of the public catalog read model (Milestone 1 task 22c;
-- CMS-ADM-01; database design D3 "SECURITY DEFINER rules", D19; decision
-- log 2026-12-23, option A chosen by the owner on PR #87). They set a
-- search_path, so they live in a file of their own (migration-safety rule
-- on files that change one); the table, its indexes, grants, policy and
-- triggers are in 20261224100200. PL/pgSQL bodies are checked when they
-- first run, so the functions may come before the table they write.
--
-- Why a read model: the public catalog searches across every tenant, and
-- every index on a tenant table starts with tenant_id (D3, D19), so a
-- cross-tenant search of admissions.catalog_entries can use no index. The
-- read model admissions.public_catalog_listings (kind G) holds one row per
-- published entry, with exactly the columns the public readers of tasks 22
-- and 22b already returned, and carries the search indexes. The tenant
-- table and its RLS stay as they are.
--
-- How it stays in step:
--
-- - sync_public_catalog_listing(): AFTER trigger on catalog_entries, fired
--   only when the row is or was published. Publishing adds the listing and
--   withdrawing removes it in the same transaction, so the public list
--   never shows a withdrawn entry, not even for a moment.
-- - refresh_public_catalog_listing(): the one copy step both use. It takes
--   the listing's advisory lock (738685/32, keyed by the entry) and then
--   reads the entry afresh, so a repair can never put back the listing of
--   an entry a concurrent transaction is withdrawing.
-- - reconcile_public_catalog_listings(): the worker's idempotent repair, in
--   bounded batches: it adds a published entry whose listing is missing or
--   differs (the backfill of entries published before this release: the
--   migration runs as the table owner, which FORCE row level security
--   binds too, so it cannot copy them itself), and removes a listing whose
--   entry is no longer published or whose window has ended. Running it
--   again changes nothing.
--
-- No tenant ever writes the read model: app roles only read it, and the
-- trigger copies only the row the writer's own RLS let it write (TEN-01).
--
-- migration-safety: allow GRANT, SECURITY_DEFINER, OWNER_TO -- reason: the read model's trigger, copy step and repair are definers owned by the NOLOGIN fn_admissions_listing (D3); only the repair is executable, by app_worker, as FUNCTION_GRANTS lists; the temporary CREATE on the schema is for the hand-over

-- ---------------------------------------------------------------------------
-- The copy step (owner fn_admissions_listing; no grantee)
-- ---------------------------------------------------------------------------

-- Makes the listing of one entry match the entry as it is now: the
-- published row, or no listing. Returns true when it changed anything.
CREATE FUNCTION admissions.refresh_public_catalog_listing(p_tenant_id uuid, p_entry_id uuid)
  RETURNS boolean
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_entry record;
  v_count integer;
BEGIN
  IF p_tenant_id IS NULL OR p_entry_id IS NULL THEN
    RAISE EXCEPTION 'admissions.listing_invalid: a tenant and an entry are required'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  -- One change of an entry's listing at a time (advisory key 32, keyed by
  -- the entry): a repair waits for a withdrawal in flight and then reads
  -- its result, so it never re-adds a withdrawn entry. Each statement below
  -- takes a new snapshot (read committed), after the lock is held.
  PERFORM pg_catalog.pg_advisory_xact_lock(73868532, pg_catalog.hashtext(p_entry_id::text));

  -- An entry id names one tenant's row (the column default; no app role
  -- inserts an id). Refuse rather than overwrite another tenant's listing.
  IF EXISTS (SELECT 1 FROM admissions.public_catalog_listings l
              WHERE l.entry_id = p_entry_id AND l.tenant_id <> p_tenant_id) THEN
    RAISE EXCEPTION 'admissions.listing_conflict: the entry is listed for another tenant'
      USING ERRCODE = '23505';
  END IF;

  -- The definer's only policy on catalog_entries sees published rows.
  SELECT e.tenant_id, e.id, e.program_version_id, e.intake_id, e.country_code,
         e.delivery_mode, e.program_authorization_id, e.published_from, e.published_to
    INTO v_entry
    FROM admissions.catalog_entries e
   WHERE e.tenant_id = p_tenant_id
     AND e.id = p_entry_id
     AND e.status = 'published'
     AND (e.published_to IS NULL OR e.published_to > pg_catalog.now());

  IF NOT FOUND THEN
    DELETE FROM admissions.public_catalog_listings l
     WHERE l.entry_id = p_entry_id AND l.tenant_id = p_tenant_id;
    GET DIAGNOSTICS v_count = ROW_COUNT;
    RETURN v_count > 0;
  END IF;

  INSERT INTO admissions.public_catalog_listings AS l
         (entry_id, tenant_id, program_version_id, intake_id, country_code, delivery_mode,
          program_authorization_id, published_from, published_to)
  VALUES (v_entry.id, v_entry.tenant_id, v_entry.program_version_id, v_entry.intake_id,
          v_entry.country_code, v_entry.delivery_mode, v_entry.program_authorization_id,
          v_entry.published_from, v_entry.published_to)
  ON CONFLICT (entry_id) DO UPDATE
     SET program_version_id = EXCLUDED.program_version_id,
         intake_id = EXCLUDED.intake_id,
         country_code = EXCLUDED.country_code,
         delivery_mode = EXCLUDED.delivery_mode,
         program_authorization_id = EXCLUDED.program_authorization_id,
         published_from = EXCLUDED.published_from,
         published_to = EXCLUDED.published_to,
         synced_at = pg_catalog.now()
   WHERE l.tenant_id = EXCLUDED.tenant_id
     AND (l.program_version_id, l.intake_id, l.country_code, l.delivery_mode,
          l.program_authorization_id, l.published_from, l.published_to)
         IS DISTINCT FROM
         (EXCLUDED.program_version_id, EXCLUDED.intake_id, EXCLUDED.country_code,
          EXCLUDED.delivery_mode, EXCLUDED.program_authorization_id, EXCLUDED.published_from,
          EXCLUDED.published_to);
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count > 0;
END
$fn$;
COMMENT ON FUNCTION admissions.refresh_public_catalog_listing(uuid, uuid) IS
  'Public catalog read model: makes one entry''s listing match the published entry, under advisory key 32 (task 22c).';

-- ---------------------------------------------------------------------------
-- The sync trigger (owner fn_admissions_listing; trigger functions run
-- without an EXECUTE check)
-- ---------------------------------------------------------------------------

CREATE FUNCTION admissions.sync_public_catalog_listing() RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  -- The triggers fire only when the row is or was published (their WHEN
  -- clauses), so drafts cost nothing here.
  PERFORM admissions.refresh_public_catalog_listing(NEW.tenant_id, NEW.id);
  RETURN NULL;
END
$fn$;
COMMENT ON FUNCTION admissions.sync_public_catalog_listing() IS
  'AFTER trigger: keeps the public catalog read model in step with a published or withdrawn entry, in the same transaction (task 22c).';

-- ---------------------------------------------------------------------------
-- The repair and backfill (owner fn_admissions_listing; app_worker runs it)
-- ---------------------------------------------------------------------------

-- At most p_batch listings removed and p_batch added or corrected per call;
-- returns how many changed. The worker repeats it until a call changes
-- fewer than a batch.
CREATE FUNCTION admissions.reconcile_public_catalog_listings(p_batch integer)
  RETURNS integer
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_row record;
  v_changed integer := 0;
BEGIN
  -- Each row holds one advisory lock until commit (key 32), so a call holds
  -- at most 2 x 200 of them and never fills the shared lock table
  -- (security review of task 22c).
  IF p_batch IS NULL OR p_batch < 1 OR p_batch > 200 THEN
    RAISE EXCEPTION 'admissions.batch_size: a batch holds 1 to 200 rows'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  -- Listings whose entry is no longer published (withdrawn, or not visible
  -- to the definer's published-only policy) or whose window has ended.
  FOR v_row IN
    SELECT l.tenant_id, l.entry_id
      FROM admissions.public_catalog_listings l
     WHERE (l.published_to IS NOT NULL AND l.published_to <= pg_catalog.now())
        OR NOT EXISTS (SELECT 1 FROM admissions.catalog_entries e
                        WHERE e.tenant_id = l.tenant_id AND e.id = l.entry_id
                          AND e.status = 'published')
     ORDER BY l.entry_id
     LIMIT p_batch
  LOOP
    IF admissions.refresh_public_catalog_listing(v_row.tenant_id, v_row.entry_id) THEN
      v_changed := v_changed + 1;
    END IF;
  END LOOP;

  -- Published entries, inside their window, without an identical listing.
  FOR v_row IN
    SELECT e.tenant_id, e.id AS entry_id
      FROM admissions.catalog_entries e
     WHERE e.status = 'published'
       AND (e.published_to IS NULL OR e.published_to > pg_catalog.now())
       AND NOT EXISTS (
             SELECT 1 FROM admissions.public_catalog_listings l
              WHERE l.entry_id = e.id AND l.tenant_id = e.tenant_id
                AND l.program_version_id = e.program_version_id
                AND l.intake_id = e.intake_id
                AND l.country_code = e.country_code
                AND l.delivery_mode = e.delivery_mode
                AND l.program_authorization_id = e.program_authorization_id
                AND l.published_from = e.published_from
                AND l.published_to IS NOT DISTINCT FROM e.published_to)
     ORDER BY e.id
     LIMIT p_batch
  LOOP
    IF admissions.refresh_public_catalog_listing(v_row.tenant_id, v_row.entry_id) THEN
      v_changed := v_changed + 1;
    END IF;
  END LOOP;
  RETURN v_changed;
END
$fn$;
COMMENT ON FUNCTION admissions.reconcile_public_catalog_listings(integer) IS
  'Public catalog read model: idempotent repair and backfill in bounded batches, run by the worker (task 22c).';

REVOKE ALL ON FUNCTION admissions.refresh_public_catalog_listing(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION admissions.sync_public_catalog_listing() FROM PUBLIC;
REVOKE ALL ON FUNCTION admissions.reconcile_public_catalog_listings(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION admissions.reconcile_public_catalog_listings(integer) TO app_worker;

-- Hand-over. ALTER ... OWNER TO needs CREATE on the schema for the new
-- owner; granted only for the hand-over and revoked right after. The
-- trigger function is handed over in 20261224100200, after its triggers
-- are created (CREATE TRIGGER needs EXECUTE on it).
GRANT CREATE ON SCHEMA admissions TO fn_admissions_listing;
ALTER FUNCTION admissions.refresh_public_catalog_listing(uuid, uuid) OWNER TO fn_admissions_listing;
ALTER FUNCTION admissions.reconcile_public_catalog_listings(integer) OWNER TO fn_admissions_listing;
REVOKE CREATE ON SCHEMA admissions FROM fn_admissions_listing;
