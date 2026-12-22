-- The franchise lifecycle's preconditions and the suspension-review alert
-- read (Milestone 1 task 21; SRS FMS-05, FMS-06, FMS-07, FMS-08, HEF-12;
-- milestone Decisions 9, 12, 18 and 37; owner decision on PR #47 (e);
-- decision log 2026-12-22).
--
-- core.set_tenant_status() and core.approve_tenant_status_change() (task
-- 15) are not replaced. A row trigger on core.tenant_status_changes refuses,
-- for every writer acting for a signed-in person (the lifecycle functions
-- require one):
--
-- * `approved -> contracted` without a current signed agreement (FMS-06);
-- * an activation (`onboarding -> active`) request, and its approval by the
--   second person, while any franchise precondition is missing (FMS-05 to
--   FMS-07, HEF-12), when the requester checked funding evidence or
--   approved a plan, or when the approver prepared part of the onboarding
--   (four eyes);
-- * a reinstatement (`suspended -> active`), requested or approved, without
--   a current signed agreement and an approved, funded teach-out plan
--   (owner answer on PR #92).
--
-- The preconditions are read by franchise.lifecycle_blockers(), a definer
-- of the franchise module owned by fn_franchise_onboarding (02 D3 "source
-- reads across schemas inside definer functions": a lifecycle function
-- checks its source; the read answers codes only). The country's launch
-- approval (REG-01) is checked by the API before each step and by the
-- enrollment gate on every sale (D9).
--
-- core.overdue_suspension_reviews() lists suspensions whose review by a
-- second HQ approver is still pending after a given time, for the worker's
-- alert (owner decision on PR #47 (e): 3 days). Ids only.
--
-- migration-safety: allow GRANT, SECURITY_DEFINER, OWNER_TO, AUDIT_SCHEMA -- reason: no audit statement; the check reads the trigger's `UPDATE OF state` clause in a file that sets a search_path as an unqualified write target; a read-only definer owned by the NOLOGIN fn_core_tenancy, executable only by app_worker as FUNCTION_GRANTS lists; fn_core_tenancy may use the franchise schema to call the readiness read inside the lifecycle trigger

CREATE FUNCTION core.check_lifecycle_preconditions() RETURNS trigger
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
  -- The lifecycle functions always act for a signed-in person; a write
  -- without one is the function owner's own (a reviewed runbook or repair),
  -- like the table owner's.
  IF app.person_id() IS NULL THEN
    RETURN NEW;
  END IF;
  -- A request (pending or applied at once) and the approval that applies it.
  IF NOT (NEW.state IN ('pending', 'applied')
          AND (TG_OP = 'INSERT' OR OLD.state IS DISTINCT FROM NEW.state)) THEN
    RETURN NEW;
  END IF;
  IF NOT ((NEW.from_status = 'approved' AND NEW.to_status = 'contracted')
          OR (NEW.from_status IN ('onboarding', 'suspended') AND NEW.to_status = 'active')) THEN
    RETURN NEW;
  END IF;
  v_blockers := franchise.lifecycle_blockers(NEW.tenant_id,
                                             CASE WHEN NEW.from_status = 'suspended' THEN 'reinstate'
                                                  ELSE NEW.to_status END,
                                             NEW.requested_by,
                                             CASE WHEN TG_OP = 'UPDATE' THEN NEW.decided_by END);
  IF pg_catalog.cardinality(v_blockers) > 0 THEN
    RAISE EXCEPTION '%: a precondition of the lifecycle step is missing', v_blockers[1]
      USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION core.check_lifecycle_preconditions() IS
  'Row trigger: contracting needs a signed agreement; activation needs every franchise precondition and four eyes (task 21).';
REVOKE ALL ON FUNCTION core.check_lifecycle_preconditions() FROM PUBLIC;

-- BEFORE triggers run in name order; this one sees the row the lifecycle
-- function is about to write.
CREATE TRIGGER check_lifecycle_preconditions
  BEFORE INSERT OR UPDATE OF state ON core.tenant_status_changes
  FOR EACH ROW EXECUTE FUNCTION core.check_lifecycle_preconditions();

-- The lifecycle functions run the trigger as fn_core_tenancy.
GRANT USAGE ON SCHEMA franchise TO fn_core_tenancy;

-- Suspensions applied before now - p_after whose review is still pending.
CREATE FUNCTION core.overdue_suspension_reviews(p_after interval)
  RETURNS TABLE (tenant_id uuid, change_id uuid)
  LANGUAGE plpgsql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF p_after IS NULL OR p_after < interval '1 hour' THEN
    RAISE EXCEPTION 'core.interval_invalid: the review period is at least one hour'
      USING ERRCODE = '22023';
  END IF;
  RETURN QUERY
  SELECT c.tenant_id, c.id
    FROM core.tenant_status_changes c
   WHERE c.approval = 'single_reviewed' AND c.state = 'applied' AND c.review_state = 'pending'
     AND c.applied_at <= pg_catalog.now() - p_after
   ORDER BY c.applied_at
   LIMIT 100;
END
$fn$;
COMMENT ON FUNCTION core.overdue_suspension_reviews(interval) IS
  'Suspensions still waiting for their second-person review after the period (Decision 12, PR #47 (e)).';

REVOKE ALL ON FUNCTION core.overdue_suspension_reviews(interval) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION core.overdue_suspension_reviews(interval) TO app_worker;

-- Ownership last: the ACL moves with it.
GRANT CREATE ON SCHEMA core TO fn_core_tenancy;
ALTER FUNCTION core.overdue_suspension_reviews(interval) OWNER TO fn_core_tenancy;
REVOKE CREATE ON SCHEMA core FROM fn_core_tenancy;
