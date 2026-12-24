-- The franchise exit case, the ExitPlan of SRS §27 (Milestone 1 task 51,
-- go-live gate (e); SRS FMS-10 "revoke local access on termination,
-- reconcile funds and transfer students to HQ or approved successor",
-- REG-06, HEF-12; milestone Decisions 9, 18, 32; database design D2, D3,
-- D8; decision log 2026-12-24).
--
-- Ending a franchise is the two-person lifecycle of task 15: `terminated`
-- (or `expired`, task 50), then `exited`. Between the two, an HQ holder of
-- `franchise.exit.approve` (franchise_director, standard grant) works one
-- exit case per franchise:
--   1. open: names the franchise's approved teach-out plan (task 21), which
--      becomes `active` in the same transaction (its successor is HQ in the
--      pilot, Decisions 18); a franchise ended before it ever had a
--      student (terminated during onboarding, Decisions 32) may have no
--      approved plan: its case opens without one, with HQ as successor,
--      and only while no student link exists;
--   2. access removed: every membership of the franchise and its centres
--      ended, their role grants revoked and their sessions ended
--      (core.end_franchise_memberships() and the two others of migration
--      20261230500100); stamped only when none is left live;
--   3. students moved: every student of the franchise and its centres gets
--      a `teach_out` link to the successor and loses the franchise's links
--      (sis.end_franchise_student_links(), 20261230500200); stamped only
--      when no franchise link is left open. Academic rows never change;
--      every student keeps their own record and learning, and HQ serves
--      them (FMS-08, REG-06);
--   4. refunds: open refund obligations of the franchise's book are listed
--      (task 54 rules, reason `franchise_closed`); none may still be in
--      flight (requested, approved or sent) when the franchise exits;
--   5. exit: `-> exited` is requested by one HQ person and approved by a
--      second (Decisions 9); a trigger (20261230500400) refuses both while
--      franchise.exit_blockers() lists anything.
--
-- franchise.exit_cases (kind T, on the franchise): app_api writes it under
-- the guard trigger franchise.check_exit_case() (an invoker, like the task
-- 21 guards), which checks the caller and the step for every writer but
-- the table owner. The NOLOGIN fn_franchise_exit owns two read definers:
-- franchise.exit_step_ready() for the stamps and franchise.exit_blockers()
-- for the exit step. They read the live staff count and the open student
-- links through core and sis read functions, and the refund states of the
-- franchise's book directly (finance.refunds, two columns, one policy: a
-- source read inside a definer, 02 D3). The API writes the audit event of
-- each step in the same transaction (SEC-07).
--
-- franchise.check_teach_out_plan() (an invoker trigger function of task 21,
-- owned by the migration role, not a definer) is replaced to allow
-- `approved -> active` through an exit case only; everything else is as
-- task 21 wrote it.
--
-- Squawk: row versions are small bounded integers, not keys.
-- squawk-ignore-file prefer-bigint-over-int
--
-- migration-safety: allow GRANT, SECURITY_DEFINER, OWNER_TO -- reason: definers owned by the NOLOGIN fn_franchise_exit (D3), executable only as FUNCTION_GRANTS lists; exact grants of the RLS manifest entries (app_api writes the exit case under its guard; fn_franchise_exit reads the refund states of the franchise's book)
-- migration-safety: allow AUDIT_SCHEMA -- reason: nothing here names the audit schema (the text gate reads the guard triggers' BEFORE INSERT OR UPDATE OR DELETE clauses as unqualified writes in a file whose functions set search_path; every table is schema-qualified)

-- ---------------------------------------------------------------------------
-- 1. The exit case (kind T)
-- ---------------------------------------------------------------------------

CREATE TABLE franchise.exit_cases (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT app.uuidv7(),
  -- The teach-out plan that became active with this case; NULL only for a
  -- franchise that never had a student (the guard checks it).
  teach_out_plan_id uuid,
  -- Who takes the students over: the plan's successor (HQ in the pilot).
  successor_tenant_id uuid NOT NULL,
  opened_by uuid NOT NULL,
  opened_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  access_removed_by uuid,
  access_removed_at timestamptz,
  students_moved_by uuid,
  students_moved_at timestamptz,
  row_version integer NOT NULL DEFAULT 1
    CONSTRAINT exit_cases_row_version_positive CHECK (row_version > 0),
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (tenant_id, id),
  -- One exit per franchise (an exited franchise never returns, FMS-08).
  CONSTRAINT exit_cases_one_per_franchise UNIQUE (tenant_id),
  FOREIGN KEY (tenant_id, teach_out_plan_id) REFERENCES franchise.teach_out_plans (tenant_id, id),
  CONSTRAINT exit_cases_access_pair
    CHECK ((access_removed_by IS NULL) = (access_removed_at IS NULL)),
  CONSTRAINT exit_cases_students_pair
    CHECK ((students_moved_by IS NULL) = (students_moved_at IS NULL))
);
COMMENT ON TABLE franchise.exit_cases IS
  'The exit of an ended franchise (ExitPlan, SRS §27; FMS-10, REG-06): teach-out plan, access removed, students moved (task 51).';
COMMENT ON COLUMN franchise.exit_cases.tenant_id IS 'class=internal';
COMMENT ON COLUMN franchise.exit_cases.id IS 'class=internal';
COMMENT ON COLUMN franchise.exit_cases.teach_out_plan_id IS 'class=internal';
COMMENT ON COLUMN franchise.exit_cases.successor_tenant_id IS 'class=internal';
COMMENT ON COLUMN franchise.exit_cases.opened_by IS 'class=internal';
COMMENT ON COLUMN franchise.exit_cases.opened_at IS 'class=internal';
COMMENT ON COLUMN franchise.exit_cases.access_removed_by IS 'class=internal';
COMMENT ON COLUMN franchise.exit_cases.access_removed_at IS 'class=internal';
COMMENT ON COLUMN franchise.exit_cases.students_moved_by IS 'class=internal';
COMMENT ON COLUMN franchise.exit_cases.students_moved_at IS 'class=internal';
COMMENT ON COLUMN franchise.exit_cases.row_version IS 'class=internal';
COMMENT ON COLUMN franchise.exit_cases.created_at IS 'class=internal';
COMMENT ON COLUMN franchise.exit_cases.updated_at IS 'class=internal';

ALTER TABLE franchise.exit_cases ENABLE ROW LEVEL SECURITY;
ALTER TABLE franchise.exit_cases FORCE ROW LEVEL SECURITY;

-- HQ works the case (its scope holds HQ and the franchise); the guard
-- checks the code and the step.
CREATE POLICY t_select ON franchise.exit_cases FOR SELECT TO app_api
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[])
         AND app.hq_tenant_id() = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY hq_insert ON franchise.exit_cases FOR INSERT TO app_api
  WITH CHECK (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[])
              AND app.hq_tenant_id() = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY hq_update ON franchise.exit_cases FOR UPDATE TO app_api
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[])
         AND app.hq_tenant_id() = ANY ((SELECT app.tenant_ids())::uuid[]))
  WITH CHECK (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY exit_select ON franchise.exit_cases FOR SELECT TO fn_franchise_exit USING (true);
GRANT SELECT ON franchise.exit_cases TO app_api, fn_franchise_exit;
GRANT INSERT (tenant_id, teach_out_plan_id, successor_tenant_id, opened_by)
  ON franchise.exit_cases TO app_api;
GRANT UPDATE (access_removed_by, access_removed_at, students_moved_by, students_moved_at,
              row_version, updated_at)
  ON franchise.exit_cases TO app_api;

-- ---------------------------------------------------------------------------
-- 2. What the exit definers read
-- ---------------------------------------------------------------------------

GRANT USAGE ON SCHEMA app, franchise, finance TO fn_franchise_exit;
GRANT EXECUTE ON FUNCTION app.person_id(), app.tenant_ids(), app.hq_tenant_id()
  TO fn_franchise_exit;
GRANT SELECT (tenant_id, id, status) ON franchise.teach_out_plans TO fn_franchise_exit;
CREATE POLICY exit_select ON franchise.teach_out_plans FOR SELECT TO fn_franchise_exit
  USING (true);
-- Refunds of the franchise's own book still in flight (task 54).
GRANT SELECT (tenant_id, status) ON finance.refunds TO fn_franchise_exit;
CREATE POLICY franchise_exit_select ON finance.refunds FOR SELECT TO fn_franchise_exit
  USING (true);

-- Whether a step can be stamped: the caller may work the exit, and nothing
-- of the step is left (no live membership, or no open student link).
-- The teach-out plan the exit case names (NULL without a case or a plan),
-- for the sis move (sis.end_franchise_student_links() refuses another).
CREATE FUNCTION franchise.exit_case_plan(p_tenant_id uuid)
  RETURNS uuid
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  RETURN (SELECT c.teach_out_plan_id FROM franchise.exit_cases c
           WHERE c.tenant_id = p_tenant_id);
COMMENT ON FUNCTION franchise.exit_case_plan(uuid) IS
  'The teach-out plan of a franchise''s exit case, for the sis student move (task 51).';

CREATE FUNCTION franchise.exit_step_ready(p_tenant_id uuid, p_step text)
  RETURNS boolean
  LANGUAGE plpgsql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF NOT core.caller_may_exit_franchise(p_tenant_id) THEN
    RAISE EXCEPTION 'franchise.permission_denied: the caller may not work this exit'
      USING ERRCODE = '42501';
  END IF;
  RETURN CASE p_step
           WHEN 'access' THEN core.franchise_live_staff(p_tenant_id) = 0
           WHEN 'students' THEN sis.franchise_open_links(p_tenant_id) = 0
           ELSE false
         END;
END
$fn$;
COMMENT ON FUNCTION franchise.exit_step_ready(uuid, text) IS
  'Whether an exit step is done: no live membership (access) or no open student link (students) (task 51).';

-- What still stops `-> exited`, as codes (empty when the exit may complete).
CREATE FUNCTION franchise.exit_blockers(p_tenant_id uuid)
  RETURNS text[]
  LANGUAGE plpgsql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_case franchise.exit_cases;
  v_blockers text[] := ARRAY[]::text[];
BEGIN
  -- Only an HQ caller with the franchise in scope (the exit approver, or
  -- the second person approving the exit inside the lifecycle trigger).
  IF app.person_id() IS NULL
     OR NOT (app.hq_tenant_id() = ANY ((SELECT app.tenant_ids())::uuid[]))
     OR NOT (p_tenant_id = ANY ((SELECT app.tenant_ids())::uuid[])) THEN
    RAISE EXCEPTION 'franchise.permission_denied: the caller may not read this exit'
      USING ERRCODE = '42501';
  END IF;
  SELECT e.* INTO v_case FROM franchise.exit_cases e WHERE e.tenant_id = p_tenant_id;
  IF v_case.id IS NULL THEN
    RETURN ARRAY['franchise.exit_case_missing'];
  END IF;
  IF v_case.teach_out_plan_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM franchise.teach_out_plans p
                  WHERE p.tenant_id = p_tenant_id AND p.id = v_case.teach_out_plan_id
                    AND p.status = 'active') THEN
    v_blockers := v_blockers || 'franchise.exit_teach_out_not_active'::text;
  END IF;
  IF v_case.access_removed_at IS NULL OR core.franchise_live_staff(p_tenant_id) > 0 THEN
    v_blockers := v_blockers || 'franchise.exit_access_not_removed'::text;
  END IF;
  IF v_case.students_moved_at IS NULL OR sis.franchise_open_links(p_tenant_id) > 0 THEN
    v_blockers := v_blockers || 'franchise.exit_students_not_moved'::text;
  END IF;
  IF EXISTS (SELECT 1 FROM finance.refunds r
              WHERE r.tenant_id = p_tenant_id AND r.status IN ('requested', 'approved', 'sent')) THEN
    v_blockers := v_blockers || 'franchise.exit_refunds_open'::text;
  END IF;
  RETURN v_blockers;
END
$fn$;
COMMENT ON FUNCTION franchise.exit_blockers(uuid) IS
  'What still stops a franchise from exiting: exit case, active teach-out plan, access, students, refunds in flight (task 51).';

-- ---------------------------------------------------------------------------
-- 3. The guard of the exit case (an invoker trigger)
-- ---------------------------------------------------------------------------

CREATE FUNCTION franchise.check_exit_case() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_me uuid := app.person_id();
  v_plan_status text;
  v_plan_successor uuid;
BEGIN
  IF CURRENT_USER = (SELECT pg_catalog.pg_get_userbyid(c.relowner)
                       FROM pg_catalog.pg_class c WHERE c.oid = TG_RELID) THEN
    RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
  END IF;
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'franchise.exit_case_fixed: an exit case is never deleted'
      USING ERRCODE = 'restrict_violation';
  END IF;
  IF NOT core.caller_may_exit_franchise(NEW.tenant_id) THEN
    RAISE EXCEPTION 'franchise.permission_denied: the caller may not work this exit'
      USING ERRCODE = '42501';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.teach_out_plan_id IS NULL THEN
      -- No plan: only HQ as successor, and only while no student is linked.
      IF NEW.successor_tenant_id IS DISTINCT FROM app.hq_tenant_id()
         OR EXISTS (SELECT 1 FROM franchise.teach_out_plans p
                     WHERE p.tenant_id = NEW.tenant_id AND p.status = 'approved')
         OR NOT franchise.exit_step_ready(NEW.tenant_id, 'students') THEN
        RAISE EXCEPTION 'franchise.exit_case_start: a case without a teach-out plan needs a franchise without students'
          USING ERRCODE = '23514';
      END IF;
      v_plan_status := 'approved';
      v_plan_successor := app.hq_tenant_id();
    ELSE
      SELECT p.status, p.successor_tenant_id INTO v_plan_status, v_plan_successor
        FROM franchise.teach_out_plans p
       WHERE p.tenant_id = NEW.tenant_id AND p.id = NEW.teach_out_plan_id;
    END IF;
    IF v_plan_status IS DISTINCT FROM 'approved'
       OR NEW.successor_tenant_id IS DISTINCT FROM v_plan_successor
       OR NEW.opened_by IS DISTINCT FROM v_me OR NEW.row_version <> 1
       OR NEW.access_removed_at IS NOT NULL OR NEW.students_moved_at IS NOT NULL THEN
      RAISE EXCEPTION 'franchise.exit_case_start: an exit case starts from the approved teach-out plan, by the caller'
        USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.teach_out_plan_id IS DISTINCT FROM OLD.teach_out_plan_id
     OR NEW.successor_tenant_id IS DISTINCT FROM OLD.successor_tenant_id
     OR NEW.opened_by IS DISTINCT FROM OLD.opened_by
     OR NEW.opened_at IS DISTINCT FROM OLD.opened_at
     OR NEW.created_at IS DISTINCT FROM OLD.created_at
     OR NEW.row_version <> OLD.row_version + 1
     OR (OLD.access_removed_at IS NOT NULL
         AND (NEW.access_removed_at IS DISTINCT FROM OLD.access_removed_at
              OR NEW.access_removed_by IS DISTINCT FROM OLD.access_removed_by))
     OR (OLD.students_moved_at IS NOT NULL
         AND (NEW.students_moved_at IS DISTINCT FROM OLD.students_moved_at
              OR NEW.students_moved_by IS DISTINCT FROM OLD.students_moved_by)) THEN
    RAISE EXCEPTION 'franchise.exit_case_fixed: a step is stamped once and never changed'
      USING ERRCODE = '23514';
  END IF;
  IF OLD.access_removed_at IS NULL AND NEW.access_removed_at IS NOT NULL
     AND (NEW.access_removed_by IS DISTINCT FROM v_me
          OR NOT franchise.exit_step_ready(NEW.tenant_id, 'access')) THEN
    RAISE EXCEPTION 'franchise.exit_access_not_removed: a franchise person still has access'
      USING ERRCODE = '55000';
  END IF;
  IF OLD.students_moved_at IS NULL AND NEW.students_moved_at IS NOT NULL
     AND (NEW.students_moved_by IS DISTINCT FROM v_me
          OR NOT franchise.exit_step_ready(NEW.tenant_id, 'students')) THEN
    RAISE EXCEPTION 'franchise.exit_students_not_moved: a student is still linked to the franchise'
      USING ERRCODE = '55000';
  END IF;
  NEW.updated_at := pg_catalog.now();
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION franchise.check_exit_case() IS
  'Row trigger: an exit case starts from the approved teach-out plan; each step is stamped once, only when done (task 51).';
REVOKE ALL ON FUNCTION franchise.check_exit_case() FROM PUBLIC;
CREATE TRIGGER check_exit_case BEFORE INSERT OR UPDATE OR DELETE ON franchise.exit_cases
  FOR EACH ROW EXECUTE FUNCTION franchise.check_exit_case();
CREATE TRIGGER exit_cases_no_truncate BEFORE TRUNCATE ON franchise.exit_cases
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();

-- ---------------------------------------------------------------------------
-- 4. The teach-out plan becomes active through an exit case
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION franchise.check_teach_out_plan() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_me uuid := app.person_id();
BEGIN
  IF NOT franchise.onboarding_writer(TG_RELID, NEW.tenant_id) THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'INSERT' THEN
    -- Decisions 18: the successor of the pilot's plans is HQ.
    IF NEW.status <> 'draft' OR NEW.prepared_by IS DISTINCT FROM v_me OR NEW.row_version <> 1
       OR NEW.approved_by IS NOT NULL
       OR NEW.successor_tenant_id IS DISTINCT FROM app.hq_tenant_id() THEN
      RAISE EXCEPTION 'franchise.teach_out_plan_start: a plan starts as a draft by the caller, with HQ as successor'
        USING ERRCODE = '23514';
    END IF;
    IF NEW.version_no IS DISTINCT FROM (
         SELECT COALESCE(pg_catalog.max(p.version_no), 0) + 1 FROM franchise.teach_out_plans p
          WHERE p.tenant_id = NEW.tenant_id) THEN
      RAISE EXCEPTION 'franchise.version_conflict: a plan takes the next version number'
        USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.version_no IS DISTINCT FROM OLD.version_no
     OR NEW.successor_tenant_id IS DISTINCT FROM OLD.successor_tenant_id
     OR NEW.plan_file_id IS DISTINCT FROM OLD.plan_file_id
     OR NEW.prepared_by IS DISTINCT FROM OLD.prepared_by
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'franchise.teach_out_plan_fixed: a plan''s content never changes; prepare a new version'
      USING ERRCODE = '23514';
  END IF;
  IF NEW.status IS DISTINCT FROM OLD.status THEN
    IF OLD.status = 'draft' AND NEW.status = 'approved' THEN
      IF NEW.approved_by IS DISTINCT FROM v_me OR NEW.approved_at IS NULL THEN
        RAISE EXCEPTION 'franchise.permission_denied: the caller approves'
          USING ERRCODE = '42501';
      END IF;
      -- Four eyes (HEF-12, go-live gate (a)): the preparer never approves.
      IF v_me = OLD.prepared_by THEN
        RAISE EXCEPTION 'franchise.approver_is_preparer: the preparer does not approve the plan'
          USING ERRCODE = '42501';
      END IF;
    ELSIF OLD.status = 'approved' AND NEW.status = 'active' THEN
      -- The exit workflow (task 51): an approved plan becomes active only
      -- when an exit case of the ended franchise names it, by an HQ holder
      -- of franchise.exit.approve (core.caller_may_exit_franchise()).
      IF NOT core.caller_may_exit_franchise(NEW.tenant_id)
         OR NOT EXISTS (SELECT 1 FROM franchise.exit_cases e
                         WHERE e.tenant_id = NEW.tenant_id AND e.teach_out_plan_id = NEW.id) THEN
        RAISE EXCEPTION 'franchise.teach_out_plan_transition_invalid: a plan becomes active only through an exit case'
          USING ERRCODE = '22023';
      END IF;
    ELSIF NOT (OLD.status IN ('draft', 'approved') AND NEW.status = 'closed') THEN
      RAISE EXCEPTION 'franchise.teach_out_plan_transition_invalid: % -> % is not allowed',
        OLD.status, NEW.status
        USING ERRCODE = '22023';
    END IF;
  ELSIF NEW.approved_by IS DISTINCT FROM OLD.approved_by
        OR NEW.approved_at IS DISTINCT FROM OLD.approved_at THEN
    RAISE EXCEPTION 'franchise.teach_out_plan_fixed: the approval changes only with the status'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION franchise.check_teach_out_plan() IS
  'Row trigger before writes: HQ prepares a plan with HQ as successor; another person approves it (HEF-12); it becomes active only through an exit case (task 51).';

-- ---------------------------------------------------------------------------
-- 5. Execute rights (FUNCTION_GRANTS) and ownership
-- ---------------------------------------------------------------------------

-- Privileges first: the ACL moves with the ownership.
REVOKE ALL ON FUNCTION franchise.exit_step_ready(uuid, text), franchise.exit_blockers(uuid),
  franchise.exit_case_plan(uuid)
  FROM PUBLIC;
GRANT USAGE ON SCHEMA franchise TO fn_sis_links;
GRANT EXECUTE ON FUNCTION franchise.exit_case_plan(uuid) TO fn_sis_links;
GRANT EXECUTE ON FUNCTION franchise.exit_step_ready(uuid, text), franchise.exit_blockers(uuid)
  TO app_api;
GRANT USAGE ON SCHEMA franchise TO fn_core_tenancy;
GRANT EXECUTE ON FUNCTION franchise.exit_blockers(uuid) TO fn_core_tenancy;

-- ALTER ... OWNER TO needs CREATE on the schema for the new owner; granted
-- only for the hand-over and revoked right after.
GRANT CREATE ON SCHEMA franchise TO fn_franchise_exit;
ALTER FUNCTION franchise.exit_step_ready(uuid, text) OWNER TO fn_franchise_exit;
ALTER FUNCTION franchise.exit_blockers(uuid) OWNER TO fn_franchise_exit;
ALTER FUNCTION franchise.exit_case_plan(uuid) OWNER TO fn_franchise_exit;
REVOKE CREATE ON SCHEMA franchise FROM fn_franchise_exit;
