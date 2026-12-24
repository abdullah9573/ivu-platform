-- A franchise exits only once its exit case is done (Milestone 1 task 51,
-- go-live gate (e); SRS FMS-10, REG-06; milestone Decisions 9; decision log
-- 2026-12-24).
--
-- `terminated -> exited` and `expired -> exited` are two-person steps of
-- task 15 (core.set_tenant_status() and core.approve_tenant_status_change(),
-- not replaced). A new row trigger on core.tenant_status_changes refuses the
-- request, and its approval by the second person, while
-- franchise.exit_blockers() (a definer of the franchise module owned by
-- fn_franchise_exit, migration 20261230500300; 02 D3 "source reads across
-- schemas inside definer functions": the lifecycle checks its source, the
-- read answers codes) lists anything: no exit case, the teach-out plan not
-- active, a franchise person with access, a student still linked, or a
-- refund of the franchise's book still in flight. The refusal names the
-- first code. Like the task 21 and task 50 triggers it runs as the
-- lifecycle functions' owner, fn_core_tenancy; writes without a signed-in
-- person and the table owner pass.
--
-- migration-safety: allow AUDIT_SCHEMA -- reason: no audit statement; the check reads the trigger's `UPDATE OF state` clause in a file that sets a search_path as an unqualified write target

CREATE FUNCTION core.check_exit_preconditions() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_blockers text[];
BEGIN
  IF CURRENT_USER = (SELECT pg_catalog.pg_get_userbyid(c.relowner)
                       FROM pg_catalog.pg_class c WHERE c.oid = TG_RELID) THEN
    RETURN NEW;
  END IF;
  IF app.person_id() IS NULL THEN
    RETURN NEW;
  END IF;
  IF NOT (NEW.state IN ('pending', 'applied')
          AND (TG_OP = 'INSERT' OR OLD.state IS DISTINCT FROM NEW.state)
          AND NEW.to_status = 'exited') THEN
    RETURN NEW;
  END IF;
  v_blockers := franchise.exit_blockers(NEW.tenant_id);
  IF pg_catalog.cardinality(v_blockers) > 0 THEN
    RAISE EXCEPTION '%: the franchise''s exit is not complete', v_blockers[1]
      USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION core.check_exit_preconditions() IS
  'Row trigger: a franchise moves to exited only once its exit case is done (FMS-10, REG-06, task 51).';
REVOKE ALL ON FUNCTION core.check_exit_preconditions() FROM PUBLIC;

CREATE TRIGGER check_exit_preconditions
  BEFORE INSERT OR UPDATE OF state ON core.tenant_status_changes
  FOR EACH ROW EXECUTE FUNCTION core.check_exit_preconditions();
