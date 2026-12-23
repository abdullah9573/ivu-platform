-- Teach-out funding is checked by HQ finance, not the franchise director
-- (owner decision 2026-12-23 "A"; SRS HEF-12, FINF-01; milestone Decisions
-- 37; Milestone 1 task 21; decision log 2026-12-23).
--
-- franchise.check_funding_check() (20261223100200) let every HQ holder of
-- `franchise.lifecycle.activate` both submit and check funding evidence,
-- with only "the checker is never the submitter" between them. It is
-- replaced so that a decision (any UPDATE by a signed-in writer) needs the
-- new `franchise.funding.check` on the franchise instead, which the role
-- catalog gives to hq_finance_approver only (approval
-- m1-21-funding-check-finance), through the code-only definer
-- core.caller_holds_funding_check_permission() (20261223200000). Submission
-- keeps the onboarding writer's rules. Every other rule of the function is
-- unchanged. CREATE OR REPLACE keeps the owner, the REVOKE from PUBLIC and
-- the trigger of 20261223100300.

CREATE OR REPLACE FUNCTION franchise.check_funding_check() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_me uuid := app.person_id();
  v_plan_status text;
BEGIN
  -- Submitting stays with the HQ holders of `franchise.lifecycle.activate`
  -- (the onboarding route's code); checking is HQ finance's
  -- `franchise.funding.check` (owner decision 2026-12-23). The two codes
  -- sit in conflicting roles (franchise_director, hq_finance_approver), and
  -- the checker is never the submitter (below), so four eyes hold twice.
  IF TG_OP = 'INSERT' THEN
    IF NOT franchise.onboarding_writer(TG_RELID, NEW.tenant_id) THEN
      RETURN NEW;
    END IF;
  ELSE
    IF NOT franchise.agreement_writer(TG_RELID, NEW.tenant_id) THEN
      RETURN NEW;
    END IF;
    IF NOT core.caller_holds_funding_check_permission(NEW.tenant_id) THEN
      RAISE EXCEPTION 'franchise.permission_denied: the caller may not check teach-out funding'
        USING ERRCODE = '42501';
    END IF;
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'submitted' OR NEW.submitted_by IS DISTINCT FROM v_me
       OR NEW.row_version <> 1 OR NEW.checked_by IS NOT NULL THEN
      RAISE EXCEPTION 'franchise.funding_check_start: a funding check starts submitted by the caller'
        USING ERRCODE = '23514';
    END IF;
    SELECT p.status INTO v_plan_status FROM franchise.teach_out_plans p
     WHERE p.tenant_id = NEW.tenant_id AND p.id = NEW.plan_id;
    IF v_plan_status IS NULL OR v_plan_status NOT IN ('draft', 'approved', 'active') THEN
      RAISE EXCEPTION 'franchise.teach_out_plan_closed: funding is evidenced for an open plan'
        USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.plan_id IS DISTINCT FROM OLD.plan_id OR NEW.reason IS DISTINCT FROM OLD.reason
     OR NEW.recheck_id IS DISTINCT FROM OLD.recheck_id
     OR NEW.instrument IS DISTINCT FROM OLD.instrument
     OR NEW.currency IS DISTINCT FROM OLD.currency
     OR NEW.amount_minor IS DISTINCT FROM OLD.amount_minor
     OR NEW.term_cost_minor IS DISTINCT FROM OLD.term_cost_minor
     OR NEW.delivery_cost_6m_minor IS DISTINCT FROM OLD.delivery_cost_6m_minor
     OR NEW.evidence_file_id IS DISTINCT FROM OLD.evidence_file_id
     OR NEW.enrolled_count IS DISTINCT FROM OLD.enrolled_count
     OR NEW.submitted_by IS DISTINCT FROM OLD.submitted_by
     OR NEW.submitted_at IS DISTINCT FROM OLD.submitted_at THEN
    RAISE EXCEPTION 'franchise.funding_check_fixed: what was submitted never changes'
      USING ERRCODE = '23514';
  END IF;
  IF OLD.status <> 'submitted' THEN
    RAISE EXCEPTION 'franchise.funding_check_decided: a decided funding check never changes'
      USING ERRCODE = '23514';
  END IF;
  IF NEW.status = 'submitted' THEN
    RETURN NEW;
  END IF;
  -- A check decides the funding of its own plan only while that plan is
  -- open (domain review): a closed plan's evidence funds nothing.
  IF NOT EXISTS (SELECT 1 FROM franchise.teach_out_plans p
                  WHERE p.tenant_id = NEW.tenant_id AND p.id = NEW.plan_id
                    AND p.status IN ('draft', 'approved', 'active')) THEN
    RAISE EXCEPTION 'franchise.teach_out_plan_closed: the plan of this funding check is closed'
      USING ERRCODE = '23514';
  END IF;
  IF NEW.checked_by IS DISTINCT FROM v_me OR NEW.checked_at IS NULL THEN
    RAISE EXCEPTION 'franchise.permission_denied: the caller checks'
      USING ERRCODE = '42501';
  END IF;
  -- Four eyes (Decisions 37): the HQ checker is never the submitter.
  IF v_me = OLD.submitted_by THEN
    RAISE EXCEPTION 'franchise.approver_is_preparer: the submitter does not check the funding'
      USING ERRCODE = '42501';
  END IF;
  -- The outcome follows from the amounts once the evidence is confirmed
  -- (required_minor, a generated column, is not computed yet in a BEFORE
  -- trigger, so the requirement is computed here).
  IF NEW.status IN ('sufficient', 'shortfall')
     AND NEW.status IS DISTINCT FROM (CASE WHEN NEW.amount_minor
                                               >= GREATEST(NEW.term_cost_minor,
                                                           NEW.delivery_cost_6m_minor)
                                           THEN 'sufficient' ELSE 'shortfall' END) THEN
    RAISE EXCEPTION 'franchise.funding_outcome_invalid: the outcome follows from the amounts'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION franchise.check_funding_check() IS
  'Row trigger before writes: an HQ holder of franchise.lifecycle.activate submits funding evidence; another HQ person holding franchise.funding.check (HQ finance) checks it (HEF-12, Decisions 37, owner decision 2026-12-23).';
