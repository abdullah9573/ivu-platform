-- A franchise expires only once its agreement has lapsed (Milestone 1 task
-- 50, go-live gate (e); SRS FMS-08 `expired`, FMS-10; decision log
-- 2026-12-24).
--
-- `active -> expired` and `suspended -> expired` are two-person steps of
-- task 15 (core.set_tenant_status() and core.approve_tenant_status_change(),
-- not replaced). A new row trigger on core.tenant_status_changes refuses the
-- request, and its approval by the second person, while the franchise's
-- current signed agreement version has not expired
-- (franchise.agreement_lapsed(), a definer of the franchise module owned by
-- fn_franchise_renewal; 02 D3 "source reads across schemas inside definer
-- functions": a lifecycle function checks its source; the read answers a
-- boolean). An agreement that is still running ends early only through
-- termination (tasks 51 and 52). Like the task 21 triggers it runs as the
-- lifecycle functions' owner, fn_core_tenancy; writes without a signed-in
-- person (the function owner's own) and the table owner pass. Expiry never
-- touches a student's access, record or learning (FMS-08, REG-06): it only
-- stops new recruitment and enrolment through core.tenant_lifecycle_refusal().
--
-- migration-safety: allow AUDIT_SCHEMA -- reason: no audit statement; the check reads the trigger's `UPDATE OF state` clause in a file that sets a search_path as an unqualified write target

CREATE FUNCTION core.check_expiry_preconditions() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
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
          AND NEW.to_status = 'expired') THEN
    RETURN NEW;
  END IF;
  IF NOT franchise.agreement_lapsed(NEW.tenant_id) THEN
    RAISE EXCEPTION 'franchise.agreement_not_lapsed: a franchise expires only once its agreement has lapsed'
      USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION core.check_expiry_preconditions() IS
  'Row trigger: a franchise moves to expired only once its current agreement version has expired (FMS-08, FMS-10, task 50).';
REVOKE ALL ON FUNCTION core.check_expiry_preconditions() FROM PUBLIC;

CREATE TRIGGER check_expiry_preconditions
  BEFORE INSERT OR UPDATE OF state ON core.tenant_status_changes
  FOR EACH ROW EXECUTE FUNCTION core.check_expiry_preconditions();
