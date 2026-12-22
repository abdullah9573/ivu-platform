-- The sis schema and the trigger and retention functions of the academic
-- structure (Milestone 1 task 22; data model 2.7, 2.18; database design D2
-- kind G, D8, D13; CMS-SIS-03). The functions set a search_path, so they
-- live in a file of their own (migration-safety rule on files that change
-- one); the tables and the triggers that run them are in 20261222130210.
-- PL/pgSQL bodies are checked when they first run, so the functions may come
-- before the tables they read.
--
-- The academic structure (calendars, typed sessions, key dates, intakes,
-- course offerings and sections) is HQ-owned and global (kind G: no personal
-- data, table grants, no RLS). Only HQ's registrar writes it, through the
-- API routes that check `sis.record.manage` on the HQ object; the guard
-- below is the wall behind them: every writer but the table owner must be a
-- signed-in person whose scope holds the HQ tenant, and the actor columns
-- and times come from the transaction context, never from the caller.
--
-- migration-safety: allow GRANT, SECURITY_DEFINER, OWNER_TO -- reason: REVOKE ALL ... FROM PUBLIC on the trigger functions (triggers run them without an EXECUTE check; FUNCTION_GRANTS lists them with no grantee); the idempotency purge is a definer owned by the NOLOGIN fn_sis_retention and executable only by app_worker (D3, data model 2.18)

CREATE SCHEMA sis;
COMMENT ON SCHEMA sis IS
  'Student information: academic structure (kind G) and, later, student records (S), HQ-owned.';

-- ---------------------------------------------------------------------------
-- Who writes, and the actor columns (every structure table)
-- ---------------------------------------------------------------------------

-- Runs as the writing role (app_api). The table owner (a reviewed migration
-- or a repair) passes; every other role is checked.
CREATE FUNCTION sis.guard_structure_write() RETURNS trigger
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
  -- HQ owns the academic structure (FMS-09, OPS-06): a franchise scope never
  -- holds the HQ tenant, so no franchise caller reaches past this line.
  IF v_me IS NULL OR NOT (app.hq_tenant_id() = ANY (app.tenant_ids())) THEN
    RAISE EXCEPTION 'sis.permission_denied: HQ staff write the academic structure'
      USING ERRCODE = '42501';
  END IF;
  IF TG_OP = 'INSERT' THEN
    NEW.created_by := v_me;
    NEW.created_at := pg_catalog.now();
    NEW.updated_by := v_me;
    NEW.updated_at := pg_catalog.now();
    NEW.row_version := 1;
    RETURN NEW;
  END IF;
  IF NEW.created_by IS DISTINCT FROM OLD.created_by
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'sis.row_fixed: who created a row and when never changes'
      USING ERRCODE = '23514';
  END IF;
  NEW.updated_by := v_me;
  NEW.updated_at := pg_catalog.now();
  NEW.row_version := OLD.row_version + 1;
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION sis.guard_structure_write() IS
  'BEFORE trigger: only HQ staff write the academic structure; actor columns from the context (task 22).';
REVOKE ALL ON FUNCTION sis.guard_structure_write() FROM PUBLIC;

-- ---------------------------------------------------------------------------
-- Row rules that need other rows (sessions, intakes, sections)
-- ---------------------------------------------------------------------------

-- Runs as the writing role. The rules the API also checks first, held here
-- for every writer but the owner: a time zone the database knows, a session
-- inside its parent, an intake deadline before its session ends, a section
-- language from ref.languages.
CREATE FUNCTION sis.check_structure_row() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_parent record;
  v_session record;
BEGIN
  IF CURRENT_USER = (SELECT pg_catalog.pg_get_userbyid(c.relowner)
                         FROM pg_catalog.pg_class c WHERE c.oid = TG_RELID) THEN
    RETURN NEW;
  END IF;
  CASE TG_TABLE_NAME
    WHEN 'academic_sessions' THEN
      IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_timezone_names z WHERE z.name = NEW.timezone) THEN
        RAISE EXCEPTION 'sis.timezone_unknown: unknown time zone' USING ERRCODE = '22023';
      END IF;
      IF NEW.parent_id IS NOT NULL THEN
        SELECT p.starts_on, p.ends_on INTO v_parent
          FROM sis.academic_sessions p
         WHERE p.calendar_id = NEW.calendar_id AND p.id = NEW.parent_id;
        IF NOT FOUND OR NEW.starts_on < v_parent.starts_on OR NEW.ends_on > v_parent.ends_on THEN
          RAISE EXCEPTION 'sis.session_outside_parent: a session lies inside its parent session'
            USING ERRCODE = '23514';
        END IF;
      END IF;
    WHEN 'intakes' THEN
      SELECT s.ends_on, s.timezone INTO v_session
        FROM sis.academic_sessions s WHERE s.id = NEW.session_id;
      -- The deadline is an instant (D7); the session ends at the end of its
      -- last civil day in its own time zone.
      IF NOT FOUND
         OR NEW.application_deadline
            >= ((v_session.ends_on + 1)::timestamp AT TIME ZONE v_session.timezone) THEN
        RAISE EXCEPTION 'sis.deadline_after_session: applications close before the session ends'
          USING ERRCODE = '23514';
      END IF;
    WHEN 'sections' THEN
      IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_timezone_names z WHERE z.name = NEW.timezone) THEN
        RAISE EXCEPTION 'sis.timezone_unknown: unknown time zone' USING ERRCODE = '22023';
      END IF;
      IF NOT EXISTS (SELECT 1 FROM ref.languages l WHERE l.code = NEW.language) THEN
        RAISE EXCEPTION 'sis.language_unknown: unknown language' USING ERRCODE = '22023';
      END IF;
    ELSE
      NULL;
  END CASE;
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION sis.check_structure_row() IS
  'BEFORE trigger: time zones, session nesting, intake deadlines and section languages (task 22).';
REVOKE ALL ON FUNCTION sis.check_structure_row() FROM PUBLIC;

-- ---------------------------------------------------------------------------
-- Retention of sis.idempotency_keys (D13; threat model OBX-6)
-- ---------------------------------------------------------------------------

-- Deletes at most p_limit expired keys, oldest first, and returns how many.
-- A cross-tenant system job like the core purge: it takes no tenant from
-- its caller and touches only rows past their retention, which hold IDs and
-- hashes only, so it writes no audit event (decision log 2026-12-19).
CREATE FUNCTION sis.purge_expired_idempotency_keys(p_limit integer) RETURNS integer
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  purged integer;
BEGIN
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 10000 THEN
    RAISE EXCEPTION 'idempotency.purge_limit: the batch size is 1 to 10000'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  DELETE FROM sis.idempotency_keys k
   WHERE (k.tenant_id, k.principal_id, k.key) IN (
           SELECT e.tenant_id, e.principal_id, e.key
             FROM sis.idempotency_keys e
            WHERE e.expires_at < pg_catalog.now()
            ORDER BY e.expires_at
            LIMIT p_limit);
  GET DIAGNOSTICS purged = ROW_COUNT;
  RETURN purged;
END
$fn$;
COMMENT ON FUNCTION sis.purge_expired_idempotency_keys(integer) IS
  'Retention purge of sis.idempotency_keys (OBX-6): deletes up to p_limit expired rows.';

-- Privileges first: the ACL moves with the ownership.
REVOKE ALL ON FUNCTION sis.purge_expired_idempotency_keys(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION sis.purge_expired_idempotency_keys(integer) TO app_worker;
-- ALTER ... OWNER TO needs CREATE on the schema for the new owner; granted
-- only for the hand-over and revoked right after.
GRANT CREATE ON SCHEMA sis TO fn_sis_retention;
ALTER FUNCTION sis.purge_expired_idempotency_keys(integer) OWNER TO fn_sis_retention;
REVOKE CREATE ON SCHEMA sis FROM fn_sis_retention;
