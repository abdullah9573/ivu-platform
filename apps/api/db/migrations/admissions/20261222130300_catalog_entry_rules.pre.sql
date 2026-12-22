-- The functions of catalog entries (Milestone 1
-- task 22; CMS-ADM-01, HEF-03, REG-02; data model 2.6, 2.18; database
-- design D3 "SECURITY DEFINER rules", D8, D13). They set a search_path, so
-- they live in a file of their own (migration-safety rule on files that
-- change one); the tables, policies and triggers are in 20261222130310. The admissions
-- schema, its idempotency keys and their purge, and the status timeline come
-- from task 23 (20261222120200, 20261222120300) and are reused here.
-- PL/pgSQL bodies are checked when they first run, so the functions may come
-- before the tables they read.
--
-- A catalog entry is what a franchise markets: one intake of a program
-- version, for one country and delivery mode, within a publication window.
-- Status steps, held for every writer but the table owner:
--
--   draft            -> published   staff of the tenant other than the entry's
--                                   drafter (maker-checker, OPS-10), once the enrollment
--                                   gate allowed the sale (the API names the
--                                   authorization the gate returned; the
--                                   database checks only that one is named)
--   draft, published -> withdrawn   staff of the tenant, with a reason code
--
-- A published entry never changes: a new window is a new entry, so what
-- the public saw at any time is the row as it was published
-- (CMS-ADM-01 "catalog version and effective date"). Every status change
-- joins admissions.status_history through a definer trigger (D8).
--
-- The public catalog reads published entries through two definers owned by
-- the NOLOGIN fn_admissions_catalog, whose only policy sees published rows:
-- an anonymous caller has no tenant scope, and the tenant never comes from
-- the request (TEN-01).
--
-- migration-safety: allow GRANT, SECURITY_DEFINER, OWNER_TO -- reason: REVOKE ALL ... FROM PUBLIC on the trigger functions (FUNCTION_GRANTS lists them with no grantee); the timeline trigger is a definer handed to fn_admissions_history in 20261222130310; the public catalog readers are definers owned by the NOLOGIN fn_admissions_catalog, executable by app_api only (D3)

-- ---------------------------------------------------------------------------
-- Catalog entry rules (runs as the writing role, app_api)
-- ---------------------------------------------------------------------------

CREATE FUNCTION admissions.check_catalog_entry_change() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_me uuid := app.person_id();
BEGIN
  IF CURRENT_USER = (SELECT pg_catalog.pg_get_userbyid(c.relowner)
                         FROM pg_catalog.pg_class c WHERE c.oid = TG_RELID) THEN
    RETURN NEW;
  END IF;
  IF v_me IS NULL THEN
    RAISE EXCEPTION 'admissions.permission_denied: a signed-in person is required'
      USING ERRCODE = '42501';
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'draft' OR NEW.program_authorization_id IS NOT NULL
       OR NEW.published_by IS NOT NULL OR NEW.published_at IS NOT NULL
       OR NEW.withdrawn_by IS NOT NULL OR NEW.withdrawn_at IS NOT NULL
       OR NEW.withdrawal_reason_code IS NOT NULL THEN
      RAISE EXCEPTION 'admissions.catalog_entry_start: an entry starts as a draft'
        USING ERRCODE = '23514';
    END IF;
    NEW.created_by := v_me;
    NEW.created_at := pg_catalog.now();
    NEW.updated_at := pg_catalog.now();
    NEW.row_version := 1;
    RETURN NEW;
  END IF;

  IF NEW.program_version_id IS DISTINCT FROM OLD.program_version_id
     OR NEW.intake_id IS DISTINCT FROM OLD.intake_id
     OR NEW.country_code IS DISTINCT FROM OLD.country_code
     OR NEW.delivery_mode IS DISTINCT FROM OLD.delivery_mode
     OR NEW.created_by IS DISTINCT FROM OLD.created_by
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'admissions.catalog_entry_fixed: the program, intake, market and creator never change'
      USING ERRCODE = '23514';
  END IF;
  IF OLD.status = 'withdrawn' THEN
    RAISE EXCEPTION 'admissions.catalog_entry_final: a withdrawn entry never changes'
      USING ERRCODE = '23514';
  END IF;
  IF (NEW.published_from IS DISTINCT FROM OLD.published_from
      OR NEW.published_to IS DISTINCT FROM OLD.published_to)
     AND (OLD.status <> 'draft' OR NEW.status <> 'draft') THEN
    RAISE EXCEPTION 'admissions.catalog_entry_not_editable: only a draft changes; withdraw it and publish a new entry'
      USING ERRCODE = '23514';
  END IF;

  IF NEW.status = OLD.status THEN
    IF NEW.program_authorization_id IS DISTINCT FROM OLD.program_authorization_id
       OR NEW.withdrawal_reason_code IS DISTINCT FROM OLD.withdrawal_reason_code
       OR NEW.published_by IS DISTINCT FROM OLD.published_by
       OR NEW.published_at IS DISTINCT FROM OLD.published_at
       OR NEW.withdrawn_by IS DISTINCT FROM OLD.withdrawn_by
       OR NEW.withdrawn_at IS DISTINCT FROM OLD.withdrawn_at THEN
      RAISE EXCEPTION 'admissions.catalog_entry_transition_invalid: publication fields change only with the status'
        USING ERRCODE = '23514';
    END IF;
  ELSIF OLD.status = 'draft' AND NEW.status = 'published' THEN
    -- Maker-checker (four eyes, OPS-10): what the public sees is approved by
    -- someone other than the person who drafted it.
    IF v_me = OLD.created_by THEN
      RAISE EXCEPTION 'admissions.catalog_entry_self_publish: the drafter of an entry never publishes it'
        USING ERRCODE = '42501';
    END IF;
    -- The API publishes only after the enrollment gate allowed the sale and
    -- names the authorization it returned (REG-02, HEF-01). The database
    -- cannot read compliance (D9), so it checks only that one is named; the
    -- public catalog asks the gate again and shows recognition text only
    -- while the gate's authorization is this one.
    IF NEW.program_authorization_id IS NULL THEN
      RAISE EXCEPTION 'admissions.catalog_entry_not_allowed: publishing needs the authorization the gate allowed'
        USING ERRCODE = '23514';
    END IF;
    IF NEW.published_to IS NOT NULL AND NEW.published_to <= pg_catalog.now() THEN
      RAISE EXCEPTION 'admissions.catalog_entry_expired: the publication window has ended'
        USING ERRCODE = '23514';
    END IF;
    IF NEW.withdrawal_reason_code IS NOT NULL OR NEW.withdrawn_by IS NOT NULL
       OR NEW.withdrawn_at IS NOT NULL THEN
      RAISE EXCEPTION 'admissions.catalog_entry_transition_invalid: a published entry is not withdrawn'
        USING ERRCODE = '23514';
    END IF;
    NEW.published_by := v_me;
    NEW.published_at := pg_catalog.now();
  ELSIF OLD.status IN ('draft', 'published') AND NEW.status = 'withdrawn' THEN
    IF NEW.withdrawal_reason_code IS NULL THEN
      RAISE EXCEPTION 'admissions.catalog_entry_reason_required: a withdrawal names its reason'
        USING ERRCODE = '23514';
    END IF;
    IF NEW.program_authorization_id IS DISTINCT FROM OLD.program_authorization_id
       OR NEW.published_by IS DISTINCT FROM OLD.published_by
       OR NEW.published_at IS DISTINCT FROM OLD.published_at THEN
      RAISE EXCEPTION 'admissions.catalog_entry_transition_invalid: a withdrawal keeps the publication record'
        USING ERRCODE = '23514';
    END IF;
    NEW.withdrawn_by := v_me;
    NEW.withdrawn_at := pg_catalog.now();
  ELSE
    RAISE EXCEPTION 'admissions.catalog_entry_transition_invalid: % to % is not a step', OLD.status, NEW.status
      USING ERRCODE = '23514';
  END IF;
  NEW.updated_at := pg_catalog.now();
  NEW.row_version := OLD.row_version + 1;
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION admissions.check_catalog_entry_change() IS
  'BEFORE trigger: catalog entry status steps, immutability after publication and actor columns (task 22).';
REVOKE ALL ON FUNCTION admissions.check_catalog_entry_change() FROM PUBLIC;

-- Writes the timeline row of each status change, as fn_admissions_history
-- (the only role that inserts into admissions.status_history), with the
-- person in the transaction context as the actor.
CREATE FUNCTION admissions.record_catalog_entry_status() RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_me uuid := app.person_id();
BEGIN
  IF TG_TABLE_SCHEMA <> 'admissions' OR TG_TABLE_NAME <> 'catalog_entries' OR v_me IS NULL THEN
    RETURN NULL;
  END IF;
  INSERT INTO admissions.status_history (tenant_id, entity_type, entity_id, from_status,
                                         to_status, reason_code, actor_type, actor_id)
  VALUES (NEW.tenant_id, 'admissions.catalog_entry', NEW.id,
          CASE WHEN TG_OP = 'UPDATE' THEN OLD.status END, NEW.status,
          CASE WHEN NEW.status = 'withdrawn' THEN NEW.withdrawal_reason_code END,
          'person', v_me);
  RETURN NULL;
END
$fn$;
COMMENT ON FUNCTION admissions.record_catalog_entry_status() IS
  'AFTER trigger: a catalog entry status change joins admissions.status_history (D8).';
REVOKE ALL ON FUNCTION admissions.record_catalog_entry_status() FROM PUBLIC;

-- ---------------------------------------------------------------------------
-- The public catalog readers (owner fn_admissions_catalog)
-- ---------------------------------------------------------------------------

-- One keyset page of the entries published now, in id order, optionally for
-- one market country. No actor columns; the authorization id is for the
-- API's own comparison with the gate and is never returned to the public.
-- The clock is the database's: the caller cannot ask about another time.
CREATE FUNCTION admissions.published_catalog_entries(p_country text, p_after uuid, p_limit integer)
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
  RETURN QUERY
    SELECT e.id, e.tenant_id, e.program_version_id, e.intake_id, e.country_code, e.delivery_mode,
           e.program_authorization_id, e.published_from, e.published_to
      FROM admissions.catalog_entries e
     WHERE e.status = 'published'
       AND e.published_from <= pg_catalog.now()
       AND (e.published_to IS NULL OR e.published_to > pg_catalog.now())
       AND (p_country IS NULL OR e.country_code = p_country)
       AND (p_after IS NULL OR e.id > p_after)
     ORDER BY e.id
     LIMIT p_limit;
END
$fn$;
COMMENT ON FUNCTION admissions.published_catalog_entries(text, uuid, integer) IS
  'Public catalog: a keyset page of the entries published now (CMS-ADM-01; task 22).';

-- One entry, only while it is published now.
CREATE FUNCTION admissions.published_catalog_entry(p_id uuid)
  RETURNS TABLE (id uuid, tenant_id uuid, program_version_id uuid, intake_id uuid,
                 country_code text, delivery_mode text, program_authorization_id uuid,
                 published_from timestamptz, published_to timestamptz)
  LANGUAGE plpgsql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  RETURN QUERY
    SELECT e.id, e.tenant_id, e.program_version_id, e.intake_id, e.country_code, e.delivery_mode,
           e.program_authorization_id, e.published_from, e.published_to
      FROM admissions.catalog_entries e
     WHERE e.id = p_id
       AND e.status = 'published'
       AND e.published_from <= pg_catalog.now()
       AND (e.published_to IS NULL OR e.published_to > pg_catalog.now());
END
$fn$;
COMMENT ON FUNCTION admissions.published_catalog_entry(uuid) IS
  'Public catalog: one entry while it is published now (CMS-ADM-01; task 22).';

REVOKE ALL ON FUNCTION admissions.published_catalog_entries(text, uuid, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION admissions.published_catalog_entry(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION admissions.published_catalog_entries(text, uuid, integer) TO app_api;
GRANT EXECUTE ON FUNCTION admissions.published_catalog_entry(uuid) TO app_api;

-- Hand-overs. ALTER ... OWNER TO needs CREATE on the schema for the new
-- owner; granted only for the hand-over and revoked right after.
GRANT CREATE ON SCHEMA admissions TO fn_admissions_catalog;
ALTER FUNCTION admissions.published_catalog_entries(text, uuid, integer) OWNER TO fn_admissions_catalog;
ALTER FUNCTION admissions.published_catalog_entry(uuid) OWNER TO fn_admissions_catalog;
REVOKE CREATE ON SCHEMA admissions FROM fn_admissions_catalog;
