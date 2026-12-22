-- The trigger and read functions of franchise onboarding and activation
-- (Milestone 1 task 21; SRS FMS-07, FMS-08, OPS-05, REG-06, HEF-12; data
-- model 2.4; milestone Decisions 9, 18, 30, 37 and 44; decision log
-- 2026-12-22). They set a search_path, so they live in a file of their own
-- (migration-safety rule on files that change one); the tables and the
-- triggers that run them are in 20261223100300. PL/pgSQL bodies are checked
-- when they first run, so the functions may come before the tables.
--
-- The rules, for every writer but the table owner (a reviewed migration or
-- a repair):
--
-- * Only HQ writes the onboarding checklist, the authorized domains, the
--   teach-out plans and their funding checks: the caller's scope holds the
--   HQ tenant and the franchise (franchise.agreement_writer(), task 20) and
--   the caller holds `franchise.lifecycle.activate` on the franchise, the
--   route's code (franchise.onboarding_writer()). Staff checks (OPS-05) are
--   written and read only by holders of `core.membership.manage` on the
--   tenant (directors of onboarding read them too); the codes are checked
--   by core.caller_holds_franchise_permission() (security review).
-- * Checklist entries, staff checks and the timeline are append-only: a
--   correction is a new entry (`reopened`, or a new staff check).
-- * The checklist item `authorized_domains` is done only with a verified
--   domain, and `staff_training` only with a current passed training check.
-- * A teach-out plan's successor is HQ (Decisions 18); its approver is
--   never its preparer. A funding check is decided by an HQ checker who is
--   never its submitter; its outcome follows from the amounts: sufficient
--   when the instrument covers max(cost to finish the current term, six
--   months of delivery cost) (Decisions 37), shortfall otherwise.
-- * Activation (`onboarding -> active`) is refused, when it is requested
--   and again when its second person approves it, unless every franchise
--   precondition holds (franchise.lifecycle_blockers(), called by the
--   lifecycle trigger of 20261223100400): a current signed agreement, every
--   due-diligence check of the approved application passed, the checklist
--   complete with a current passed training check, a verified domain, an
--   approved plan whose latest decided funding check of that plan is
--   sufficient, a requester who checked none of the funding and approved
--   no plan, and an approver who prepared none of it (four eyes).
--   `approved -> contracted` needs a current signed agreement.
--
-- migration-safety: allow GRANT, SECURITY_DEFINER, AUDIT_SCHEMA -- reason: the re-check definer inserts one audit event (it writes no other audit statement); REVOKE ALL ... FROM PUBLIC on the trigger and read functions (triggers run them without an EXECUTE check; FUNCTION_GRANTS lists every grantee); the readiness read, the funding read and the re-check functions are definers handed to the NOLOGIN fn_franchise_onboarding, the timeline trigger to fn_franchise_history, in 20261223100300 (D3)

-- ---------------------------------------------------------------------------
-- The HQ writer of onboarding rows
-- ---------------------------------------------------------------------------

-- False for the table owner; true for an HQ person with the franchise in
-- scope who holds `franchise.lifecycle.activate` on it; refuses anyone else.
CREATE FUNCTION franchise.onboarding_writer(p_relid oid, p_tenant_id uuid) RETURNS boolean
  LANGUAGE plpgsql
  STABLE
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF NOT franchise.agreement_writer(p_relid, p_tenant_id) THEN
    RETURN false;
  END IF;
  IF NOT core.caller_holds_franchise_permission(p_tenant_id, 'franchise.lifecycle.activate') THEN
    RAISE EXCEPTION 'franchise.permission_denied: the caller may not work on this onboarding'
      USING ERRCODE = '42501';
  END IF;
  RETURN true;
END
$fn$;
COMMENT ON FUNCTION franchise.onboarding_writer(oid, uuid) IS
  'False for the table owner; true for an HQ holder of franchise.lifecycle.activate on the franchise; refuses anyone else (task 21).';

-- ---------------------------------------------------------------------------
-- The checklist (FMS-07)
-- ---------------------------------------------------------------------------

-- The required checklist items, in display order. HEF-12 is the teach-out
-- plan (its own table); HEF-15 may be not applicable when the country's
-- legal review requires no enrolment reporting (Decisions 30, Q-14); the
-- payment configuration is not applicable while HQ collects (Q-8).
CREATE FUNCTION franchise.onboarding_task_codes() RETURNS text[]
  LANGUAGE sql
  IMMUTABLE
  PARALLEL SAFE
  RETURN ARRAY['authorized_domains', 'staff_identities', 'staff_training',
               'payment_configuration', 'compliance_checklist', 'refund_rules',
               'complaints_appeals', 'hef_01_degree_authority', 'hef_02_academic_credits',
               'hef_03_transnational_publication', 'hef_04_academic_governance',
               'hef_15_regulatory_reporting']::text[];
COMMENT ON FUNCTION franchise.onboarding_task_codes() IS
  'The FMS-07 checklist items and the HEF items that gate the pilot (task 21, Decisions 30).';

CREATE FUNCTION franchise.check_onboarding_task() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF NOT franchise.onboarding_writer(TG_RELID, NEW.tenant_id) THEN
    RETURN NEW;
  END IF;
  IF NEW.recorded_by IS DISTINCT FROM app.person_id() THEN
    RAISE EXCEPTION 'franchise.permission_denied: the caller records the entry'
      USING ERRCODE = '42501';
  END IF;
  IF NEW.code = 'authorized_domains' AND NEW.status = 'done' AND NOT EXISTS (
       SELECT 1 FROM franchise.tenant_domains d
        WHERE d.tenant_id = NEW.tenant_id AND d.status = 'verified') THEN
    RAISE EXCEPTION 'franchise.onboarding_domain_unverified: a verified domain is needed first'
      USING ERRCODE = '23514';
  END IF;
  IF NEW.code = 'staff_training' AND NEW.status = 'done' AND NOT EXISTS (
       SELECT 1 FROM franchise.current_staff_checks(NEW.tenant_id) s
        WHERE s.kind = 'training' AND s.outcome = 'passed') THEN
    RAISE EXCEPTION 'franchise.onboarding_training_missing: a current passed training check is needed first'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION franchise.check_onboarding_task() IS
  'Row trigger before inserts: HQ records checklist entries; domains and training are checked first (FMS-07).';

-- The latest entry of each checklist item (missing items are open).
CREATE FUNCTION franchise.current_onboarding_tasks(p_tenant_id uuid)
  RETURNS TABLE (code text, status text, recorded_by uuid)
  LANGUAGE plpgsql
  STABLE
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  RETURN QUERY
  SELECT DISTINCT ON (t.code) t.code, t.status, t.recorded_by
    FROM franchise.onboarding_tasks t
   WHERE t.tenant_id = p_tenant_id
   ORDER BY t.code, t.recorded_at DESC, t.id DESC;
END
$fn$;
COMMENT ON FUNCTION franchise.current_onboarding_tasks(uuid) IS
  'The latest entry of each checklist item of a franchise (task 21).';

-- ---------------------------------------------------------------------------
-- Staff checks (OPS-05)
-- ---------------------------------------------------------------------------

CREATE FUNCTION franchise.check_staff_check() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF CURRENT_USER = (SELECT pg_catalog.pg_get_userbyid(c.relowner)
                       FROM pg_catalog.pg_class c WHERE c.oid = TG_RELID) THEN
    RETURN NEW;
  END IF;
  IF app.person_id() IS NULL OR NEW.recorded_by IS DISTINCT FROM app.person_id()
     OR NOT (NEW.tenant_id = ANY (app.tenant_ids()))
     OR NOT core.caller_holds_franchise_permission(NEW.tenant_id, 'core.membership.manage') THEN
    RAISE EXCEPTION 'franchise.permission_denied: a staff administrator of the tenant records staff checks'
      USING ERRCODE = '42501';
  END IF;
  -- Four eyes (commit security review): never a check of one's own
  -- membership, whatever its status.
  IF core.membership_is_callers(NEW.tenant_id, NEW.membership_id) THEN
    RAISE EXCEPTION 'franchise.staff_check_own_membership: nobody records a check of their own membership'
      USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION franchise.check_staff_check() IS
  'Row trigger before inserts: a staff administrator of the tenant records a staff check (OPS-05).';

-- The latest check of each membership and kind that has not expired
-- (UTC civil date, D7).
CREATE FUNCTION franchise.current_staff_checks(p_tenant_id uuid)
  RETURNS TABLE (membership_id uuid, kind text, outcome text)
  LANGUAGE plpgsql
  STABLE
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  RETURN QUERY
  SELECT l.membership_id, l.kind, l.outcome
    FROM (SELECT DISTINCT ON (s.membership_id, s.kind) s.membership_id, s.kind, s.outcome,
                 s.expires_on
            FROM franchise.staff_checks s
           WHERE s.tenant_id = p_tenant_id
           ORDER BY s.membership_id, s.kind, s.recorded_at DESC, s.id DESC) l
   WHERE l.expires_on IS NULL OR l.expires_on >= (pg_catalog.now() AT TIME ZONE 'UTC')::date;
END
$fn$;
COMMENT ON FUNCTION franchise.current_staff_checks(uuid) IS
  'The latest unexpired staff check of each membership and kind (OPS-05, task 21).';

-- ---------------------------------------------------------------------------
-- Authorized domains (FMS-07)
-- ---------------------------------------------------------------------------

CREATE FUNCTION franchise.check_tenant_domain() RETURNS trigger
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
    IF NEW.status <> 'pending' OR NEW.added_by IS DISTINCT FROM v_me OR NEW.row_version <> 1
       OR NEW.verified_by IS NOT NULL OR NEW.revoked_by IS NOT NULL THEN
      RAISE EXCEPTION 'franchise.domain_start: a domain starts pending, added by the caller'
        USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.domain IS DISTINCT FROM OLD.domain
     OR NEW.verification_token IS DISTINCT FROM OLD.verification_token
     OR NEW.added_by IS DISTINCT FROM OLD.added_by
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'franchise.domain_fixed: a domain and its token never change'
      USING ERRCODE = '23514';
  END IF;
  IF NEW.status IS DISTINCT FROM OLD.status THEN
    IF NOT ((OLD.status = 'pending' AND NEW.status = 'verified'
             AND NEW.verified_by IS NOT DISTINCT FROM v_me AND NEW.verified_at IS NOT NULL)
            OR (OLD.status IN ('pending', 'verified') AND NEW.status = 'revoked'
                AND NEW.revoked_by IS NOT DISTINCT FROM v_me AND NEW.revoked_at IS NOT NULL)) THEN
      RAISE EXCEPTION 'franchise.domain_transition_invalid: % -> % is not allowed',
        OLD.status, NEW.status
        USING ERRCODE = '22023';
    END IF;
  ELSIF NEW.verified_by IS DISTINCT FROM OLD.verified_by
        OR NEW.revoked_by IS DISTINCT FROM OLD.revoked_by THEN
    RAISE EXCEPTION 'franchise.domain_fixed: the actors change only with the status'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION franchise.check_tenant_domain() IS
  'Row trigger before writes: HQ adds, verifies and revokes a franchise''s domains (FMS-07).';

-- One franchise holds a domain at a time (FMS-07; routing). A definer owned
-- by fn_franchise_onboarding, which sees every franchise's domains, for
-- every writer, under the keyed advisory lock class of key 21
-- (pg_advisory_xact_lock(73868521, hashtext(domain))). The answer names no
-- other franchise.
CREATE FUNCTION franchise.check_domain_unique() RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  -- The lock-then-read is sound only under read committed, where each
  -- statement takes a new snapshot (as for the territory overlap, task 20).
  IF pg_catalog.current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'franchise.domain_check_isolation: domains are claimed under read committed only'
      USING ERRCODE = '25001';
  END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(73868521, pg_catalog.hashtext(NEW.domain));
  IF EXISTS (SELECT 1 FROM franchise.tenant_domains d
              WHERE d.domain = NEW.domain AND d.status <> 'revoked'
                AND NOT (d.tenant_id = NEW.tenant_id AND d.id = NEW.id)) THEN
    RAISE EXCEPTION 'franchise.domain_taken: the domain is already held'
      USING ERRCODE = '23505';
  END IF;
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION franchise.check_domain_unique() IS
  'Row trigger before writes: a domain not revoked is held by one franchise only, under advisory lock key 21 (FMS-07).';

-- ---------------------------------------------------------------------------
-- Teach-out plans and their funding (REG-06, HEF-12)
-- ---------------------------------------------------------------------------

CREATE FUNCTION franchise.check_teach_out_plan() RETURNS trigger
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
    -- `active` comes with the exit workflow (task 51).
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
  'Row trigger before writes: HQ prepares a plan with HQ as successor; another person approves it (HEF-12).';

CREATE FUNCTION franchise.check_funding_check() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_me uuid := app.person_id();
  v_plan_status text;
BEGIN
  IF NOT franchise.onboarding_writer(TG_RELID, NEW.tenant_id) THEN
    RETURN NEW;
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
  'Row trigger before writes: HQ submits funding evidence; another HQ person checks it (HEF-12, Decisions 37).';

-- Whether the franchise's teach-out is funded now: the latest decided
-- funding check of its current (approved or active) plan is sufficient
-- (Decisions 37, 44). "Latest" is by submission, so deciding an older
-- submission late never overrides a newer one (commit security review). A
-- check of an earlier plan funds nothing: a new plan
-- version needs its own check (domain and security reviews). Runs as the
-- caller (the definers below are its callers).
CREATE FUNCTION franchise.teach_out_funded(p_tenant_id uuid) RETURNS boolean
  LANGUAGE plpgsql
  STABLE
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  RETURN COALESCE((SELECT f.status = 'sufficient'
                     FROM franchise.teach_out_funding_checks f
                     JOIN franchise.teach_out_plans p
                       ON p.tenant_id = f.tenant_id AND p.id = f.plan_id
                    WHERE f.tenant_id = p_tenant_id
                      AND p.status IN ('approved', 'active')
                      AND f.status IN ('sufficient', 'shortfall', 'evidence_rejected')
                    ORDER BY f.submitted_at DESC, f.id DESC
                    LIMIT 1), false);
END
$fn$;
COMMENT ON FUNCTION franchise.teach_out_funded(uuid) IS
  'The latest decided funding check of the current plan is sufficient (HEF-12, Decisions 37, 44).';

-- ---------------------------------------------------------------------------
-- Activation readiness (definer, owner fn_franchise_onboarding)
-- ---------------------------------------------------------------------------

-- Every franchise precondition of a lifecycle step that is missing, as
-- fixed codes in check order (empty: none). `contracted` needs a current
-- signed agreement (FMS-06); `active` (activation from onboarding) needs
-- everything of FMS-05 to FMS-07 and HEF-12 the franchise module holds; the
-- requester checked no funding evidence and approved no plan of the
-- franchise (task 21 "funding evidence checked by the requester"); and,
-- when an approver is named, the approver prepared none of it (four eyes
-- over the checklist, the staff checks, the domains, the plan and its
-- funding). The
-- country's launch approval (REG-01) is checked by the API from compliance
-- and again by the enrollment gate on every sale (D9). Only for a tenant in
-- the caller's scope (the lifecycle functions have checked it already).
CREATE FUNCTION franchise.lifecycle_blockers(p_tenant_id uuid, p_to_status text,
                                             p_requester uuid, p_approver uuid)
  RETURNS text[]
  LANGUAGE plpgsql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_blockers text[] := ARRAY[]::text[];
  v_version uuid;
  v_expired boolean;
  v_application uuid;
  v_missing integer;
BEGIN
  IF p_tenant_id IS NULL OR NOT (p_tenant_id = ANY (app.tenant_ids()) OR app.scope_all()) THEN
    RAISE EXCEPTION 'franchise.permission_denied: the tenant is not in the caller''s scope'
      USING ERRCODE = '42501';
  END IF;
  IF p_to_status IS NULL OR p_to_status NOT IN ('contracted', 'active', 'reinstate') THEN
    RETURN v_blockers;
  END IF;

  SELECT c.version_id, c.expired INTO v_version, v_expired
    FROM franchise.current_agreement_version(p_tenant_id) c;
  IF v_version IS NULL OR v_expired THEN
    v_blockers := v_blockers || 'franchise.activation_agreement_unsigned'::text;
  END IF;
  IF p_to_status = 'contracted' THEN
    RETURN v_blockers;
  END IF;
  -- Reinstatement (`suspended -> active`) needs the same current agreement
  -- and approved, funded teach-out plan as activation (owner answer on PR
  -- #92, taken under standing authority); the onboarding itself is done.
  IF p_to_status = 'reinstate' THEN
    IF NOT EXISTS (SELECT 1 FROM franchise.teach_out_plans p
                    WHERE p.tenant_id = p_tenant_id AND p.status IN ('approved', 'active')) THEN
      v_blockers := v_blockers || 'franchise.activation_teach_out_unapproved'::text;
    ELSIF NOT franchise.teach_out_funded(p_tenant_id) THEN
      v_blockers := v_blockers || 'franchise.activation_teach_out_unfunded'::text;
    END IF;
    -- Separation of duties over the current plan only (commit security
    -- review of PR #92): the requester neither approved it nor decided its
    -- funding; the approver neither prepared it nor submitted its funding.
    -- Earlier onboarding work does not block a reinstatement.
    IF p_requester IS NOT NULL AND EXISTS (
         SELECT 1 FROM franchise.teach_out_plans p
          WHERE p.tenant_id = p_tenant_id AND p.status IN ('approved', 'active')
            AND (p.approved_by = p_requester
                 OR EXISTS (SELECT 1 FROM franchise.teach_out_funding_checks f
                             WHERE f.tenant_id = p.tenant_id AND f.plan_id = p.id
                               AND f.checked_by = p_requester))) THEN
      v_blockers := v_blockers || 'franchise.activation_requester_is_checker'::text;
    END IF;
    IF p_approver IS NOT NULL AND EXISTS (
         SELECT 1 FROM franchise.teach_out_plans p
          WHERE p.tenant_id = p_tenant_id AND p.status IN ('approved', 'active')
            AND (p.prepared_by = p_approver
                 OR EXISTS (SELECT 1 FROM franchise.teach_out_funding_checks f
                             WHERE f.tenant_id = p.tenant_id AND f.plan_id = p.id
                               AND f.submitted_by = p_approver))) THEN
      v_blockers := v_blockers || 'franchise.activation_approver_is_preparer'::text;
    END IF;
    RETURN v_blockers;
  END IF;

  -- FMS-05: the approved application the tenant came from, every check passed.
  SELECT a.id INTO v_application FROM franchise.applications a
   WHERE a.tenant_id = app.hq_tenant_id() AND a.created_tenant_id = p_tenant_id
     AND a.status = 'approved';
  IF v_application IS NULL
     OR (SELECT pg_catalog.count(*) FROM franchise.due_diligence_checks d
          WHERE d.tenant_id = app.hq_tenant_id() AND d.application_id = v_application
            AND d.status = 'passed') < 4 THEN
    v_blockers := v_blockers || 'franchise.activation_due_diligence_incomplete'::text;
  END IF;

  -- FMS-07 and the HEF items: every item done, or not applicable where allowed.
  SELECT pg_catalog.count(*) INTO v_missing
    FROM pg_catalog.unnest(franchise.onboarding_task_codes()) AS required(code)
   WHERE NOT EXISTS (SELECT 1 FROM franchise.current_onboarding_tasks(p_tenant_id) t
                      WHERE t.code = required.code AND t.status IN ('done', 'not_applicable'));
  IF v_missing > 0 THEN
    v_blockers := v_blockers || 'franchise.activation_checklist_incomplete'::text;
  END IF;
  -- Training lapses and staff join after the item is recorded: at
  -- activation every current staff member still needs a current passed
  -- training check, and there is at least one (OPS-05; domain and commit
  -- security reviews). The memberships come from a core definer, ids only.
  IF (pg_catalog.cardinality(core.current_staff_membership_ids(p_tenant_id)) = 0
      OR EXISTS (SELECT 1
                   FROM pg_catalog.unnest(core.current_staff_membership_ids(p_tenant_id)) AS m(id)
                  WHERE NOT EXISTS (SELECT 1 FROM franchise.current_staff_checks(p_tenant_id) s
                                     WHERE s.membership_id = m.id AND s.kind = 'training'
                                       AND s.outcome = 'passed')))
     AND NOT ('franchise.activation_checklist_incomplete' = ANY (v_blockers)) THEN
    v_blockers := v_blockers || 'franchise.activation_checklist_incomplete'::text;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM franchise.tenant_domains d
                  WHERE d.tenant_id = p_tenant_id AND d.status = 'verified') THEN
    v_blockers := v_blockers || 'franchise.activation_domain_unverified'::text;
  END IF;

  -- HEF-12, go-live gate (a), Decisions 18 and 37.
  IF NOT EXISTS (SELECT 1 FROM franchise.teach_out_plans p
                  WHERE p.tenant_id = p_tenant_id AND p.status IN ('approved', 'active')) THEN
    v_blockers := v_blockers || 'franchise.activation_teach_out_unapproved'::text;
  ELSIF NOT franchise.teach_out_funded(p_tenant_id) THEN
    v_blockers := v_blockers || 'franchise.activation_teach_out_unfunded'::text;
  END IF;

  -- The requester did not check the funding evidence or approve the plan
  -- (task 21 "funding evidence checked by the requester").
  IF p_requester IS NOT NULL AND (
       EXISTS (SELECT 1 FROM franchise.teach_out_funding_checks f
                WHERE f.tenant_id = p_tenant_id AND f.checked_by = p_requester)
       OR EXISTS (SELECT 1 FROM franchise.teach_out_plans p
                   WHERE p.tenant_id = p_tenant_id AND p.approved_by = p_requester)) THEN
    v_blockers := v_blockers || 'franchise.activation_requester_is_checker'::text;
  END IF;

  -- Four eyes: the second person of the activation prepared none of it.
  IF p_approver IS NOT NULL AND (
       EXISTS (SELECT 1 FROM franchise.onboarding_tasks t
                WHERE t.tenant_id = p_tenant_id AND t.recorded_by = p_approver)
       OR EXISTS (SELECT 1 FROM franchise.staff_checks s
                   WHERE s.tenant_id = p_tenant_id AND s.recorded_by = p_approver)
       OR EXISTS (SELECT 1 FROM franchise.tenant_domains d
                   WHERE d.tenant_id = p_tenant_id
                     AND (d.added_by = p_approver OR d.verified_by = p_approver
                          OR d.revoked_by = p_approver))
       OR EXISTS (SELECT 1 FROM franchise.teach_out_plans p
                   WHERE p.tenant_id = p_tenant_id AND p.status IN ('approved', 'active')
                     AND p.prepared_by = p_approver)
       OR EXISTS (SELECT 1 FROM franchise.teach_out_funding_checks f
                   WHERE f.tenant_id = p_tenant_id AND f.submitted_by = p_approver)) THEN
    v_blockers := v_blockers || 'franchise.activation_approver_is_preparer'::text;
  END IF;
  RETURN v_blockers;
END
$fn$;
COMMENT ON FUNCTION franchise.lifecycle_blockers(uuid, text, uuid, uuid) IS
  'Missing franchise preconditions of contracting or activating a franchise, as codes (FMS-05..07, HEF-12, task 21).';

-- Whether a funding re-check has waited more than 14 days without a decided
-- funding check of the current plan since it was opened (owner answer on PR
-- #92: an unanswered re-check fails safe). Runs as the caller.
CREATE FUNCTION franchise.teach_out_recheck_overdue(p_tenant_id uuid) RETURNS boolean
  LANGUAGE plpgsql
  STABLE
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  RETURN EXISTS (
    SELECT 1 FROM franchise.teach_out_rechecks r
     WHERE r.tenant_id = p_tenant_id
       AND r.opened_at <= pg_catalog.now() - interval '14 days'
       AND NOT EXISTS (
             SELECT 1 FROM franchise.teach_out_funding_checks f
               JOIN franchise.teach_out_plans p ON p.tenant_id = f.tenant_id AND p.id = f.plan_id
              WHERE f.tenant_id = r.tenant_id AND p.status IN ('approved', 'active')
                AND f.status IN ('sufficient', 'shortfall', 'evidence_rejected')
                AND f.submitted_at >= r.opened_at));
END
$fn$;
COMMENT ON FUNCTION franchise.teach_out_recheck_overdue(uuid) IS
  'A funding re-check unanswered for more than 14 days (owner answer on PR #92).';

-- The teach-out step of the enrollment gate (Decisions 44): NULL when the
-- franchise's teach-out is funded and no re-check is more than 14 days
-- unanswered, else a fixed code. A shortfall blocks
-- new enrolment only; nothing here touches existing students (FMS-08,
-- REG-06). Answers for any caller, an applicant included, with a code only.
CREATE FUNCTION franchise.teach_out_refusal(p_tenant_id uuid) RETURNS text
  LANGUAGE plpgsql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF p_tenant_id IS NULL THEN
    RETURN 'franchise.teach_out_unfunded';
  END IF;
  IF NOT franchise.teach_out_funded(p_tenant_id) THEN
    RETURN 'franchise.teach_out_unfunded';
  END IF;
  IF franchise.teach_out_recheck_overdue(p_tenant_id) THEN
    RETURN 'franchise.teach_out_recheck_overdue';
  END IF;
  RETURN NULL;
END
$fn$;
COMMENT ON FUNCTION franchise.teach_out_refusal(uuid) IS
  'NULL when the franchise''s teach-out is funded, else franchise.teach_out_unfunded (HEF-12, Decisions 44).';

-- ---------------------------------------------------------------------------
-- The funding re-check job (Decisions 44; definers, owner fn_franchise_onboarding)
-- ---------------------------------------------------------------------------

-- Franchises whose teach-out is funded now, with the funding check that
-- made it so: the job opens a re-check when a term has started since that
-- check, or enrolment has risen more than 20% above its count. Ids, times
-- and counts only.
CREATE FUNCTION franchise.teach_out_recheck_candidates()
  RETURNS TABLE (tenant_id uuid, check_id uuid, submitted_at timestamptz, enrolled_count integer)
  LANGUAGE plpgsql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  RETURN QUERY
  SELECT l.tenant_id, l.id, l.submitted_at, l.enrolled_count
    FROM (SELECT DISTINCT ON (f.tenant_id) f.tenant_id, f.id, f.submitted_at, f.enrolled_count,
                 f.status
            FROM franchise.teach_out_funding_checks f
            JOIN franchise.teach_out_plans p ON p.tenant_id = f.tenant_id AND p.id = f.plan_id
           WHERE p.status IN ('approved', 'active')
             AND f.status IN ('sufficient', 'shortfall', 'evidence_rejected')
           ORDER BY f.tenant_id, f.submitted_at DESC, f.id DESC) l
   WHERE l.status = 'sufficient';
END
$fn$;
COMMENT ON FUNCTION franchise.teach_out_recheck_candidates() IS
  'Funded franchises and their last sufficient funding check, for the re-check job (Decisions 44).';

-- Opens one re-check of a franchise's funding for one trigger: a term
-- start (the session id) or an enrolment rise (the funding check it rose
-- against). Returns false when that trigger already opened one (the job
-- reruns safely). Writes an audit event on the franchise's stream.
CREATE FUNCTION franchise.open_teach_out_recheck(p_tenant_id uuid, p_trigger text,
                                                 p_trigger_ref uuid, p_enrolled_count integer)
  RETURNS boolean
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_id uuid;
BEGIN
  IF p_tenant_id IS NULL OR p_trigger_ref IS NULL
     OR p_trigger IS NULL OR p_trigger NOT IN ('term_start', 'enrolment_rise')
     OR (p_enrolled_count IS NOT NULL AND p_enrolled_count < 0) THEN
    RAISE EXCEPTION 'franchise.recheck_invalid: a tenant, a known trigger and its reference are required'
      USING ERRCODE = '22023';
  END IF;
  INSERT INTO franchise.teach_out_rechecks (tenant_id, trigger, trigger_ref, enrolled_count)
  VALUES (p_tenant_id, p_trigger, p_trigger_ref, p_enrolled_count)
  ON CONFLICT (tenant_id, trigger, trigger_ref) DO NOTHING
  RETURNING id INTO v_id;
  IF v_id IS NULL THEN
    RETURN false;
  END IF;
  INSERT INTO audit.events (tenant_id, occurred_at, schema_version, category, action, outcome,
                            reason_code, actor_type, target_type, target_id, target_tenant_id)
  VALUES (p_tenant_id, pg_catalog.now(), 1, 'admin', 'franchise.teach_out_recheck.opened',
          'success', p_trigger, 'system', 'franchise.teach_out_recheck', v_id, p_tenant_id);
  RETURN true;
END
$fn$;
COMMENT ON FUNCTION franchise.open_teach_out_recheck(uuid, text, uuid, integer) IS
  'Opens one funding re-check per trigger and franchise, audited (Decisions 44).';

-- ---------------------------------------------------------------------------
-- The timeline (owner fn_franchise_history)
-- ---------------------------------------------------------------------------

-- Every domain, plan and funding-check status, the first included, joins
-- franchise.status_history with the caller as the actor (D8). A write
-- without a person (the table owner) records nothing.
CREATE FUNCTION franchise.record_onboarding_status() RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_me uuid := app.person_id();
BEGIN
  IF TG_TABLE_SCHEMA <> 'franchise'
     OR TG_TABLE_NAME NOT IN ('tenant_domains', 'teach_out_plans', 'teach_out_funding_checks')
     OR v_me IS NULL THEN
    RETURN NULL;
  END IF;
  INSERT INTO franchise.status_history (tenant_id, entity_type, entity_id, from_status, to_status,
                                        actor_type, actor_id)
  VALUES (NEW.tenant_id,
          CASE TG_TABLE_NAME WHEN 'tenant_domains' THEN 'franchise.tenant_domain'
                             WHEN 'teach_out_plans' THEN 'franchise.teach_out_plan'
                             ELSE 'franchise.teach_out_funding_check' END,
          NEW.id, CASE WHEN TG_OP = 'UPDATE' THEN OLD.status END, NEW.status, 'person', v_me);
  RETURN NULL;
END
$fn$;
COMMENT ON FUNCTION franchise.record_onboarding_status() IS
  'AFTER trigger: a domain, teach-out plan or funding-check status joins franchise.status_history (D8).';

REVOKE ALL ON FUNCTION
  franchise.onboarding_writer(oid, uuid),
  franchise.onboarding_task_codes(),
  franchise.check_onboarding_task(),
  franchise.current_onboarding_tasks(uuid),
  franchise.check_staff_check(),
  franchise.current_staff_checks(uuid),
  franchise.check_tenant_domain(),
  franchise.check_domain_unique(),
  franchise.check_teach_out_plan(),
  franchise.check_funding_check(),
  franchise.teach_out_funded(uuid),
  franchise.teach_out_recheck_overdue(uuid),
  franchise.lifecycle_blockers(uuid, text, uuid, uuid),
  franchise.teach_out_refusal(uuid),
  franchise.teach_out_recheck_candidates(),
  franchise.open_teach_out_recheck(uuid, text, uuid, integer),
  franchise.record_onboarding_status()
  FROM PUBLIC;
-- The helpers run as the writing role inside the invoker triggers and as
-- the owner inside the definers.
GRANT EXECUTE ON FUNCTION franchise.onboarding_writer(oid, uuid) TO app_api;
GRANT EXECUTE ON FUNCTION franchise.current_staff_checks(uuid) TO app_api, fn_franchise_onboarding;
GRANT EXECUTE ON FUNCTION franchise.current_onboarding_tasks(uuid),
  franchise.onboarding_task_codes(), franchise.teach_out_funded(uuid),
  franchise.teach_out_recheck_overdue(uuid)
  TO app_api, fn_franchise_onboarding;
GRANT EXECUTE ON FUNCTION franchise.current_agreement_version(uuid) TO fn_franchise_onboarding;
