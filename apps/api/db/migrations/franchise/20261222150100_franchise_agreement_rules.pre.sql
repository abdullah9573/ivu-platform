-- The trigger and read functions of the franchise agreement tables
-- (Milestone 1 task 20; FMS-02, FMS-03, FMS-06; data model 2.4; decision
-- log 2026-12-22). They set a search_path, so they live in a file of their
-- own (migration-safety rule on files that change one); the tables and the
-- triggers that run them are in 20261222150200. PL/pgSQL bodies are checked
-- when they first run, so the functions may come before the tables.
--
-- The rules, for every writer but the table owner (a reviewed migration or
-- a repair):
--
-- * Only HQ writes agreements: the caller's scope holds the HQ tenant
--   (franchise staff never have it) and the franchise tenant (the policies
--   say the same; the route checks `franchise.agreement.approve`).
-- * An agreement names the approved application its franchise tenant was
--   created from; one agreement per franchise.
-- * A version starts as a draft with the next number; one draft at a time.
--   Its terms, programs, services and territory rights change only while it
--   is a draft without signed evidence and without approvals; its signed
--   evidence (a checked upload, recorded through the ESignatureProvider
--   port) only while no one has approved it. A draft that will not be
--   signed is withdrawn; a withdrawn version never changes again.
-- * Two different HQ people, neither the preparer nor the evidence
--   recorder (four eyes), approve a draft that has evidence, at least one
--   program and one territory right (milestone Q-19: upload plus two HQ
--   approvals). The draft is signed only with both; a signed version never
--   changes again (FMS-06), and neither do its parts.
-- * An online-only franchise has no centre service (FMS-02).
-- * Territory rights: an exclusive right of one franchise never overlaps in
--   time any right of another franchise on the same area, an ancestor or a
--   descendant, and a right never overlaps another franchise's exclusive
--   right that way (FMS-03). Checked under the advisory lock of the
--   area tree's root (key 15), by a definer trigger that runs for every
--   writer and sees every franchise's rights. Rights of withdrawn drafts
--   and of signed versions after a later signed version starts reserve
--   nothing.
-- * A draft that will not be signed is withdrawn; it never changes again.
--
-- migration-safety: allow GRANT, SECURITY_DEFINER -- reason: REVOKE ALL ... FROM PUBLIC on the trigger and read functions (triggers run them without an EXECUTE check; FUNCTION_GRANTS lists every grantee); the overlap trigger and the gate read are definers handed to the NOLOGIN fn_franchise_agreements, the timeline trigger to fn_franchise_history, in 20261222150200 (D3)

-- ---------------------------------------------------------------------------
-- Shared checks (invoker)
-- ---------------------------------------------------------------------------

-- The table owner passes; every other writer needs a signed-in person whose
-- scope holds HQ and the row's tenant.
CREATE FUNCTION franchise.agreement_writer(p_relid oid, p_tenant_id uuid) RETURNS boolean
  LANGUAGE plpgsql
  STABLE
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF CURRENT_USER = (SELECT pg_catalog.pg_get_userbyid(c.relowner)
                       FROM pg_catalog.pg_class c WHERE c.oid = p_relid) THEN
    RETURN false;
  END IF;
  IF app.person_id() IS NULL
     OR NOT (app.hq_tenant_id() = ANY (app.tenant_ids()))
     OR NOT (p_tenant_id = ANY (app.tenant_ids())) THEN
    RAISE EXCEPTION 'franchise.permission_denied: HQ staff write franchise agreements'
      USING ERRCODE = '42501';
  END IF;
  RETURN true;
END
$fn$;
COMMENT ON FUNCTION franchise.agreement_writer(oid, uuid) IS
  'False for the table owner; true for an HQ person with the tenant in scope; refuses anyone else (task 20).';

-- Locks a version for a change of its parts and returns it, or refuses
-- unless it is a draft without signed evidence and without approvals: the
-- signed document shows the programs, services and rights, so they never
-- change after it is recorded (security review of task 20). The row lock
-- serialises the part writes, approvals and signing of one version.
CREATE FUNCTION franchise.lock_open_version(p_tenant_id uuid, p_version_id uuid)
  RETURNS TABLE (franchise_type text, effective_from date, expires_on date)
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_status text;
  v_file uuid;
BEGIN
  SELECT v.status, v.signed_file_id, v.franchise_type, v.effective_from, v.expires_on
    INTO v_status, v_file, franchise_type, effective_from, expires_on
    FROM franchise.agreement_versions v
   WHERE v.tenant_id = p_tenant_id AND v.id = p_version_id
     FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'franchise.permission_denied: the version is not in the caller''s scope'
      USING ERRCODE = '42501';
  END IF;
  IF v_status = 'withdrawn' THEN
    RAISE EXCEPTION 'franchise.agreement_version_withdrawn: a withdrawn draft never changes'
      USING ERRCODE = '23514';
  END IF;
  IF v_status <> 'draft' THEN
    RAISE EXCEPTION 'franchise.agreement_version_signed: a signed version never changes (FMS-06)'
      USING ERRCODE = '23514';
  END IF;
  IF v_file IS NOT NULL OR EXISTS (
       SELECT 1 FROM franchise.agreement_approvals a
        WHERE a.tenant_id = p_tenant_id AND a.agreement_version_id = p_version_id) THEN
    RAISE EXCEPTION 'franchise.agreement_version_locked: a draft with signed evidence or approvals does not change'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEXT;
END
$fn$;
COMMENT ON FUNCTION franchise.lock_open_version(uuid, uuid) IS
  'Locks a draft version without signed evidence or approvals, or refuses (FMS-06, task 20).';

-- ---------------------------------------------------------------------------
-- agreements
-- ---------------------------------------------------------------------------

CREATE FUNCTION franchise.check_agreement_change() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF NOT franchise.agreement_writer(TG_RELID, NEW.tenant_id) THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'draft' OR NEW.created_by IS DISTINCT FROM app.person_id()
       OR NEW.row_version <> 1 THEN
      RAISE EXCEPTION 'franchise.agreement_start: an agreement starts as a draft by the caller'
        USING ERRCODE = '23514';
    END IF;
    -- The approved application this franchise tenant was created from
    -- (FMS-05: no contract without passed due diligence). Read under the
    -- caller's row-level security: an application HQ cannot see is refused.
    IF NOT EXISTS (SELECT 1 FROM franchise.applications a
                    WHERE a.tenant_id = app.hq_tenant_id() AND a.id = NEW.application_id
                      AND a.status = 'approved' AND a.created_tenant_id = NEW.tenant_id) THEN
      RAISE EXCEPTION 'franchise.agreement_application_invalid: the franchise has no approved application'
        USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.application_id IS DISTINCT FROM OLD.application_id
     OR NEW.created_by IS DISTINCT FROM OLD.created_by
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'franchise.agreement_fixed: what an agreement is never changes'
      USING ERRCODE = '23514';
  END IF;
  IF NEW.status IS DISTINCT FROM OLD.status THEN
    -- Task 20 signs; activation (task 21), expiry and termination (tasks
    -- 50 to 52) add their steps here.
    IF NOT (OLD.status = 'draft' AND NEW.status = 'signed' AND EXISTS (
              SELECT 1 FROM franchise.agreement_versions v
               WHERE v.tenant_id = NEW.tenant_id AND v.agreement_id = NEW.id
                 AND v.status = 'signed')) THEN
      RAISE EXCEPTION 'franchise.agreement_transition_invalid: % -> % is not allowed',
        OLD.status, NEW.status
        USING ERRCODE = '22023';
    END IF;
  END IF;
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION franchise.check_agreement_change() IS
  'Row trigger before writes: HQ writes agreements; draft -> signed only with a signed version (FMS-06).';

-- ---------------------------------------------------------------------------
-- agreement versions
-- ---------------------------------------------------------------------------

CREATE FUNCTION franchise.check_agreement_version_change() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_me uuid := app.person_id();
  v_agreement_status text;
  v_next integer;
  v_terms_changed boolean;
  v_evidence_changed boolean;
BEGIN
  IF NOT franchise.agreement_writer(TG_RELID, NEW.tenant_id) THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'INSERT' THEN
    SELECT a.status INTO v_agreement_status FROM franchise.agreements a
     WHERE a.tenant_id = NEW.tenant_id AND a.id = NEW.agreement_id
       FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'franchise.permission_denied: the agreement is not in the caller''s scope'
        USING ERRCODE = '42501';
    END IF;
    IF v_agreement_status IN ('expired', 'terminated') THEN
      RAISE EXCEPTION 'franchise.agreement_ended: an ended agreement takes no new version'
        USING ERRCODE = '23514';
    END IF;
    SELECT COALESCE(pg_catalog.max(v.version_no), 0) + 1 INTO v_next
      FROM franchise.agreement_versions v
     WHERE v.tenant_id = NEW.tenant_id AND v.agreement_id = NEW.agreement_id;
    IF NEW.version_no IS DISTINCT FROM v_next OR NEW.status <> 'draft'
       OR NEW.prepared_by IS DISTINCT FROM v_me OR NEW.row_version <> 1
       OR NEW.signed_file_id IS NOT NULL OR NEW.signed_at IS NOT NULL THEN
      RAISE EXCEPTION 'franchise.agreement_version_start: a version starts as the next unsigned draft by the caller'
        USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;

  IF OLD.status = 'signed' THEN
    RAISE EXCEPTION 'franchise.agreement_version_signed: a signed version never changes (FMS-06)'
      USING ERRCODE = '23514';
  END IF;
  IF OLD.status = 'withdrawn' THEN
    RAISE EXCEPTION 'franchise.agreement_version_withdrawn: a withdrawn draft never changes'
      USING ERRCODE = '23514';
  END IF;
  IF NEW.agreement_id IS DISTINCT FROM OLD.agreement_id
     OR NEW.version_no IS DISTINCT FROM OLD.version_no
     OR NEW.prepared_by IS DISTINCT FROM OLD.prepared_by
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'franchise.agreement_fixed: what a version is never changes'
      USING ERRCODE = '23514';
  END IF;
  v_terms_changed := NEW.franchise_type IS DISTINCT FROM OLD.franchise_type
    OR NEW.effective_from IS DISTINCT FROM OLD.effective_from
    OR NEW.expires_on IS DISTINCT FROM OLD.expires_on
    OR NEW.renewal_notice_days IS DISTINCT FROM OLD.renewal_notice_days
    OR NEW.sub_franchising_allowed IS DISTINCT FROM OLD.sub_franchising_allowed;
  v_evidence_changed := NEW.signed_file_id IS DISTINCT FROM OLD.signed_file_id
    OR NEW.signature_provider IS DISTINCT FROM OLD.signature_provider
    OR NEW.signature_reference IS DISTINCT FROM OLD.signature_reference
    OR NEW.evidence_recorded_by IS DISTINCT FROM OLD.evidence_recorded_by
    OR NEW.evidence_recorded_at IS DISTINCT FROM OLD.evidence_recorded_at;

  IF v_terms_changed OR v_evidence_changed THEN
    IF NEW.status <> 'draft' THEN
      RAISE EXCEPTION 'franchise.agreement_version_locked: terms and evidence change only on a draft'
        USING ERRCODE = '23514';
    END IF;
    IF EXISTS (SELECT 1 FROM franchise.agreement_approvals a
                WHERE a.tenant_id = NEW.tenant_id AND a.agreement_version_id = NEW.id) THEN
      RAISE EXCEPTION 'franchise.agreement_version_locked: an approved draft does not change'
        USING ERRCODE = '23514';
    END IF;
    -- New terms need new evidence: the signed document shows the terms.
    IF v_terms_changed AND NEW.signed_file_id IS NOT NULL THEN
      RAISE EXCEPTION 'franchise.agreement_version_locked: the terms of a draft with signed evidence do not change'
        USING ERRCODE = '23514';
    END IF;
    IF v_evidence_changed AND NEW.signed_file_id IS NOT NULL
       AND NEW.evidence_recorded_by IS DISTINCT FROM v_me THEN
      RAISE EXCEPTION 'franchise.permission_denied: the caller records the evidence'
        USING ERRCODE = '42501';
    END IF;
    -- Every right stays inside the term (domain review of task 20).
    IF EXISTS (SELECT 1 FROM franchise.territory_rights r
                WHERE r.tenant_id = NEW.tenant_id AND r.agreement_version_id = NEW.id
                  AND (r.valid_from < (NEW.effective_from::timestamp AT TIME ZONE 'UTC')
                       OR r.valid_to > ((NEW.expires_on + 1)::timestamp AT TIME ZONE 'UTC'))) THEN
      RAISE EXCEPTION 'franchise.territory_right_outside_term: a right lies inside the agreement term'
        USING ERRCODE = '23514';
    END IF;
    -- FMS-02: an online-only franchise runs no centre.
    IF NEW.franchise_type = 'online' AND EXISTS (
         SELECT 1 FROM franchise.agreement_services s
          WHERE s.tenant_id = NEW.tenant_id AND s.agreement_version_id = NEW.id
            AND s.service_code = 'centre_operations') THEN
      RAISE EXCEPTION 'franchise.service_not_permitted: an online-only franchise runs no centre (FMS-02)'
        USING ERRCODE = '23514';
    END IF;
  END IF;

  -- A draft that will not be signed is withdrawn (domain review of task
  -- 20): it keeps its parts and approvals as history, stops reserving its
  -- territory rights and frees the agreement for a new draft.
  IF OLD.status = 'draft' AND NEW.status = 'withdrawn' THEN
    IF v_terms_changed OR v_evidence_changed OR NEW.signed_at IS NOT NULL THEN
      RAISE EXCEPTION 'franchise.agreement_transition_invalid: a withdrawal changes nothing else'
        USING ERRCODE = '22023';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.status IS DISTINCT FROM OLD.status THEN
    IF NOT (OLD.status = 'draft' AND NEW.status = 'signed') THEN
      RAISE EXCEPTION 'franchise.agreement_transition_invalid: % -> % is not allowed',
        OLD.status, NEW.status
        USING ERRCODE = '22023';
    END IF;
    IF NEW.signed_file_id IS NULL THEN
      RAISE EXCEPTION 'franchise.agreement_evidence_missing: a version is signed only with its signed document'
        USING ERRCODE = '23514';
    END IF;
    -- Every approval names the signed document being signed: a document
    -- swapped after an approval is never signed (commit security review).
    IF EXISTS (SELECT 1 FROM franchise.agreement_approvals a
                WHERE a.tenant_id = NEW.tenant_id AND a.agreement_version_id = NEW.id
                  AND a.signed_file_id IS DISTINCT FROM NEW.signed_file_id) THEN
      RAISE EXCEPTION 'franchise.version_conflict: an approval names another signed document'
        USING ERRCODE = '23514';
    END IF;
    -- Four eyes at signing too, whatever path wrote the approvals (security
    -- review): neither the preparer nor the evidence recorder approved.
    IF EXISTS (SELECT 1 FROM franchise.agreement_approvals a
                WHERE a.tenant_id = NEW.tenant_id AND a.agreement_version_id = NEW.id
                  AND (a.approver_person_id IN (NEW.prepared_by, NEW.evidence_recorded_by)
                       OR EXISTS (SELECT 1 FROM franchise.agreement_contributors c
                                   WHERE c.tenant_id = a.tenant_id
                                     AND c.agreement_version_id = a.agreement_version_id
                                     AND c.person_id = a.approver_person_id))) THEN
      RAISE EXCEPTION 'franchise.approver_is_preparer: the preparer or evidence recorder approved'
        USING ERRCODE = '42501';
    END IF;
    -- Two HQ approvals by two different people (milestone Q-19, FMS-06).
    IF (SELECT pg_catalog.count(DISTINCT a.approver_person_id) FROM franchise.agreement_approvals a
         WHERE a.tenant_id = NEW.tenant_id AND a.agreement_version_id = NEW.id) < 2 THEN
      RAISE EXCEPTION 'franchise.agreement_approvals_missing: two different HQ people approve a version'
        USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION franchise.check_agreement_version_change() IS
  'Row trigger before writes: versions start as drafts, change only before approval, and are signed with evidence and two approvals (FMS-06).';

-- ---------------------------------------------------------------------------
-- programs, services and territory rights of a version
-- ---------------------------------------------------------------------------

CREATE FUNCTION franchise.check_agreement_part_change() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_row record;
  v_type text;
  v_from date;
  v_to date;
BEGIN
  IF TG_OP = 'DELETE' THEN
    v_row := OLD;
  ELSE
    v_row := NEW;
  END IF;
  IF NOT franchise.agreement_writer(TG_RELID, v_row.tenant_id) THEN
    RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
  END IF;
  SELECT o.franchise_type, o.effective_from, o.expires_on INTO v_type, v_from, v_to
    FROM franchise.lock_open_version(v_row.tenant_id, v_row.agreement_version_id) o;
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  CASE TG_TABLE_NAME
    WHEN 'agreement_programs' THEN
      IF (SELECT pg_catalog.count(*) FROM franchise.agreement_programs p
           WHERE p.tenant_id = NEW.tenant_id AND p.agreement_version_id = NEW.agreement_version_id) >= 100 THEN
        RAISE EXCEPTION 'franchise.agreement_too_many_parts: at most 100 programs'
          USING ERRCODE = '23514';
      END IF;
    WHEN 'agreement_services' THEN
      IF NEW.service_code = 'centre_operations' AND v_type = 'online' THEN
        RAISE EXCEPTION 'franchise.service_not_permitted: an online-only franchise runs no centre (FMS-02)'
          USING ERRCODE = '23514';
      END IF;
    WHEN 'territory_rights' THEN
      IF NEW.created_by IS DISTINCT FROM app.person_id() THEN
        RAISE EXCEPTION 'franchise.permission_denied: the caller grants the right'
          USING ERRCODE = '42501';
      END IF;
      -- A right lies inside the version's term (UTC days, end exclusive).
      IF NEW.valid_from < (v_from::timestamp AT TIME ZONE 'UTC')
         OR NEW.valid_to > ((v_to + 1)::timestamp AT TIME ZONE 'UTC') THEN
        RAISE EXCEPTION 'franchise.territory_right_outside_term: a right lies inside the agreement term'
          USING ERRCODE = '23514';
      END IF;
      IF (SELECT pg_catalog.count(*) FROM franchise.territory_rights r
           WHERE r.tenant_id = NEW.tenant_id AND r.agreement_version_id = NEW.agreement_version_id) >= 100 THEN
        RAISE EXCEPTION 'franchise.agreement_too_many_parts: at most 100 territory rights'
          USING ERRCODE = '23514';
      END IF;
  END CASE;
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION franchise.check_agreement_part_change() IS
  'Row trigger before inserts and deletes: programs, services and rights change only on a draft without signed evidence or approvals (FMS-02, FMS-06).';

-- ---------------------------------------------------------------------------
-- approvals
-- ---------------------------------------------------------------------------

CREATE FUNCTION franchise.check_agreement_approval() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_status text;
  v_file uuid;
  v_preparer uuid;
  v_recorder uuid;
BEGIN
  IF NOT franchise.agreement_writer(TG_RELID, NEW.tenant_id) THEN
    RETURN NEW;
  END IF;
  SELECT v.status, v.signed_file_id, v.prepared_by, v.evidence_recorded_by
    INTO v_status, v_file, v_preparer, v_recorder
    FROM franchise.agreement_versions v
   WHERE v.tenant_id = NEW.tenant_id AND v.id = NEW.agreement_version_id
     FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'franchise.permission_denied: the version is not in the caller''s scope'
      USING ERRCODE = '42501';
  END IF;
  IF v_status <> 'draft' THEN
    RAISE EXCEPTION 'franchise.agreement_version_signed: only a draft takes an approval'
      USING ERRCODE = '23514';
  END IF;
  IF NEW.approver_person_id IS DISTINCT FROM app.person_id() THEN
    RAISE EXCEPTION 'franchise.permission_denied: the caller approves'
      USING ERRCODE = '42501';
  END IF;
  -- Four eyes (owner rule "follow industry standards and the SRS", as for
  -- catalog publication): whoever prepared the draft, changed its terms,
  -- programs, services or territory rights, or recorded its signed document
  -- never approves it, so two other people always approve (commit security
  -- review: every contributor is a preparer).
  IF NEW.approver_person_id = v_preparer OR NEW.approver_person_id = v_recorder
     OR EXISTS (SELECT 1 FROM franchise.agreement_contributors c
                 WHERE c.tenant_id = NEW.tenant_id
                   AND c.agreement_version_id = NEW.agreement_version_id
                   AND c.person_id = NEW.approver_person_id) THEN
    RAISE EXCEPTION 'franchise.approver_is_preparer: the preparer or evidence recorder does not approve'
      USING ERRCODE = '42501';
  END IF;
  IF v_file IS NULL THEN
    RAISE EXCEPTION 'franchise.agreement_evidence_missing: a version is approved with its signed document'
      USING ERRCODE = '23514';
  END IF;
  -- The approval names the document the approver reviewed (commit security
  -- review of task 20).
  IF NEW.signed_file_id IS DISTINCT FROM v_file THEN
    RAISE EXCEPTION 'franchise.version_conflict: the approval names another signed document'
      USING ERRCODE = '23514';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM franchise.agreement_programs p
                  WHERE p.tenant_id = NEW.tenant_id AND p.agreement_version_id = NEW.agreement_version_id)
     OR NOT EXISTS (SELECT 1 FROM franchise.territory_rights r
                     WHERE r.tenant_id = NEW.tenant_id
                       AND r.agreement_version_id = NEW.agreement_version_id) THEN
    RAISE EXCEPTION 'franchise.agreement_incomplete: a version names at least one program and one territory right'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION franchise.check_agreement_approval() IS
  'Row trigger before inserts: an HQ person approves a complete draft with signed evidence, once (FMS-06).';

-- ---------------------------------------------------------------------------
-- The current version (one definition for the gate and centre requests)
-- ---------------------------------------------------------------------------

-- The franchise's current agreement version: the signed version with the
-- highest number that has started (effective_from on or before today,
-- UTC) under a signed or active agreement. A later version replaces an
-- earlier one from its start; an expired current version is reported as
-- expired, never replaced by an older one (commit security review of task
-- 20). No row: no version has started. Runs as the caller: the gate's
-- definer reads every franchise, the centre-request trigger its own.
CREATE FUNCTION franchise.current_agreement_version(p_tenant_id uuid)
  RETURNS TABLE (version_id uuid, franchise_type text, expired boolean)
  LANGUAGE plpgsql
  STABLE
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  -- PL/pgSQL, so the body is checked when it first runs (the tables come in
  -- 20261222150200).
  RETURN QUERY
  SELECT v.id, v.franchise_type,
         v.expires_on < (pg_catalog.now() AT TIME ZONE 'UTC')::date
    FROM franchise.agreement_versions v
    JOIN franchise.agreements a ON a.tenant_id = v.tenant_id AND a.id = v.agreement_id
   WHERE v.tenant_id = p_tenant_id AND v.status = 'signed'
     AND a.status IN ('signed', 'active')
     AND v.effective_from <= (pg_catalog.now() AT TIME ZONE 'UTC')::date
   ORDER BY v.version_no DESC
   LIMIT 1;
END
$fn$;
COMMENT ON FUNCTION franchise.current_agreement_version(uuid) IS
  'The signed version with the highest number that has started, and whether it expired (FMS-06, task 20).';

-- ---------------------------------------------------------------------------
-- centre requests (FMS-02)
-- ---------------------------------------------------------------------------

-- A franchise asks for a centre only under a current signed agreement whose
-- type and services allow one: an online-only franchise is refused (FMS-02
-- "cannot schedule a physical centre without approval"; the approval is a
-- new agreement version of another type). Runs as the writing role, which
-- reads its own tenant's agreements.
CREATE FUNCTION franchise.check_centre_request() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_version_id uuid;
  v_type text;
  v_expired boolean;
BEGIN
  IF CURRENT_USER = (SELECT pg_catalog.pg_get_userbyid(c.relowner)
                       FROM pg_catalog.pg_class c WHERE c.oid = TG_RELID) THEN
    RETURN NEW;
  END IF;
  IF app.person_id() IS NULL OR NEW.requested_by IS DISTINCT FROM app.person_id()
     OR NEW.status <> 'submitted' THEN
    RAISE EXCEPTION 'franchise.centre_request_start: a request starts submitted by the caller'
      USING ERRCODE = '23514';
  END IF;
  SELECT c.version_id, c.franchise_type, c.expired INTO v_version_id, v_type, v_expired
    FROM franchise.current_agreement_version(NEW.tenant_id) c;
  IF v_version_id IS NULL OR v_expired OR v_type = 'online' OR NOT EXISTS (
       SELECT 1 FROM franchise.agreement_services s
        WHERE s.tenant_id = NEW.tenant_id AND s.agreement_version_id = v_version_id
          AND s.service_code = 'centre_operations') THEN
    RAISE EXCEPTION 'franchise.centre_not_permitted: the agreement permits no centre (FMS-02)'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION franchise.check_centre_request() IS
  'Row trigger before inserts: a centre request needs a current agreement that permits a centre (FMS-02).';

-- ---------------------------------------------------------------------------
-- Definers
-- ---------------------------------------------------------------------------

-- FMS-03 overlap check, for every writer (the table owner too). A definer
-- owned by fn_franchise_agreements, which reads every franchise's rights;
-- it answers only with a refusal code. Draft rights count too: a right is
-- reserved from the moment it is granted, so two drafts cannot both be
-- approved with conflicting rights.
CREATE FUNCTION franchise.check_territory_overlap() RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_root uuid;
BEGIN
  IF TG_TABLE_SCHEMA <> 'franchise' OR TG_TABLE_NAME <> 'territory_rights' THEN
    RETURN NULL;
  END IF;
  -- The lock-then-read below is sound only under read committed, where each
  -- statement takes a new snapshot; a repeatable-read or serializable
  -- transaction would read from before the lock and miss a conflicting
  -- right (domain review of task 20: this trigger is the only wall).
  IF pg_catalog.current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'franchise.territory_check_isolation: territory rights are granted under read committed only'
      USING ERRCODE = '25001';
  END IF;
  -- The root of the area's tree: every ancestor and descendant shares it,
  -- whatever country codes the reference data gives them (security review
  -- of task 20).
  SELECT c.ancestor_id INTO v_root FROM franchise.territory_closure c
   WHERE c.descendant_id = NEW.territory_id
   ORDER BY c.depth DESC
   LIMIT 1;
  IF v_root IS NULL THEN
    RAISE EXCEPTION 'franchise.territory_unknown: unknown territory' USING ERRCODE = '23503';
  END IF;
  -- Key 15 (apps/api/AGENTS.md): the rights of one area tree are checked
  -- one at a time, so two parallel grants cannot both pass. Every
  -- statement below takes a new snapshot (read committed), so it sees the
  -- rights committed by the transaction it waited for.
  PERFORM pg_catalog.pg_advisory_xact_lock(73868515, pg_catalog.hashtext(v_root::text));
  -- A right reserves its area while its version is a draft, or is signed
  -- and not yet replaced: a later signed version of the same agreement
  -- ends it at that version's start. Withdrawn drafts reserve nothing
  -- (domain review of task 20).
  IF EXISTS (
    SELECT 1
      FROM franchise.territory_rights r
      JOIN franchise.agreement_versions v
        ON v.tenant_id = r.tenant_id AND v.id = r.agreement_version_id
      JOIN franchise.territory_closure c
        ON (c.ancestor_id = r.territory_id AND c.descendant_id = NEW.territory_id)
        OR (c.ancestor_id = NEW.territory_id AND c.descendant_id = r.territory_id)
      CROSS JOIN LATERAL (
        SELECT LEAST(r.valid_to, (
                 SELECT pg_catalog.min(n.effective_from)::timestamp AT TIME ZONE 'UTC'
                   FROM franchise.agreement_versions n
                  WHERE n.tenant_id = v.tenant_id AND n.agreement_id = v.agreement_id
                    AND n.status = 'signed' AND n.version_no > v.version_no)) AS reserved_to
      ) e
     WHERE r.tenant_id <> NEW.tenant_id
       AND v.status IN ('draft', 'signed')
       AND (r.exclusivity = 'exclusive' OR NEW.exclusivity = 'exclusive')
       AND e.reserved_to > r.valid_from
       AND pg_catalog.tstzrange(r.valid_from, e.reserved_to)
           OPERATOR(pg_catalog.&&) pg_catalog.tstzrange(NEW.valid_from, NEW.valid_to)) THEN
    RAISE EXCEPTION 'franchise.territory_conflict: an exclusive right overlaps another franchise''s right (FMS-03)'
      USING ERRCODE = '23P01';
  END IF;
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION franchise.check_territory_overlap() IS
  'Row trigger before inserts: refuses an exclusive right that overlaps another franchise''s right on the area, an ancestor or a descendant (FMS-03).';

-- The agreement half of the enrollment gate (task 16): why this franchise
-- may not sell or enrol this program here now, or NULL. The caller passes
-- the franchise whose agreement governs (core.governing_franchise_id(),
-- read in its own transaction, D9). A definer owned by
-- fn_franchise_agreements: an applicant is not in the franchise's scope;
-- the answer is a code only. Fails closed, in this order:
-- 1. the current version (franchise.current_agreement_version()): none
--    started, or the current one expired (SRS §29: an expired agreement
--    blocks new enrollment; never an older version instead);
-- 2. the program is listed;
-- 3. an online-only franchise sells online delivery only (FMS-02);
-- 4. FMS-03, the right that covers the place, current now: for a named
--    territory the nearest right on it or an ancestor; for a country-wide
--    sale, delivery at a centre (centres have no area yet; Phase 4,
--    OPS-04) and online delivery a right on the country's root area (the
--    area whose code is the country code). For
--    online delivery that right's online recruitment rule must allow it
--    (commit security review of task 20).
CREATE FUNCTION franchise.agreement_refusal(
  p_franchise_id uuid,
  p_program_id uuid,
  p_delivery_country text,
  p_delivery_mode text,
  p_location_type text,
  p_location_ref text
) RETURNS text
  LANGUAGE plpgsql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_now timestamptz := pg_catalog.now();
  v_version_id uuid;
  v_type text;
  v_expired boolean;
  v_place uuid;
  v_rule text;
BEGIN
  IF p_franchise_id IS NULL OR p_program_id IS NULL OR p_delivery_country IS NULL
     OR p_delivery_mode IS NULL OR p_location_type IS NULL OR p_location_ref IS NULL THEN
    RETURN 'franchise.agreement_missing';
  END IF;
  SELECT c.version_id, c.franchise_type, c.expired INTO v_version_id, v_type, v_expired
    FROM franchise.current_agreement_version(p_franchise_id) c;
  IF v_version_id IS NULL THEN
    RETURN 'franchise.agreement_missing';
  END IF;
  IF v_expired THEN
    RETURN 'franchise.agreement_expired';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM franchise.agreement_programs p
                  WHERE p.tenant_id = p_franchise_id AND p.agreement_version_id = v_version_id
                    AND p.program_id = p_program_id) THEN
    RETURN 'franchise.program_not_in_agreement';
  END IF;
  IF v_type = 'online' AND p_delivery_mode <> 'online' THEN
    RETURN 'franchise.delivery_mode_not_permitted';
  END IF;
  -- The place: the named area, or the country's root area.
  IF p_location_type = 'territory' THEN
    SELECT t.id INTO v_place FROM franchise.territories t
     WHERE t.country_code = p_delivery_country AND t.area_code = p_location_ref;
  ELSE
    SELECT t.id INTO v_place FROM franchise.territories t
     WHERE t.country_code = p_delivery_country AND t.parent_id IS NULL
       AND t.area_code = p_delivery_country;
  END IF;
  -- The nearest current right on the place or an ancestor; of two rights
  -- on one area, a 'not_allowed' rule wins (fail closed).
  SELECT r.online_recruitment_rule INTO v_rule
    FROM franchise.territory_closure c
    JOIN franchise.territory_rights r ON r.territory_id = c.ancestor_id
   WHERE c.descendant_id = v_place
     AND r.tenant_id = p_franchise_id AND r.agreement_version_id = v_version_id
     AND r.valid_from <= v_now AND r.valid_to > v_now
   ORDER BY c.depth, r.online_recruitment_rule DESC
   LIMIT 1;
  IF v_rule IS NULL THEN
    RETURN 'franchise.territory_not_granted';
  END IF;
  IF (p_location_type = 'online' OR p_delivery_mode = 'online') AND v_rule <> 'allowed' THEN
    RETURN 'franchise.online_recruitment_not_permitted';
  END IF;
  RETURN NULL;
END
$fn$;
COMMENT ON FUNCTION franchise.agreement_refusal(uuid, uuid, text, text, text, text) IS
  'Why a franchise may not sell or enrol a program here now under its agreement, or NULL (FMS-02, FMS-03, FMS-06, task 20).';

-- Everyone who changes a version's content joins its contributors (commit
-- security review of task 20): creating it or changing its terms or signed
-- evidence, and adding or removing a program, service or territory right.
-- The four-eyes checks refuse any contributor as an approver. A definer
-- owned by fn_franchise_history, the only writer of the append-only
-- franchise.agreement_contributors; a write without a person (the table
-- owner) records nothing. A status-only change (signing, withdrawal) is
-- not a content change.
CREATE FUNCTION franchise.record_agreement_contributor() RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_me uuid := app.person_id();
  v_row record;
  v_version uuid;
BEGIN
  IF TG_TABLE_SCHEMA <> 'franchise'
     OR TG_TABLE_NAME NOT IN ('agreement_versions', 'agreement_programs', 'agreement_services',
                              'territory_rights')
     OR v_me IS NULL THEN
    RETURN NULL;
  END IF;
  IF TG_OP = 'DELETE' THEN
    v_row := OLD;
  ELSE
    v_row := NEW;
  END IF;
  IF TG_TABLE_NAME = 'agreement_versions' THEN
    IF TG_OP = 'UPDATE'
       AND NEW.franchise_type IS NOT DISTINCT FROM OLD.franchise_type
       AND NEW.effective_from IS NOT DISTINCT FROM OLD.effective_from
       AND NEW.expires_on IS NOT DISTINCT FROM OLD.expires_on
       AND NEW.renewal_notice_days IS NOT DISTINCT FROM OLD.renewal_notice_days
       AND NEW.sub_franchising_allowed IS NOT DISTINCT FROM OLD.sub_franchising_allowed
       AND NEW.signed_file_id IS NOT DISTINCT FROM OLD.signed_file_id
       AND NEW.signature_provider IS NOT DISTINCT FROM OLD.signature_provider
       AND NEW.signature_reference IS NOT DISTINCT FROM OLD.signature_reference
       AND NEW.evidence_recorded_by IS NOT DISTINCT FROM OLD.evidence_recorded_by THEN
      RETURN NULL;
    END IF;
    v_version := NEW.id;
  ELSE
    v_version := v_row.agreement_version_id;
  END IF;
  INSERT INTO franchise.agreement_contributors (tenant_id, agreement_version_id, person_id)
  VALUES (v_row.tenant_id, v_version, v_me)
  ON CONFLICT DO NOTHING;
  RETURN NULL;
END
$fn$;
COMMENT ON FUNCTION franchise.record_agreement_contributor() IS
  'AFTER trigger: whoever changes a version''s content joins its contributors, who never approve it (four eyes, task 20).';

-- Every version and agreement status, the first included, joins the
-- timeline with the caller as the actor (D8). A definer owned by
-- fn_franchise_history, the only writer of franchise.status_history. A
-- write without a person (the table owner) records nothing.
CREATE FUNCTION franchise.record_agreement_status() RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_me uuid := app.person_id();
BEGIN
  IF TG_TABLE_SCHEMA <> 'franchise' OR TG_TABLE_NAME NOT IN ('agreements', 'agreement_versions')
     OR v_me IS NULL THEN
    RETURN NULL;
  END IF;
  INSERT INTO franchise.status_history (tenant_id, entity_type, entity_id, from_status, to_status,
                                        actor_type, actor_id)
  VALUES (NEW.tenant_id,
          CASE TG_TABLE_NAME WHEN 'agreements' THEN 'franchise.agreement'
                             ELSE 'franchise.agreement_version' END,
          NEW.id, CASE WHEN TG_OP = 'UPDATE' THEN OLD.status END, NEW.status, 'person', v_me);
  RETURN NULL;
END
$fn$;
COMMENT ON FUNCTION franchise.record_agreement_status() IS
  'AFTER trigger: an agreement or version status change joins franchise.status_history (D8).';

REVOKE ALL ON FUNCTION
  franchise.record_agreement_contributor(),
  franchise.current_agreement_version(uuid),
  franchise.agreement_writer(oid, uuid),
  franchise.lock_open_version(uuid, uuid),
  franchise.check_agreement_change(),
  franchise.check_agreement_version_change(),
  franchise.check_agreement_part_change(),
  franchise.check_agreement_approval(),
  franchise.check_centre_request(),
  franchise.check_territory_overlap(),
  franchise.agreement_refusal(uuid, uuid, text, text, text, text),
  franchise.record_agreement_status()
  FROM PUBLIC;
-- The helpers run as the writing role inside the invoker triggers.
GRANT EXECUTE ON FUNCTION franchise.agreement_writer(oid, uuid),
  franchise.lock_open_version(uuid, uuid)
  TO app_api;
-- The current version: the centre-request trigger (app_api) and the gate
-- definer (fn_franchise_agreements) read it.
GRANT EXECUTE ON FUNCTION franchise.current_agreement_version(uuid)
  TO app_api, fn_franchise_agreements;
