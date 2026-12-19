-- Shared trigger functions for the per-module outbox and status-history
-- tables (database design D8, D12, D13; data model 2.18, 2.19.6; threat model
-- OBX-1, OBX-2, TOP-8; Milestone 0 task 10). Every module's outbox uses the
-- same guard, so they live in the shared `app` schema. Trigger functions run
-- without an EXECUTE check, so nobody gets EXECUTE on them.

-- D8: append-only tables (outbox, status_history) refuse UPDATE, DELETE and
-- TRUNCATE for everyone, the table owner and migrations included. An outbox
-- partition is removed whole, only by the reviewed partition job (D10).
CREATE FUNCTION app.refuse_append_only_change() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  RAISE EXCEPTION 'table %.% is append-only: % is not allowed', TG_TABLE_SCHEMA, TG_TABLE_NAME, TG_OP
    USING ERRCODE = 'insufficient_privilege';
END
$fn$;
COMMENT ON FUNCTION app.refuse_append_only_change() IS
  'Trigger for append-only tables (D8): refuses row changes and truncation for every role.';
REVOKE ALL ON FUNCTION app.refuse_append_only_change() FROM PUBLIC;

-- Insert-time guard of every outbox (data model 2.19.6: the audit rule
-- applies to every outbox). App roles cannot name id or writer_xid at all
-- (column grants); this backstop holds for any role with wider rights. It
-- checks and never overwrites, because a BEFORE row trigger may not move a
-- row to another partition.
--
-- Thin events only (D13, OBX-2): the payload is a flat JSON object of at most
-- 32 keys; each key is a lower-case code and each value is a code or UUID
-- string (no spaces, no '@'), an integer, a boolean or null. Email addresses
-- and free text cannot be stored; a single word or a number (a phone or ID
-- number) still can, so the real control is the reviewed registry of event
-- types and keys (OUTBOX_EVENT_SCHEMAS, review N-1). Messages are fixed codes
-- and never echo a key or a value.
CREATE FUNCTION app.outbox_insert_guard() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  entry record;
  keys integer := 0;
BEGIN
  IF NEW.writer_xid IS DISTINCT FROM pg_catalog.pg_current_xact_id() THEN
    RAISE EXCEPTION 'outbox.writer_xid_forged: writer_xid must be the current transaction'
      USING ERRCODE = 'check_violation';
  END IF;
  IF pg_catalog.uuid_extract_version(NEW.id) IS DISTINCT FROM 7 THEN
    RAISE EXCEPTION 'outbox.event_id_not_uuidv7: event id must be a UUIDv7'
      USING ERRCODE = 'check_violation';
  END IF;
  IF (pg_catalog.abs(EXTRACT(EPOCH FROM
        pg_catalog.uuid_extract_timestamp(NEW.id) - pg_catalog.clock_timestamp())) > 5)
     IS NOT FALSE THEN
    RAISE EXCEPTION 'outbox.event_id_time: event id time is out of range'
      USING ERRCODE = 'check_violation';
  END IF;
  IF pg_catalog.jsonb_typeof(NEW.payload) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'outbox.payload_not_object: the payload must be a JSON object'
      USING ERRCODE = 'check_violation';
  END IF;
  FOR entry IN SELECT e.key, e.value FROM pg_catalog.jsonb_each(NEW.payload) AS e LOOP
    keys := keys + 1;
    IF keys > 32 OR entry.key !~ '^[a-z][a-z0-9_]{0,62}$' THEN
      RAISE EXCEPTION 'outbox.payload_key_invalid: payload keys are at most 32 lower-case codes'
        USING ERRCODE = 'check_violation';
    END IF;
    CASE pg_catalog.jsonb_typeof(entry.value)
      WHEN 'string' THEN
        IF (entry.value #>> '{}') !~ '^[A-Za-z0-9_.:+/-]{0,128}$' THEN
          RAISE EXCEPTION 'outbox.payload_value_invalid: payload values are IDs and codes only'
            USING ERRCODE = 'check_violation';
        END IF;
      WHEN 'number' THEN
        IF (entry.value #>> '{}') !~ '^-?(0|[1-9][0-9]{0,15})$' THEN
          RAISE EXCEPTION 'outbox.payload_value_invalid: payload values are IDs and codes only'
            USING ERRCODE = 'check_violation';
        END IF;
      WHEN 'boolean', 'null' THEN
        NULL;
      ELSE
        RAISE EXCEPTION 'outbox.payload_value_invalid: payload values are IDs and codes only'
          USING ERRCODE = 'check_violation';
    END CASE;
  END LOOP;
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION app.outbox_insert_guard() IS
  'BEFORE INSERT trigger of every outbox (D12, D13): defaults-only id and writer_xid, thin payloads.';
REVOKE ALL ON FUNCTION app.outbox_insert_guard() FROM PUBLIC;
