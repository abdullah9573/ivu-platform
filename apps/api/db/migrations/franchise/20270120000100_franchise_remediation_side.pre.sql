-- The franchise's side of renewal remediation (Milestone 1 task 50, FMS-10
-- "track remediation and renewal"; owner decision 2026-12-24, role catalog
-- approval m1-owner-role-additions; data model 2.4; database design D3).
--
-- Until now only HQ renewal managers read and wrote renewal cases. The
-- franchise admin now:
--   * reads its own franchise's renewal case, items, evidence and reminders
--     (`franchise.agreement.read`, checked again here through
--     core.caller_holds_remediation_permission());
--   * submits evidence for an open item that HQ assigned to the franchise
--     (`franchise.remediation_evidence.submit`): one evidence row of its
--     own checked upload, and the item's move from `open` to
--     `evidence_submitted`, nothing else.
-- HQ still accepts or reopens the evidence, as another person than its
-- submitter (four eyes, unchanged), and decides the renewal.
--
-- franchise.remediation_items.assigned_to says who must put an item right:
-- `franchise` when HQ recorded a current franchise staff member as its
-- owner, `hq` otherwise (set by the API from that check, never by the
-- client; fixed once recorded). Existing items stay `hq`, so nothing that
-- was HQ's working record opens to franchise writes.
--
-- The case lock: evidence locks its case FOR SHARE (as HQ's writes do), so
-- a renewal cannot be decided while evidence is being submitted. Row locks
-- read the UPDATE policies, so the franchise gets an UPDATE policy on cases
-- whose WITH CHECK is false: it may lock its open case, never change it.
-- PostgreSQL ORs the WITH CHECK of every permissive UPDATE policy, so HQ's
-- update policies on cases and items now require HQ in scope in their WITH
-- CHECK too (security review); otherwise a franchise caller would pass
-- them on its own tenant and the franchise WITH CHECKs would bind nothing.
--
-- The evidence file: the franchise path checks in the database that the
-- file is the caller's own checked (`available`) upload of purpose
-- franchise.remediation_evidence in the tenant (security review), as the
-- API does before the step.
--
-- check_remediation_item() and check_remediation_evidence() are replaced
-- with the franchise path added first; every HQ and job rule is unchanged,
-- except that assigned_to joins the fixed fields. CREATE OR REPLACE keeps
-- their owner, the REVOKE from PUBLIC and the triggers of 20261228900200.
--
-- migration-safety: allow AUDIT_SCHEMA -- reason: no audit statement here; the text gate reads the replaced triggers' `SELECT ... INTO` as unqualified DML in a file whose functions set search_path (as 20261228900200); every table is schema-qualified
-- migration-safety: allow GRANT -- reason: the column grant of the new assigned_to and the execute grant of the invoker helper, as the RLS manifest and FUNCTION_GRANTS list

ALTER TABLE franchise.remediation_items
  ADD COLUMN assigned_to text NOT NULL DEFAULT 'hq'
  CONSTRAINT remediation_items_assigned_to_known CHECK (assigned_to IN ('hq', 'franchise'));
COMMENT ON COLUMN franchise.remediation_items.assigned_to IS 'class=internal';

GRANT INSERT (assigned_to) ON franchise.remediation_items TO app_api;

-- ---------------------------------------------------------------------------
-- The franchise writer (invoker, run as the writing role)
-- ---------------------------------------------------------------------------

-- True for a signed-in franchise caller (HQ not in scope) with the tenant
-- in scope who holds franchise.remediation_evidence.submit on it; false for
-- the table owner and for everyone else (HQ and the job keep their paths).
CREATE FUNCTION franchise.remediation_franchise_writer(p_relid oid, p_tenant_id uuid)
  RETURNS boolean
  LANGUAGE plpgsql
  STABLE
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF CURRENT_USER = (SELECT pg_catalog.pg_get_userbyid(c.relowner)
                       FROM pg_catalog.pg_class c WHERE c.oid = p_relid) THEN
    RETURN false;
  END IF;
  RETURN app.person_id() IS NOT NULL
    AND NOT (app.hq_tenant_id() = ANY (app.tenant_ids()))
    AND p_tenant_id = ANY (app.tenant_ids())
    AND core.caller_holds_remediation_permission(p_tenant_id,
                                                 'franchise.remediation_evidence.submit');
END
$fn$;
COMMENT ON FUNCTION franchise.remediation_franchise_writer(oid, uuid) IS
  'True for a franchise caller who submits remediation evidence on the tenant (task 50, owner decision 2026-12-24).';
REVOKE ALL ON FUNCTION franchise.remediation_franchise_writer(oid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION franchise.remediation_franchise_writer(oid, uuid) TO app_api;

-- ---------------------------------------------------------------------------
-- Items: the franchise path first, then the unchanged HQ and job rules
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION franchise.check_remediation_item() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_me uuid := app.person_id();
  v_latest record;
BEGIN
  -- The escalation job only marks an overdue item escalated, once.
  IF CURRENT_USER = 'fn_franchise_renewal' THEN
    IF TG_OP <> 'UPDATE' OR OLD.escalated_at IS NOT NULL OR NEW.escalated_at IS NULL
       OR NEW.status IS DISTINCT FROM OLD.status OR NEW.due_on IS DISTINCT FROM OLD.due_on
       OR NEW.owner_person_id IS DISTINCT FROM OLD.owner_person_id
       OR NEW.assigned_to IS DISTINCT FROM OLD.assigned_to
       OR NEW.closed_by IS DISTINCT FROM OLD.closed_by
       OR NEW.row_version IS DISTINCT FROM OLD.row_version THEN
      RAISE EXCEPTION 'franchise.remediation_item_fixed: the job only marks an overdue item escalated'
        USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;
  -- The franchise: only an item assigned to it, only open -> evidence_submitted
  -- on its own new evidence (the evidence trigger locked the open case).
  IF franchise.remediation_franchise_writer(TG_RELID, NEW.tenant_id) THEN
    IF TG_OP <> 'UPDATE' OR OLD.assigned_to <> 'franchise'
       OR OLD.status <> 'open' OR NEW.status <> 'evidence_submitted'
       OR NEW.case_id IS DISTINCT FROM OLD.case_id OR NEW.category IS DISTINCT FROM OLD.category
       OR NEW.description IS DISTINCT FROM OLD.description
       OR NEW.owner_person_id IS DISTINCT FROM OLD.owner_person_id
       OR NEW.assigned_to IS DISTINCT FROM OLD.assigned_to
       OR NEW.due_on IS DISTINCT FROM OLD.due_on OR NEW.created_by IS DISTINCT FROM OLD.created_by
       OR NEW.created_at IS DISTINCT FROM OLD.created_at
       OR NEW.escalated_at IS DISTINCT FROM OLD.escalated_at
       OR NEW.closed_by IS NOT NULL OR NEW.closed_at IS NOT NULL
       OR NEW.close_evidence_id IS NOT NULL THEN
      RAISE EXCEPTION 'franchise.permission_denied: the franchise only submits evidence for its own items'
        USING ERRCODE = '42501';
    END IF;
    PERFORM franchise.lock_open_renewal_case(NEW.tenant_id, NEW.case_id);
    SELECT e.id, e.submitted_by, e.submitted_at INTO v_latest
      FROM franchise.remediation_evidence e
     WHERE e.tenant_id = NEW.tenant_id AND e.item_id = NEW.id
     ORDER BY e.submitted_at DESC, e.id DESC
     LIMIT 1;
    IF v_latest.id IS NULL OR v_latest.submitted_by IS DISTINCT FROM v_me
       OR v_latest.submitted_at <= OLD.updated_at THEN
      RAISE EXCEPTION 'franchise.remediation_evidence_missing: the caller submits evidence first'
        USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;
  IF NOT franchise.renewal_writer(TG_RELID, NEW.tenant_id) THEN
    RETURN NEW;
  END IF;
  PERFORM franchise.lock_open_renewal_case(NEW.tenant_id, NEW.case_id);
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'open' OR NEW.created_by IS DISTINCT FROM v_me OR NEW.row_version <> 1
       OR NEW.escalated_at IS NOT NULL
       OR NEW.due_on < (pg_catalog.now() AT TIME ZONE 'UTC')::date THEN
      RAISE EXCEPTION 'franchise.remediation_item_start: an item starts open by the caller, due today or later'
        USING ERRCODE = '23514';
    END IF;
    -- A bounded list (security review): at most 100 items per case.
    IF (SELECT pg_catalog.count(*) FROM franchise.remediation_items i
         WHERE i.tenant_id = NEW.tenant_id AND i.case_id = NEW.case_id) >= 100 THEN
      RAISE EXCEPTION 'franchise.remediation_too_many: a case holds at most 100 items'
        USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.case_id IS DISTINCT FROM OLD.case_id OR NEW.category IS DISTINCT FROM OLD.category
     OR NEW.description IS DISTINCT FROM OLD.description
     OR NEW.owner_person_id IS DISTINCT FROM OLD.owner_person_id
     OR NEW.assigned_to IS DISTINCT FROM OLD.assigned_to
     OR NEW.due_on IS DISTINCT FROM OLD.due_on OR NEW.created_by IS DISTINCT FROM OLD.created_by
     OR NEW.created_at IS DISTINCT FROM OLD.created_at
     OR NEW.escalated_at IS DISTINCT FROM OLD.escalated_at THEN
    RAISE EXCEPTION 'franchise.remediation_item_fixed: what an item asks never changes'
      USING ERRCODE = '23514';
  END IF;
  IF OLD.status = 'closed' THEN
    RAISE EXCEPTION 'franchise.remediation_item_closed: a closed item never changes'
      USING ERRCODE = '23514';
  END IF;
  -- The latest evidence of the item.
  SELECT e.id, e.submitted_by, e.submitted_at INTO v_latest FROM franchise.remediation_evidence e
   WHERE e.tenant_id = NEW.tenant_id AND e.item_id = NEW.id
   ORDER BY e.submitted_at DESC, e.id DESC
   LIMIT 1;
  IF OLD.status = 'open' AND NEW.status = 'evidence_submitted' THEN
    -- New evidence of the caller's, submitted since the item last changed
    -- (a reopened item's rejected evidence never counts again).
    IF v_latest.id IS NULL OR v_latest.submitted_by IS DISTINCT FROM v_me
       OR v_latest.submitted_at <= OLD.updated_at THEN
      RAISE EXCEPTION 'franchise.remediation_evidence_missing: the caller submits evidence first'
        USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.status = 'evidence_submitted' AND NEW.status = 'closed' THEN
    -- Four eyes: the evidence is accepted by another person than its
    -- submitter.
    IF v_latest.submitted_by = v_me THEN
      RAISE EXCEPTION 'franchise.remediation_self_close: the submitter does not accept their own evidence'
        USING ERRCODE = '42501';
    END IF;
    IF NEW.closed_by IS DISTINCT FROM v_me OR NEW.close_evidence_id IS DISTINCT FROM v_latest.id THEN
      RAISE EXCEPTION 'franchise.remediation_transition_invalid: the caller accepts the latest evidence'
        USING ERRCODE = '22023';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.status = 'evidence_submitted' AND NEW.status = 'open' THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'franchise.remediation_transition_invalid: % -> % is not allowed',
    OLD.status, NEW.status
    USING ERRCODE = '22023';
END
$fn$;
COMMENT ON FUNCTION franchise.check_remediation_item() IS
  'Row trigger before writes: HQ records items on an open case; the franchise submits evidence for its own items; evidence is accepted by another person (FMS-10, task 50).';

-- ---------------------------------------------------------------------------
-- Evidence: the franchise path first, then the unchanged HQ rules
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION franchise.check_remediation_evidence() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_case uuid;
  v_status text;
  v_assigned text;
  v_franchise boolean := franchise.remediation_franchise_writer(TG_RELID, NEW.tenant_id);
BEGIN
  IF NOT v_franchise AND NOT franchise.renewal_writer(TG_RELID, NEW.tenant_id) THEN
    RETURN NEW;
  END IF;
  IF NEW.submitted_by IS DISTINCT FROM app.person_id() THEN
    RAISE EXCEPTION 'franchise.remediation_evidence_start: the caller submits the evidence'
      USING ERRCODE = '23514';
  END IF;
  -- The franchise's row lock sees only its open, franchise-assigned items
  -- (its UPDATE policy); HQ's sees every item in its scope.
  SELECT i.case_id, i.status, i.assigned_to INTO v_case, v_status, v_assigned
    FROM franchise.remediation_items i
   WHERE i.tenant_id = NEW.tenant_id AND i.id = NEW.item_id
     FOR UPDATE;
  IF NOT FOUND OR (v_franchise AND v_assigned <> 'franchise') THEN
    RAISE EXCEPTION 'franchise.permission_denied: the item is not in the caller''s scope'
      USING ERRCODE = '42501';
  END IF;
  -- The franchise's evidence is its own checked upload in the tenant.
  IF v_franchise AND NOT EXISTS (
       SELECT 1 FROM core.files f
        WHERE f.tenant_id = NEW.tenant_id AND f.id = NEW.file_id
          AND f.purpose = 'franchise.remediation_evidence' AND f.status = 'available'
          AND f.uploaded_by = app.person_id()) THEN
    RAISE EXCEPTION 'franchise.evidence_not_checked: the evidence is the caller''s own checked upload'
      USING ERRCODE = '23514';
  END IF;
  PERFORM franchise.lock_open_renewal_case(NEW.tenant_id, v_case);
  IF v_status <> 'open' THEN
    RAISE EXCEPTION 'franchise.remediation_transition_invalid: evidence is submitted for an open item'
      USING ERRCODE = '22023';
  END IF;
  -- A bounded list (security review): at most 20 submissions per item.
  IF (SELECT pg_catalog.count(*) FROM franchise.remediation_evidence e
       WHERE e.tenant_id = NEW.tenant_id AND e.item_id = NEW.item_id) >= 20 THEN
    RAISE EXCEPTION 'franchise.remediation_too_many: an item holds at most 20 submissions'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION franchise.check_remediation_evidence() IS
  'Row trigger before inserts: HQ, or the franchise for its own assigned item, submits evidence for an open item of an open case (task 50).';

-- ---------------------------------------------------------------------------
-- Row-level security: the franchise's reads and its one write
-- ---------------------------------------------------------------------------

-- Reads: the franchise's own case, in its own scope, for a holder of
-- franchise.agreement.read (other franchise staff read none of it).
CREATE POLICY franchise_select ON franchise.renewal_cases FOR SELECT TO app_api
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[])
         AND core.caller_holds_remediation_permission(tenant_id, 'franchise.agreement.read'));
CREATE POLICY franchise_select ON franchise.remediation_items FOR SELECT TO app_api
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[])
         AND core.caller_holds_remediation_permission(tenant_id, 'franchise.agreement.read'));
CREATE POLICY franchise_select ON franchise.remediation_evidence FOR SELECT TO app_api
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[])
         AND core.caller_holds_remediation_permission(tenant_id, 'franchise.agreement.read'));
CREATE POLICY franchise_select ON franchise.renewal_reminders FOR SELECT TO app_api
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[])
         AND core.caller_holds_remediation_permission(tenant_id, 'franchise.agreement.read'));

-- The case lock only: an open case may be locked by an evidence submitter,
-- never changed (WITH CHECK false refuses every franchise UPDATE).
CREATE POLICY franchise_lock ON franchise.renewal_cases FOR UPDATE TO app_api
  USING (status = 'open'
         AND tenant_id = ANY ((SELECT app.tenant_ids())::uuid[])
         AND core.caller_holds_remediation_permission(tenant_id,
                                                      'franchise.remediation_evidence.submit'))
  WITH CHECK (false);

-- Evidence and the item's one move, for an open item assigned to the
-- franchise; the triggers above hold the rest.
CREATE POLICY franchise_insert ON franchise.remediation_evidence FOR INSERT TO app_api
  WITH CHECK (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[])
              AND core.caller_holds_remediation_permission(
                    tenant_id, 'franchise.remediation_evidence.submit'));
CREATE POLICY franchise_update ON franchise.remediation_items FOR UPDATE TO app_api
  USING (assigned_to = 'franchise' AND status = 'open'
         AND tenant_id = ANY ((SELECT app.tenant_ids())::uuid[])
         AND core.caller_holds_remediation_permission(tenant_id,
                                                      'franchise.remediation_evidence.submit'))
  WITH CHECK (assigned_to = 'franchise' AND status = 'evidence_submitted'
              AND tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));

-- HQ's update policies bind only HQ callers in their WITH CHECK too (the
-- permissive WITH CHECKs are ORed; see the header).
ALTER POLICY hq_update ON franchise.renewal_cases
  WITH CHECK (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[])
              AND app.hq_tenant_id() = ANY ((SELECT app.tenant_ids())::uuid[]));
ALTER POLICY hq_update ON franchise.remediation_items
  WITH CHECK (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[])
              AND app.hq_tenant_id() = ANY ((SELECT app.tenant_ids())::uuid[]));
