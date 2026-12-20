-- Approved reference rows never change (database design D2, D23; data model
-- 2.5 "versions are immutable once approved"; Milestone 1 task 1, Q-13).
--
-- Kind R rows arrive only from reviewed files through app_refdata_sync. The
-- sync tool refuses a change to an approved row before it writes; this
-- trigger is the wall behind it, for every writer (the sync, a migration, a
-- superuser session without session_replication_role): a row is never
-- deleted, and an update may change only the columns named in the trigger's
-- arguments, each with an optional rule:
--
--   <column>          may change freely (a label, a description)
--   <column>:once     may be set once, from NULL to a value (an end date)
--   <column>:retire   may only become 'retired' (a version's status)
--
-- The same function, as a BEFORE TRUNCATE statement trigger, refuses a
-- TRUNCATE (no role has the grant, but the table owner could).
--
-- A correction is a new version with a new id, never an edit. updated_at is
-- ignored when comparing; an update that changes only updated_at is a no-op
-- and is refused (refdata.no_op_update).

-- migration-safety: allow AUDIT_SCHEMA -- reason: the text gate reads `BEFORE TRUNCATE ON`, `TG_OP IN ('DELETE', 'TRUNCATE')` and the trigger functions' `SELECT ... INTO` as unqualified DML or TRUNCATE in a file whose functions set search_path; every table is schema-qualified and nothing touches the audit schema
CREATE FUNCTION app.refuse_refdata_change() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_old jsonb;
  v_new jsonb;
  v_column text;
  v_rule text;
  v_table text := TG_TABLE_SCHEMA || '.' || TG_TABLE_NAME;
BEGIN
  -- TRUNCATE comes from the statement-level trigger (fix round 1, N6).
  IF TG_OP IN ('DELETE', 'TRUNCATE') THEN
    RAISE EXCEPTION 'refdata.row_never_deleted: % rows are retired or ended, never deleted', v_table
      USING ERRCODE = 'check_violation';
  END IF;
  v_old := pg_catalog.to_jsonb(OLD) - 'updated_at';
  v_new := pg_catalog.to_jsonb(NEW) - 'updated_at';
  -- A no-op update is refused too: it would still make the row look
  -- written by this transaction (its xmin), which the child-row wall must
  -- never trust (fix round 2, P-xmin).
  IF v_old = v_new THEN
    RAISE EXCEPTION 'refdata.no_op_update: % rows change only through a real change', v_table
      USING ERRCODE = 'check_violation';
  END IF;
  FOR i IN 0 .. TG_NARGS - 1 LOOP
    v_column := pg_catalog.split_part(TG_ARGV[i], ':', 1);
    v_rule := pg_catalog.split_part(TG_ARGV[i], ':', 2);
    IF (v_old -> v_column) IS DISTINCT FROM (v_new -> v_column) THEN
      IF v_rule = 'once' AND (v_old -> v_column) <> 'null'::jsonb THEN
        RAISE EXCEPTION 'refdata.set_once: %.% is set once and never changed', v_table, v_column
          USING ERRCODE = 'check_violation';
      ELSIF v_rule = 'retire' AND (v_new ->> v_column) IS DISTINCT FROM 'retired' THEN
        RAISE EXCEPTION 'refdata.retire_only: %.% may only become retired', v_table, v_column
          USING ERRCODE = 'check_violation';
      END IF;
    END IF;
    v_old := v_old - v_column;
    v_new := v_new - v_column;
  END LOOP;
  IF v_old IS DISTINCT FROM v_new THEN
    RAISE EXCEPTION 'refdata.approved_row_immutable: an approved % row never changes; add a new version', v_table
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION app.refuse_refdata_change() IS
  'Kind R rows are never deleted; updates only to the columns named in the trigger arguments (D2, D23, task 1).';
-- A trigger function: triggers run it without an EXECUTE check.
REVOKE ALL ON FUNCTION app.refuse_refdata_change() FROM PUBLIC;

