-- Removal of published core.outbox partitions (database design D10, D13;
-- Milestone 0 task 10). A post-deploy file: these functions DROP partitions
-- when run, and only post-deploy migrations may hold destructive statements
-- (D20). Creating them drops nothing; the owner's maintenance run does.

-- D10 drop rule for an outbox: a partition is dropped only when it is older
-- than p_keep (at least 1 day) AND every registered relay cursor is past its
-- last row. With no relay registered, only empty partitions are dropped.
--
-- Locks wait only briefly (reviews S2, R2-D3): dropping a partition needs
-- ACCESS EXCLUSIVE on the parent, and a long wait would queue every outbox
-- insert behind it, so each lock waits at most 200 ms (the function's
-- lock_timeout) and is tried 3 times. A partition whose locks stay busy is
-- skipped (kept, fail closed) and counted, and so is every later candidate
-- of the same call without trying (the parent is busy; a call waits at most
-- about 600 ms), so the runner can report them and
-- the worker's outbox-partitions check alerts when old partitions pile up.
-- Once locked, no transaction can still be writing to it, so a row that
-- commits late is seen by the check and keeps the partition. At most
-- p_limit partitions go per call; the runners call it once per transaction
-- (p_limit 1) so the parent lock is held only for one drop. Runs as the
-- owner (DROP needs ownership); app roles cannot execute it.
CREATE FUNCTION core.drop_published_outbox_partitions(p_keep interval, p_limit integer)
  RETURNS TABLE (dropped integer, skipped integer)
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
  SET lock_timeout = '200ms'
AS $fn$
DECLARE
  part record;
  upper_id uuid;
  upper_time timestamptz;
  pending boolean;
  attempt integer;
  locked boolean;
  busy boolean := false;
BEGIN
  dropped := 0;
  skipped := 0;
  IF p_keep IS NULL OR p_keep < interval '1 day' THEN
    RAISE EXCEPTION 'outbox.keep_too_short: keep outbox partitions for at least 1 day'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 100 THEN
    RAISE EXCEPTION 'outbox.drop_limit: drop 1 to 100 partitions per call'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  FOR part IN
    SELECT i.inhrelid::regclass AS child,
           pg_catalog.pg_get_expr(c.relpartbound, c.oid) AS bound
      FROM pg_catalog.pg_inherits i
      JOIN pg_catalog.pg_class c ON c.oid = i.inhrelid
     WHERE i.inhparent = 'core.outbox'::regclass
     ORDER BY 1
  LOOP
    EXIT WHEN dropped >= p_limit;
    upper_id := pg_catalog.substring(part.bound, 'TO \(''([0-9a-f-]{36})''\)')::uuid;
    -- pg_partman's bounds are not version-7 UUIDs (uuid_extract_timestamp
    -- returns NULL for them), so the time is read from the first 48 bits.
    upper_time := pg_catalog.to_timestamp(
      ('x' || pg_catalog.substr(pg_catalog.replace(upper_id::text, '-', ''), 1, 12))::bit(48)::bigint
      / 1000.0);
    -- Fail closed: a bound that cannot be read keeps its partition.
    CONTINUE WHEN (upper_time <= pg_catalog.now() - p_keep) IS NOT TRUE;
    IF busy THEN
      skipped := skipped + 1;
      CONTINUE;
    END IF;
    locked := false;
    FOR attempt IN 1..3 LOOP
      BEGIN
        LOCK TABLE core.outbox IN ACCESS EXCLUSIVE MODE;
        EXECUTE pg_catalog.format('LOCK TABLE %s IN ACCESS EXCLUSIVE MODE', part.child);
        locked := true;
        EXECUTE pg_catalog.format(
          'SELECT EXISTS (SELECT 1 FROM %s o
                           WHERE NOT EXISTS (SELECT 1 FROM core.outbox_relay_state)
                              OR EXISTS (SELECT 1 FROM core.outbox_relay_state s
                                          WHERE (o.writer_xid, o.id) > (s.last_xid, s.last_id)))',
          part.child) INTO pending;
        IF NOT pending THEN
          EXECUTE pg_catalog.format('DROP TABLE %s', part.child);
          dropped := dropped + 1;
        END IF;
        EXIT;
      EXCEPTION WHEN lock_not_available THEN
        -- Busy: release (the block rolls back) and try again.
        NULL;
      END;
    END LOOP;
    IF NOT locked THEN
      skipped := skipped + 1;
      busy := true;
    END IF;
  END LOOP;
  RETURN NEXT;
END
$fn$;
COMMENT ON FUNCTION core.drop_published_outbox_partitions(interval, integer) IS
  'Drops up to p_limit core.outbox partitions older than p_keep whose rows every relay has published (D10); counts partitions skipped on busy locks.';
REVOKE ALL ON FUNCTION core.drop_published_outbox_partitions(interval, integer) FROM PUBLIC;

-- The owner's maintenance of the outbox (pg_cron as the owner in AWS,
-- `db:maintain` and `db:migrate` locally): partitions ahead, TRUNCATE
-- guards, then at most one removal. The runners then call
-- core.drop_published_outbox_partitions(p_keep, 1) once per transaction
-- until nothing more goes.
CREATE FUNCTION core.maintain_outbox(p_keep interval)
  RETURNS TABLE (dropped integer, skipped integer)
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  PERFORM partman.run_maintenance(p_parent_table := 'core.outbox');
  PERFORM core.add_outbox_truncate_guards();
  RETURN QUERY SELECT d.dropped, d.skipped FROM core.drop_published_outbox_partitions(p_keep, 1) d;
END
$fn$;
COMMENT ON FUNCTION core.maintain_outbox(interval) IS
  'Owner-run outbox maintenance (D10): make partitions ahead, guard them, drop at most one published partition.';
REVOKE ALL ON FUNCTION core.maintain_outbox(interval) FROM PUBLIC;
