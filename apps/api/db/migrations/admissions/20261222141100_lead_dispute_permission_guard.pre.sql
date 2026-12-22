-- The dispute decision needs `admissions.lead_dispute.decide` in the
-- database too (Milestone 1 task 23, security review finding, defense in
-- depth; SRS OPS-02; database design D3 rule 4; decision log 2026-12-22).
--
-- admissions.decide_lead_dispute() (20261222120300) checks only that the
-- caller has the HQ tenant in scope; the route's guard checks the
-- permission. Any HQ-scoped caller on app_api (an HQ privacy officer or
-- franchise director, say) reaching the function directly could decide a
-- dispute and close a franchise's lead.
--
-- That function cannot be replaced or have its grant moved by a migration:
-- its owner fn_admissions_dedupe is NOINHERIT, app_migrator holds it with
-- SET but not INHERIT (20261222120000), and role switching is forbidden
-- here (rule forbidden-set-role). A new function next to it would leave
-- the old one executable by app_api. So, as in 20261222000100, a trigger
-- enforces the rule for every writer: a dispute becomes `decided` only when
-- its decider is the signed-in caller and holds the permission on the HQ
-- tenant (core.caller_holds_hq_admissions_permission(), 20261222141000),
-- and a decided dispute never changes again.
-- The function writes the dispute row before it closes a lead or writes an
-- audit event, so a refusal leaves nothing behind; the HQ-scope check
-- stays in the function. Refused with SQLSTATE 42501 and the code
-- `admissions.permission_denied`.
--
-- The trigger function runs with the writer's rights (fn_admissions_dedupe,
-- the only role that writes disputes) and reads no table.
-- migration-safety: allow AUDIT_SCHEMA -- reason: the text gate reads the trigger's `UPDATE ON` as unqualified DML in a file whose function sets search_path (as in 20261222000100); the only table here is the schema-qualified admissions.lead_disputes and no statement touches the audit schema

CREATE FUNCTION admissions.lead_dispute_decision_guard() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  -- Only a change to `decided` reaches the permission check, in its own
  -- statement: PostgreSQL checks EXECUTE when it prepares an expression,
  -- so the queue steps (open, queued) never need it.
  -- A decision is final: a decided dispute never changes again (security
  -- review of this fix), so no later write skips the check below.
  IF TG_OP = 'UPDATE' AND OLD.status = 'decided' THEN
    RAISE EXCEPTION 'admissions.dispute_not_open: the dispute is already decided'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.status <> 'decided' THEN
    RETURN NEW;
  END IF;
  IF NEW.decided_by IS DISTINCT FROM app.person_id()
     OR NOT core.caller_holds_hq_admissions_permission('admissions.lead_dispute.decide') THEN
    RAISE EXCEPTION 'admissions.permission_denied: the caller may not decide a lead dispute'
      USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION admissions.lead_dispute_decision_guard() IS
  'Refuses a lead dispute decision unless the signed-in decider holds admissions.lead_dispute.decide on HQ (OPS-02, Milestone 1 task 23).';
-- A trigger function: triggers run it without an EXECUTE check.
REVOKE ALL ON FUNCTION admissions.lead_dispute_decision_guard() FROM PUBLIC;

CREATE TRIGGER decision_permission BEFORE INSERT OR UPDATE ON admissions.lead_disputes
  FOR EACH ROW EXECUTE FUNCTION admissions.lead_dispute_decision_guard();
