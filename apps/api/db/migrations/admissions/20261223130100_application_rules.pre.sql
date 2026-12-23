-- The functions of applications and their documents (Milestone 1 task 24;
-- SRS CMS-ADM-02, OPS-02; data model 2.6, 2.19.4; database design D3
-- "SECURITY DEFINER rules", D8, D9, D14). They set a search_path, so they
-- live in a file of their own (migration-safety rule on files that change
-- one); the tables, policies, triggers and hand-overs are in
-- 20261223130200. PL/pgSQL bodies are checked when they first run, so the
-- functions may come before the tables they read.
--
-- An application (kind H) is HQ's record with a handling tenant. The
-- applicant starts it from a published catalog entry and keeps it as a
-- draft on the server (milestone Decisions 17): the guard takes the intake
-- and the program version from the entry, never from the caller. Status
-- steps in this task, held for every writer but the table owner:
--
--   draft                               -> submitted  admissions.submit_application() only
--   draft, submitted, under_review,
--   waitlisted                          -> withdrawn  the applicant
--
-- The staff steps (under review, waitlist, offers, decisions) come with
-- tasks 26 and 27. The handling tenant changes only through
-- admissions.reassign_application(), an HQ decision recorded in the
-- timeline (data model 2.6 "Reassignment is a status-history event").
--
-- Leads (task 23): the lead guard is replaced to add two steps, nothing
-- else changes: the conversion of a contacted lead by submit_application(),
-- and the clearing of a converted lead's blind indexes (D14) when the
-- person withdrew their consent (decision log 2026-12-22, task 46 row,
-- item 8) or was erased (shred_converted_leads()), so neither is matched
-- by the duplicate check again. admissions.check_duplicate_lead() is not
-- replaced: it already ignores leads whose indexes are cleared.
--
-- migration-safety: allow GRANT, SECURITY_DEFINER, AUDIT_SCHEMA -- reason: REVOKE ALL ... FROM PUBLIC on every function (FUNCTION_GRANTS lists the exact grantees, granted in 20261223130200 with the hand-overs to fn_admissions_submit, fn_admissions_dedupe and fn_admissions_history); nothing here names the audit schema, the text gate reads trigger assignments as unqualified DML in a file that sets search_path; every table is schema-qualified

-- ---------------------------------------------------------------------------
-- The current privacy notice of applications (runs as the caller)
-- ---------------------------------------------------------------------------

-- The one notice version an applicant in a market must read now (CMS-ADM-02,
-- D14; commit security review of task 24): published, in effect today, for
-- application processing, the market's own country version first, then one
-- for all countries; the latest in effect wins. The API serves it, the
-- guard accepts only it, and the submission re-checks it, so an acceptance
-- that is no longer current must be renewed.
CREATE FUNCTION admissions.current_application_notice(p_country_code text) RETURNS uuid
  LANGUAGE plpgsql
  STABLE
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  RETURN (
    SELECT v.id
      FROM privacy.notice_versions v
      JOIN privacy.notice_version_purposes p ON p.notice_version_id = v.id
     WHERE p.purpose_code = 'application_processing'
       AND v.status = 'published'
       AND v.effective_from <= CURRENT_DATE
       AND (v.country_code IS NULL OR v.country_code = p_country_code)
     ORDER BY (v.country_code IS NULL), v.effective_from DESC, v.version_no DESC, v.id
     LIMIT 1);
END
$fn$;
COMMENT ON FUNCTION admissions.current_application_notice(text) IS
  'The current application-processing notice version for a market country (task 24).';
REVOKE ALL ON FUNCTION admissions.current_application_notice(text) FROM PUBLIC;

-- ---------------------------------------------------------------------------
-- Application guard (runs as the writing role)
-- ---------------------------------------------------------------------------

CREATE FUNCTION admissions.guard_application_change() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_me uuid := app.person_id();
  v_count bigint;
  v_entry record;
BEGIN
  -- The table owner's repairs pass (as for catalog entries).
  IF CURRENT_USER = (SELECT pg_catalog.pg_get_userbyid(c.relowner)
                         FROM pg_catalog.pg_class c WHERE c.oid = TG_RELID) THEN
    RETURN NEW;
  END IF;
  IF v_me IS NULL THEN
    RAISE EXCEPTION 'admissions.application_needs_person: applications are changed by a signed-in person'
      USING ERRCODE = '42501';
  END IF;

  IF TG_OP = 'INSERT' THEN
    -- Self scope inserts only a bare draft of the caller's own (data model
    -- 2.19.4); everything else is set later by the server's functions.
    IF NEW.person_id IS DISTINCT FROM v_me OR NEW.status <> 'draft'
       OR pg_catalog.num_nonnulls(NEW.handling_tenant_id, NEW.lead_tenant_id, NEW.lead_id,
                                  NEW.application_number, NEW.policy_version_id,
                                  NEW.policy_accepted_at, NEW.submitted_at) > 0 THEN
      RAISE EXCEPTION 'admissions.application_bare_draft: an applicant inserts only a bare draft of their own'
        USING ERRCODE = '42501';
    END IF;
    -- The intake and program version come from the published entry, never
    -- from the caller (decision log 2026-12-22, task 39 review).
    SELECT e.intake_id, e.program_version_id INTO v_entry
      FROM admissions.published_catalog_entry(NEW.catalog_entry_id) e;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'admissions.catalog_entry_not_open: the catalog entry is not published now'
        USING ERRCODE = 'check_violation';
    END IF;
    NEW.intake_id := v_entry.intake_id;
    NEW.program_version_id := v_entry.program_version_id;
    -- At most 10 new applications per person in 30 days, withdrawn ones
    -- included (abuse limit), counted under the person's lock (advisory
    -- key 26, keyed class 73868526).
    PERFORM pg_catalog.pg_advisory_xact_lock(73868526, pg_catalog.hashtext(v_me::text));
    SELECT pg_catalog.count(*) INTO v_count FROM admissions.applications a
     WHERE a.person_id = v_me
       AND a.created_at > pg_catalog.clock_timestamp() - interval '30 days';
    IF v_count >= 10 THEN
      RAISE EXCEPTION 'admissions.application_limit: 10 new applications per person in 30 days'
        USING ERRCODE = 'program_limit_exceeded';
    END IF;
    NEW.created_at := pg_catalog.now();
    NEW.updated_at := pg_catalog.now();
    NEW.row_version := 1;
    RETURN NEW;
  END IF;

  -- What the draft was started from never changes.
  IF NEW.id IS DISTINCT FROM OLD.id OR NEW.person_id IS DISTINCT FROM OLD.person_id
     OR NEW.catalog_entry_id IS DISTINCT FROM OLD.catalog_entry_id
     OR NEW.intake_id IS DISTINCT FROM OLD.intake_id
     OR NEW.program_version_id IS DISTINCT FROM OLD.program_version_id
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'admissions.application_field_locked: the application''s origin never changes'
      USING ERRCODE = '42501';
  END IF;

  IF CURRENT_USER = 'fn_admissions_submit' THEN
    -- submit_application(): the one way from draft to submitted.
    IF NOT (OLD.status = 'draft' AND NEW.status = 'submitted') THEN
      RAISE EXCEPTION 'admissions.application_status_invalid: % to % is not a submission', OLD.status, NEW.status
        USING ERRCODE = 'check_violation';
    END IF;
  ELSIF CURRENT_USER = 'fn_admissions_dedupe' THEN
    -- reassign_application(): only the handling tenant, of an open application.
    IF NEW.status IS DISTINCT FROM OLD.status
       OR OLD.status NOT IN ('submitted', 'under_review', 'waitlisted')
       OR (pg_catalog.to_jsonb(NEW) - ARRAY['handling_tenant_id', 'row_version', 'updated_at'])
          IS DISTINCT FROM
          (pg_catalog.to_jsonb(OLD) - ARRAY['handling_tenant_id', 'row_version', 'updated_at']) THEN
      RAISE EXCEPTION 'admissions.application_status_invalid: a reassignment changes only the handling tenant'
        USING ERRCODE = 'check_violation';
    END IF;
  ELSE
    -- App roles: the applicant on their own application only. Staff steps
    -- come with tasks 26 and 27 (no staff update policy exists yet).
    IF OLD.person_id IS DISTINCT FROM v_me THEN
      RAISE EXCEPTION 'admissions.application_self_only: only the applicant changes the application here'
        USING ERRCODE = '42501';
    END IF;
    IF (pg_catalog.to_jsonb(NEW) - ARRAY['form_answers_enc', 'answers_dek_id', 'policy_version_id',
                                         'policy_accepted_at', 'status', 'row_version',
                                         'updated_at'])
       IS DISTINCT FROM
       (pg_catalog.to_jsonb(OLD) - ARRAY['form_answers_enc', 'answers_dek_id', 'policy_version_id',
                                         'policy_accepted_at', 'status', 'row_version',
                                         'updated_at']) THEN
      RAISE EXCEPTION 'admissions.application_field_locked: an applicant changes only the draft answers, the notice and the withdrawal'
        USING ERRCODE = '42501';
    END IF;
    IF (NEW.form_answers_enc IS DISTINCT FROM OLD.form_answers_enc
        OR NEW.answers_dek_id IS DISTINCT FROM OLD.answers_dek_id
        OR NEW.policy_version_id IS DISTINCT FROM OLD.policy_version_id)
       AND (OLD.status <> 'draft' OR NEW.status <> 'draft') THEN
      RAISE EXCEPTION 'admissions.application_not_editable: only a draft is edited'
        USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.status IS DISTINCT FROM OLD.status
       AND NOT (NEW.status = 'withdrawn'
                AND OLD.status IN ('draft', 'submitted', 'under_review', 'waitlisted')) THEN
      RAISE EXCEPTION 'admissions.application_status_invalid: % to % is not an applicant step', OLD.status, NEW.status
        USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.policy_version_id IS DISTINCT FROM OLD.policy_version_id THEN
      -- The privacy notice the applicant read (CMS-ADM-02, D14): exactly the
      -- current one for the market of the entry the draft was started from
      -- (commit security review of task 24). The time is the server's.
      SELECT e.country_code INTO v_entry
        FROM admissions.published_catalog_entry(NEW.catalog_entry_id) e;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'admissions.catalog_entry_not_open: the catalog entry is not published now'
          USING ERRCODE = 'check_violation';
      END IF;
      IF NEW.policy_version_id IS DISTINCT FROM
         admissions.current_application_notice(v_entry.country_code) THEN
        RAISE EXCEPTION 'admissions.notice_not_valid: not the current notice for this market'
          USING ERRCODE = 'check_violation';
      END IF;
      NEW.policy_accepted_at := pg_catalog.now();
    ELSIF NEW.policy_accepted_at IS DISTINCT FROM OLD.policy_accepted_at THEN
      RAISE EXCEPTION 'admissions.application_field_locked: the notice time is the server''s'
        USING ERRCODE = '42501';
    END IF;
  END IF;
  NEW.updated_at := pg_catalog.now();
  NEW.row_version := OLD.row_version + 1;
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION admissions.guard_application_change() IS
  'Application guard: bare self drafts from a published entry, applicant edits of a draft, submission and reassignment by their definers only (task 24).';
REVOKE ALL ON FUNCTION admissions.guard_application_change() FROM PUBLIC;

-- ---------------------------------------------------------------------------
-- Document guard (runs as the writing role)
-- ---------------------------------------------------------------------------

CREATE FUNCTION admissions.guard_application_document_change() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_me uuid := app.person_id();
  v_application uuid;
  v_count bigint;
BEGIN
  IF CURRENT_USER = (SELECT pg_catalog.pg_get_userbyid(c.relowner)
                         FROM pg_catalog.pg_class c WHERE c.oid = TG_RELID) THEN
    RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
  END IF;
  v_application := CASE WHEN TG_OP = 'DELETE' THEN OLD.application_id ELSE NEW.application_id END;
  -- Only the applicant, on their own draft (the policies say the same).
  PERFORM 1 FROM admissions.applications a
   WHERE a.id = v_application AND a.person_id = v_me AND a.status = 'draft'
     FOR NO KEY UPDATE;
  IF v_me IS NULL OR NOT FOUND THEN
    RAISE EXCEPTION 'admissions.application_not_editable: documents change only on the applicant''s own draft'
      USING ERRCODE = 'check_violation';
  END IF;
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  SELECT pg_catalog.count(*) INTO v_count FROM admissions.application_documents d
   WHERE d.application_id = NEW.application_id;
  IF v_count >= 20 THEN
    RAISE EXCEPTION 'admissions.document_limit: at most 20 documents per application'
      USING ERRCODE = 'program_limit_exceeded';
  END IF;
  NEW.attached_by := v_me;
  NEW.verified_by := NULL;
  NEW.verified_at := NULL;
  NEW.created_at := pg_catalog.now();
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION admissions.guard_application_document_change() IS
  'Document guard: only the applicant attaches or removes documents of their own draft, at most 20 (task 24).';
REVOKE ALL ON FUNCTION admissions.guard_application_document_change() FROM PUBLIC;

-- ---------------------------------------------------------------------------
-- Application timeline (definer, owner fn_admissions_history)
-- ---------------------------------------------------------------------------

-- Every application status, the first one and each step, becomes a row of
-- the module's timeline on the HQ tenant (HQ owns the record) with the
-- person in the context (append-only history that matters, AGENTS.md
-- section 4).
CREATE FUNCTION admissions.record_application_status() RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_me uuid := app.person_id();
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.status IS NOT DISTINCT FROM OLD.status THEN
    RETURN NULL;
  END IF;
  INSERT INTO admissions.status_history (tenant_id, entity_type, entity_id, from_status,
                                         to_status, actor_type, actor_id)
  VALUES (app.hq_tenant_id(), 'admissions.application', NEW.id,
          CASE WHEN TG_OP = 'UPDATE' THEN OLD.status END, NEW.status, 'person', v_me);
  RETURN NULL;
END
$fn$;
COMMENT ON FUNCTION admissions.record_application_status() IS
  'Writes the timeline row of every application status (D8, task 24).';
REVOKE ALL ON FUNCTION admissions.record_application_status() FROM PUBLIC;

-- ---------------------------------------------------------------------------
-- Submission (definer, owner fn_admissions_submit)
-- ---------------------------------------------------------------------------

-- The applicant submits their own complete draft (data model 2.19
-- `admissions.submit_application()`): the handling tenant is the tenant of
-- the published catalog entry the draft was started from, never the
-- caller's choice (decision log 2026-12-22); the application number is
-- made here; a contacted lead of the person in that tenant (matched by the
-- lead blind index of the person's verified email, which the API computes
-- with the key outside the database) becomes `converted` (OPS-02). What
-- the database cannot see (the answers are encrypted under the person's
-- key, the files belong to core) the API checked before the call.
CREATE FUNCTION admissions.submit_application(
  p_application_id uuid,
  p_lead_email_hmac bytea,
  p_hmac_key_version integer
) RETURNS TABLE (application_number text, lead_id uuid)
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_me uuid := app.person_id();
  v_app record;
  v_entry record;
  v_lead uuid;
  v_number text;
BEGIN
  IF v_me IS NULL THEN
    RAISE EXCEPTION 'admissions.application_needs_person: the applicant submits'
      USING ERRCODE = '42501';
  END IF;
  SELECT a.person_id, a.status, a.catalog_entry_id, a.intake_id, a.policy_version_id,
         a.form_answers_enc
    INTO v_app
    FROM admissions.applications a
   WHERE a.id = p_application_id
     FOR UPDATE;
  IF NOT FOUND OR v_app.person_id IS DISTINCT FROM v_me THEN
    RAISE EXCEPTION 'admissions.application_not_found: no such application of yours'
      USING ERRCODE = 'no_data_found';
  END IF;
  IF v_app.status <> 'draft' THEN
    RAISE EXCEPTION 'admissions.application_status_invalid: only a draft is submitted'
      USING ERRCODE = 'check_violation';
  END IF;
  IF v_app.policy_version_id IS NULL OR v_app.form_answers_enc IS NULL THEN
    RAISE EXCEPTION 'admissions.application_incomplete: answers and the privacy notice first'
      USING ERRCODE = 'check_violation';
  END IF;
  SELECT e.tenant_id, e.intake_id INTO v_entry
    FROM admissions.catalog_entries e
   WHERE e.id = v_app.catalog_entry_id
     AND e.status = 'published'
     AND e.published_from <= pg_catalog.now()
     AND (e.published_to IS NULL OR e.published_to > pg_catalog.now());
  IF NOT FOUND OR v_entry.intake_id IS DISTINCT FROM v_app.intake_id THEN
    RAISE EXCEPTION 'admissions.catalog_entry_not_open: the catalog entry is no longer published'
      USING ERRCODE = 'check_violation';
  END IF;

  IF p_lead_email_hmac IS NOT NULL THEN
    SELECT l.id INTO v_lead
      FROM admissions.leads l
     WHERE l.tenant_id = v_entry.tenant_id
       AND l.email_hmac = p_lead_email_hmac
       AND l.hmac_key_version = p_hmac_key_version
       -- A lead converts once the franchise contacted the person (its
       -- first-contact evidence, leads_contacted_has_evidence); a lead
       -- nobody contacted stays as it is.
       AND l.status IN ('contacted', 'qualified')
       AND l.pii_shredded_at IS NULL
     FOR NO KEY UPDATE;
    IF FOUND THEN
      UPDATE admissions.leads l
         SET status = 'converted', converted_application_id = p_application_id
       WHERE l.tenant_id = v_entry.tenant_id AND l.id = v_lead;
    END IF;
  END IF;

  v_number := 'A' || pg_catalog.to_char(pg_catalog.now() AT TIME ZONE 'UTC', 'YYYY') || '-'
              || pg_catalog.lpad(pg_catalog.nextval('admissions.application_number_seq'::regclass)::text,
                                 7, '0');
  UPDATE admissions.applications a
     SET status = 'submitted', submitted_at = pg_catalog.now(),
         handling_tenant_id = v_entry.tenant_id,
         lead_tenant_id = CASE WHEN v_lead IS NULL THEN NULL ELSE v_entry.tenant_id END,
         lead_id = v_lead,
         application_number = v_number
   WHERE a.id = p_application_id;
  RETURN QUERY SELECT v_number, v_lead;
END
$fn$;
COMMENT ON FUNCTION admissions.submit_application(uuid, bytea, integer) IS
  'Submits the caller''s own draft: handling tenant from the published entry, server-made number, lead conversion (task 24).';
REVOKE ALL ON FUNCTION admissions.submit_application(uuid, bytea, integer) FROM PUBLIC;

-- ---------------------------------------------------------------------------
-- Reassignment (definer, owner fn_admissions_dedupe)
-- ---------------------------------------------------------------------------

-- HQ moves an open application to another handling tenant (data model 2.6:
-- only HQ changes it; reassignment is a status-history event). The caller
-- must hold admissions.lead_dispute.decide on HQ, the code with which HQ
-- already decides which franchise keeps a person (OPS-02; decision log
-- 2026-12-23), checked here through core.caller_holds_hq_admissions_permission(),
-- which only this owner may run. The API checked the new tenant with the
-- enrollment gate first.
CREATE FUNCTION admissions.reassign_application(
  p_application_id uuid,
  p_to_tenant_id uuid,
  p_reason_code text,
  p_correlation_id uuid
) RETURNS uuid
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_me uuid := app.person_id();
  v_app record;
BEGIN
  IF v_me IS NULL OR NOT (app.hq_tenant_id() = ANY (app.tenant_ids()))
     OR NOT core.caller_holds_hq_admissions_permission('admissions.lead_dispute.decide') THEN
    RAISE EXCEPTION 'admissions.reassign_not_allowed: HQ reassigns applications'
      USING ERRCODE = '42501';
  END IF;
  IF p_reason_code IS NULL
     OR p_reason_code NOT IN ('capacity', 'territory', 'dispute', 'franchise_closed', 'error',
                              'other') THEN
    RAISE EXCEPTION 'admissions.reassign_reason_invalid: unknown reason code'
      USING ERRCODE = 'check_violation';
  END IF;
  SELECT a.status, a.handling_tenant_id INTO v_app
    FROM admissions.applications a
   WHERE a.id = p_application_id
     FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'admissions.application_not_found: no such open application'
      USING ERRCODE = 'no_data_found';
  END IF;
  IF p_to_tenant_id IS NULL OR p_to_tenant_id = v_app.handling_tenant_id THEN
    RAISE EXCEPTION 'admissions.reassign_same_tenant: the application is handled there already'
      USING ERRCODE = 'check_violation';
  END IF;
  UPDATE admissions.applications a SET handling_tenant_id = p_to_tenant_id
   WHERE a.id = p_application_id;
  INSERT INTO admissions.status_history (tenant_id, entity_type, entity_id, from_status,
                                         to_status, reason_code, actor_type, actor_id,
                                         correlation_id)
  VALUES (app.hq_tenant_id(), 'admissions.application_handler', p_application_id,
          v_app.status, v_app.status, p_reason_code, 'person', v_me, p_correlation_id);
  RETURN v_app.handling_tenant_id;
END
$fn$;
COMMENT ON FUNCTION admissions.reassign_application(uuid, uuid, text, uuid) IS
  'HQ moves an open application to another handling tenant, with a timeline row (task 24).';
REVOKE ALL ON FUNCTION admissions.reassign_application(uuid, uuid, text, uuid) FROM PUBLIC;

-- ---------------------------------------------------------------------------
-- Erasure of converted leads (definer, owner fn_admissions_submit)
-- ---------------------------------------------------------------------------

-- D14 "Erasure clears every keyed hash too": the email and phone blind
-- indexes of every lead converted into one of the person's applications
-- are cleared and the lead marked shredded, for an approved erasure without
-- a legal hold only (privacy's answer, privacy.erasure_allows_admissions()).
-- Each lead's key is then pending destruction (`dek_destroyed_at` NULL); the
-- worker destroys it (admissions.claim_lead_key_destruction()). Safe to
-- repeat; returns how many leads it shredded now.
CREATE FUNCTION admissions.shred_converted_leads(p_person_id uuid, p_request_id uuid)
  RETURNS integer
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_count integer;
BEGIN
  IF NOT privacy.erasure_allows_admissions(p_person_id, p_request_id) THEN
    RAISE EXCEPTION 'admissions.erasure_not_allowed: no approved erasure for this person'
      USING ERRCODE = '42501';
  END IF;
  UPDATE admissions.leads l
     SET email_hmac = NULL, phone_hmac = NULL, pii_shredded_at = pg_catalog.now()
   WHERE l.status = 'converted' AND l.pii_shredded_at IS NULL
     AND l.converted_application_id IN (SELECT a.id FROM admissions.applications a
                                         WHERE a.person_id = p_person_id);
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END
$fn$;
COMMENT ON FUNCTION admissions.shred_converted_leads(uuid, uuid) IS
  'Erasure: clears the blind indexes of leads converted from the person; their keys become pending destruction (D14, task 24).';
REVOKE ALL ON FUNCTION admissions.shred_converted_leads(uuid, uuid) FROM PUBLIC;

-- ---------------------------------------------------------------------------
-- Deferred shredding and key destruction (definers, owner fn_admissions_submit)
-- ---------------------------------------------------------------------------

-- A converted lead whose person withdrew their consent while under a legal
-- hold (of the person or of the lead's tenant) keeps its blind indexes
-- (randomised, so it matches nothing, `matching_disabled_at`) and its key
-- until the hold is released (SEC-08, task 46). The worker runs this
-- regularly: every such lead no longer held is shredded (blind indexes
-- cleared, marked); its key is then pending destruction. At most p_limit
-- per call; returns how many it shredded.
CREATE FUNCTION admissions.shred_released_converted_leads(p_limit integer)
  RETURNS integer
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_lead record;
  v_done integer := 0;
BEGIN
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 1000 THEN
    RAISE EXCEPTION 'admissions.shred_limit: the batch size is 1 to 1000'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  FOR v_lead IN
    SELECT l.tenant_id, l.id
      FROM admissions.leads l
     WHERE l.status = 'converted' AND l.pii_shredded_at IS NULL
       AND (SELECT e.action FROM privacy.consent_events e
             WHERE e.tenant_id = l.tenant_id AND e.subject_type = 'lead'
               AND e.subject_id = l.id AND e.purpose_code = 'recruitment_contact'
               AND e.subject_ref_type IS NULL
             ORDER BY e.occurred_at DESC, e.id DESC
             LIMIT 1) = 'withdrawn'
     ORDER BY l.tenant_id, l.id
  LOOP
    EXIT WHEN v_done >= p_limit;
    IF NOT privacy.lead_on_hold(v_lead.tenant_id, v_lead.id) THEN
      UPDATE admissions.leads l
         SET email_hmac = NULL, phone_hmac = NULL, pii_shredded_at = pg_catalog.now()
       WHERE l.tenant_id = v_lead.tenant_id AND l.id = v_lead.id AND l.pii_shredded_at IS NULL;
      IF FOUND THEN
        v_done := v_done + 1;
      END IF;
    END IF;
  END LOOP;
  RETURN v_done;
END
$fn$;
COMMENT ON FUNCTION admissions.shred_released_converted_leads(integer) IS
  'Shreds converted leads whose consent was withdrawn once no legal hold covers them (task 24).';
REVOKE ALL ON FUNCTION admissions.shred_released_converted_leads(integer) FROM PUBLIC;

-- Shredded leads whose key is not destroyed yet (durable pending state,
-- D14): the worker's work list, oldest first, as keyset pages after the
-- given (shred time, id). The worker pages through the whole set on every
-- run, so leads a hold covers never keep the others waiting (security
-- review of task 24).
CREATE FUNCTION admissions.pending_lead_key_destructions(
  p_after_shredded_at timestamptz,
  p_after_id uuid,
  p_limit integer
) RETURNS TABLE (tenant_id uuid, lead_id uuid, shredded_at timestamptz)
  LANGUAGE plpgsql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 1000 THEN
    RAISE EXCEPTION 'admissions.shred_limit: the batch size is 1 to 1000'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  RETURN QUERY
    SELECT l.tenant_id, l.id, l.pii_shredded_at FROM admissions.leads l
     WHERE l.pii_shredded_at IS NOT NULL AND l.dek_destroyed_at IS NULL
       AND (p_after_shredded_at IS NULL
            OR (l.pii_shredded_at, l.id) > (p_after_shredded_at, p_after_id))
     ORDER BY l.pii_shredded_at, l.id
     LIMIT p_limit;
END
$fn$;
COMMENT ON FUNCTION admissions.pending_lead_key_destructions(timestamptz, uuid, integer) IS
  'Shredded leads whose data key is still to be destroyed, as keyset pages (task 24).';
REVOKE ALL ON FUNCTION admissions.pending_lead_key_destructions(timestamptz, uuid, integer) FROM PUBLIC;

-- The first step of one key destruction, in the worker's own transaction:
-- takes the privacy holds lock through privacy.lead_on_hold() (advisory
-- 738685/24, held to commit) and answers the key only while no hold covers
-- the lead; NULL otherwise (a hold placed after the shred waits for its
-- release). The worker then destroys the key and marks it in the same
-- transaction (admissions.mark_lead_key_destroyed()), as erasure.ts does.
CREATE FUNCTION admissions.claim_lead_key_destruction(p_tenant_id uuid, p_lead_id uuid)
  RETURNS uuid
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_dek uuid;
BEGIN
  IF privacy.lead_on_hold(p_tenant_id, p_lead_id) THEN
    RETURN NULL;
  END IF;
  SELECT l.dek_id INTO v_dek FROM admissions.leads l
   WHERE l.tenant_id = p_tenant_id AND l.id = p_lead_id
     AND l.pii_shredded_at IS NOT NULL AND l.dek_destroyed_at IS NULL
     FOR NO KEY UPDATE;
  RETURN v_dek;
END
$fn$;
COMMENT ON FUNCTION admissions.claim_lead_key_destruction(uuid, uuid) IS
  'Answers a shredded lead''s key for destruction while no legal hold covers it (task 24).';
REVOKE ALL ON FUNCTION admissions.claim_lead_key_destruction(uuid, uuid) FROM PUBLIC;

-- Whether any lead converted from the person still has a key pending
-- destruction (D14; commit security review of task 24): privacy's erasure
-- completes only once none has. One boolean about one person, no data.
CREATE FUNCTION admissions.person_lead_keys_pending(p_person_id uuid) RETURNS boolean
  LANGUAGE plpgsql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  -- Only a caller whose scope holds HQ (the privacy officer) asks.
  IF NOT (app.hq_tenant_id() = ANY (app.tenant_ids())) THEN
    RAISE EXCEPTION 'admissions.permission_denied: HQ asks about erasures'
      USING ERRCODE = '42501';
  END IF;
  RETURN EXISTS (
    SELECT 1 FROM admissions.leads l
     WHERE l.status = 'converted' AND l.dek_destroyed_at IS NULL
       AND l.converted_application_id IN (SELECT a.id FROM admissions.applications a
                                           WHERE a.person_id = p_person_id));
END
$fn$;
COMMENT ON FUNCTION admissions.person_lead_keys_pending(uuid) IS
  'Whether a lead converted from the person still has its key (task 24, erasure completion).';
REVOKE ALL ON FUNCTION admissions.person_lead_keys_pending(uuid) FROM PUBLIC;

-- Records that the key is destroyed (after the key store answered).
CREATE FUNCTION admissions.mark_lead_key_destroyed(p_tenant_id uuid, p_lead_id uuid)
  RETURNS void
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  UPDATE admissions.leads l SET dek_destroyed_at = pg_catalog.now()
   WHERE l.tenant_id = p_tenant_id AND l.id = p_lead_id
     AND l.pii_shredded_at IS NOT NULL AND l.dek_destroyed_at IS NULL;
END
$fn$;
COMMENT ON FUNCTION admissions.mark_lead_key_destroyed(uuid, uuid) IS
  'Marks a shredded lead''s key destroyed (task 24).';
REVOKE ALL ON FUNCTION admissions.mark_lead_key_destroyed(uuid, uuid) FROM PUBLIC;

-- ---------------------------------------------------------------------------
-- The lead guard, with conversion and shredding (replaces task 23's)
-- ---------------------------------------------------------------------------

-- Task 23's rules unchanged, plus: (1) fn_admissions_submit converts a
-- contacted or qualified lead (submit_application()); (2) a converted lead's blind indexes
-- are cleared and the lead marked shredded, by fn_admissions_submit for an
-- erasure or by staff of its tenant once the person's latest consent event
-- for being contacted is a withdrawal; the indexes change in no other way.
CREATE OR REPLACE FUNCTION admissions.guard_lead_change() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_me uuid := app.person_id();
  v_dedupe boolean := CURRENT_USER = 'fn_admissions_dedupe';
  v_submit boolean := CURRENT_USER = 'fn_admissions_submit';
  v_count bigint;
BEGIN
  -- A signed-in person, except the deferred shred of fn_admissions_submit,
  -- which the worker runs after a legal hold ends (task 24).
  IF v_me IS NULL AND NOT v_submit THEN
    RAISE EXCEPTION 'admissions.lead_needs_person: leads are changed by a signed-in person'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF v_me IS NULL THEN
      RAISE EXCEPTION 'admissions.lead_needs_person: leads are added by a signed-in person'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF NEW.status <> 'new' OR NEW.first_contact_at IS NOT NULL
       OR NEW.first_contact_method IS NOT NULL OR NEW.converted_application_id IS NOT NULL
       OR NEW.pii_shredded_at IS NOT NULL THEN
      RAISE EXCEPTION 'admissions.lead_status_invalid: a lead starts as new'
        USING ERRCODE = 'check_violation';
    END IF;
    -- At most 500 new leads per tenant per day (owner decision 2026-12-22,
    -- recommended solution), counted under the tenant's lead lock (advisory
    -- key 11, keyed class 73868511).
    -- TODO(M1-21): make the daily lead cap a per-franchise setting.
    PERFORM pg_catalog.pg_advisory_xact_lock(73868511, pg_catalog.hashtext(NEW.tenant_id::text));
    SELECT pg_catalog.count(*) INTO v_count FROM admissions.leads l
     WHERE l.tenant_id = NEW.tenant_id
       AND l.created_at > pg_catalog.clock_timestamp() - interval '1 day';
    IF v_count >= 500 THEN
      RAISE EXCEPTION 'admissions.lead_daily_cap: 500 new leads per tenant per day'
        USING ERRCODE = 'program_limit_exceeded';
    END IF;
    NEW.created_by := v_me;
    NEW.created_at := pg_catalog.now();
    NEW.updated_at := pg_catalog.now();
    NEW.row_version := 1;
    RETURN NEW;
  END IF;

  IF NEW.status IS DISTINCT FROM OLD.status THEN
    IF v_submit THEN
      -- The applicant's submission converts their contacted lead (task 24).
      IF v_me IS NULL OR NOT (OLD.status IN ('contacted', 'qualified') AND NEW.status = 'converted'
              AND NEW.converted_application_id IS NOT NULL) THEN
        RAISE EXCEPTION 'admissions.lead_status_invalid: not a conversion step'
          USING ERRCODE = 'check_violation';
      END IF;
      NEW.converted_at := pg_catalog.now();
    ELSIF v_dedupe THEN
      -- HQ's dispute decision closes the other open lead (decide_lead_dispute()).
      IF NOT (OLD.status IN ('new', 'contacted', 'qualified') AND NEW.status = 'lost') THEN
        RAISE EXCEPTION 'admissions.lead_status_invalid: not a dispute decision step'
          USING ERRCODE = 'check_violation';
      END IF;
    ELSIF OLD.status = 'new' AND NEW.status = 'contacted' THEN
      -- First-contact evidence (PG-12): when and how, entered by the
      -- counsellor, never before the lead (and its consent, written in the
      -- same transaction) existed and never in the future.
      IF NEW.first_contact_at IS NULL OR NEW.first_contact_method IS NULL
         OR NEW.first_contact_at < OLD.created_at
         OR NEW.first_contact_at > pg_catalog.now() THEN
        RAISE EXCEPTION 'admissions.contact_evidence_invalid: a first contact needs its method and a time between the lead''s creation and now'
          USING ERRCODE = 'check_violation';
      END IF;
      -- Bulk flipping is blunted: 30 contacted steps per tenant per minute
      -- and 200 per day, counted under the tenant's lead lock (advisory key
      -- 11, keyed class 73868511).
      PERFORM pg_catalog.pg_advisory_xact_lock(73868511, pg_catalog.hashtext(NEW.tenant_id::text));
      SELECT pg_catalog.count(*) INTO v_count FROM admissions.status_history h
       WHERE h.tenant_id = NEW.tenant_id AND h.to_status = 'contacted'
         AND h.created_at > pg_catalog.clock_timestamp() - interval '1 minute';
      IF v_count >= 30 THEN
        RAISE EXCEPTION 'admissions.contact_rate_limited: 30 contacted steps per tenant per minute'
          USING ERRCODE = 'program_limit_exceeded';
      END IF;
      SELECT pg_catalog.count(*) INTO v_count FROM admissions.status_history h
       WHERE h.tenant_id = NEW.tenant_id AND h.to_status = 'contacted'
         AND h.created_at > pg_catalog.clock_timestamp() - interval '1 day';
      IF v_count >= 200 THEN
        RAISE EXCEPTION 'admissions.contact_rate_limited: 200 contacted steps per tenant per day'
          USING ERRCODE = 'program_limit_exceeded';
      END IF;
      NEW.first_contact_by := v_me;
    ELSIF NOT ((OLD.status = 'contacted' AND NEW.status = 'qualified')
               OR (OLD.status IN ('new', 'contacted', 'qualified') AND NEW.status = 'lost')) THEN
      RAISE EXCEPTION 'admissions.lead_status_invalid: % to % is not an allowed step', OLD.status, NEW.status
        USING ERRCODE = 'check_violation';
    END IF;
  ELSIF NEW.converted_application_id IS DISTINCT FROM OLD.converted_application_id
        OR NEW.converted_at IS DISTINCT FROM OLD.converted_at THEN
    RAISE EXCEPTION 'admissions.lead_status_invalid: a conversion is recorded by the conversion step'
      USING ERRCODE = 'check_violation';
  END IF;
  -- First contact is recorded once, with the contacted step only.
  IF NOT (OLD.status = 'new' AND NEW.status = 'contacted' AND NOT v_dedupe AND NOT v_submit)
     AND (NEW.first_contact_at IS DISTINCT FROM OLD.first_contact_at
          OR NEW.first_contact_method IS DISTINCT FROM OLD.first_contact_method
          OR NEW.first_contact_by IS DISTINCT FROM OLD.first_contact_by) THEN
    RAISE EXCEPTION 'admissions.lead_status_invalid: first contact is recorded by the contacted step'
      USING ERRCODE = 'check_violation';
  END IF;
  -- Disabling a withdrawn converted lead for duplicate matching (task 24,
  -- commit security review): the blind indexes are replaced by random
  -- bytes, so admissions.check_duplicate_lead() (task 23, not replaced)
  -- matches nothing, while the key and the encrypted data stay (a legal
  -- hold may still need them). Once, before any shred; also allowed
  -- during a hold.
  IF NEW.matching_disabled_at IS DISTINCT FROM OLD.matching_disabled_at
     AND NEW.pii_shredded_at IS NOT DISTINCT FROM OLD.pii_shredded_at THEN
    IF NOT (OLD.matching_disabled_at IS NULL AND OLD.pii_shredded_at IS NULL
            AND OLD.status = 'converted' AND NEW.status = 'converted') THEN
      RAISE EXCEPTION 'admissions.lead_shred_invalid: only a converted lead is taken out of matching, once'
        USING ERRCODE = 'check_violation';
    END IF;
    IF NOT v_submit THEN
      IF NOT EXISTS (
        SELECT 1 FROM privacy.current_consents c
         WHERE c.tenant_id = OLD.tenant_id AND c.subject_type = 'lead' AND c.subject_id = OLD.id
           AND c.purpose_code = 'recruitment_contact' AND c.subject_ref_type IS NULL
           AND c.action = 'withdrawn'
      ) THEN
        RAISE EXCEPTION 'admissions.lead_shred_invalid: staff take a converted lead out of matching only after the consent was withdrawn'
          USING ERRCODE = 'check_violation';
      END IF;
    END IF;
    NEW.matching_disabled_at := pg_catalog.now();
    NEW.email_hmac := pg_catalog.uuid_send(pg_catalog.gen_random_uuid())
                      || pg_catalog.uuid_send(pg_catalog.gen_random_uuid());
    NEW.phone_hmac := CASE WHEN OLD.phone_hmac IS NULL THEN NULL
                           ELSE pg_catalog.uuid_send(pg_catalog.gen_random_uuid())
                                || pg_catalog.uuid_send(pg_catalog.gen_random_uuid()) END;
  -- Shredding a converted lead (D14; task 24): the blind indexes are
  -- cleared together, once, and never otherwise changed.
  ELSIF NEW.pii_shredded_at IS DISTINCT FROM OLD.pii_shredded_at
     OR NEW.email_hmac IS DISTINCT FROM OLD.email_hmac
     OR NEW.phone_hmac IS DISTINCT FROM OLD.phone_hmac THEN
    IF NOT (OLD.pii_shredded_at IS NULL AND NEW.pii_shredded_at IS NOT NULL
            AND NEW.email_hmac IS NULL AND NEW.phone_hmac IS NULL
            AND OLD.status = 'converted' AND NEW.status = 'converted') THEN
      RAISE EXCEPTION 'admissions.lead_shred_invalid: only a converted lead is shredded, once, with both indexes cleared'
        USING ERRCODE = 'check_violation';
    END IF;
    -- Nested, so the erasure owner never reads privacy (no grant there).
    IF NOT v_submit THEN
      IF NOT EXISTS (
        SELECT 1 FROM privacy.current_consents c
         WHERE c.tenant_id = OLD.tenant_id AND c.subject_type = 'lead' AND c.subject_id = OLD.id
           AND c.purpose_code = 'recruitment_contact' AND c.subject_ref_type IS NULL
           AND c.action = 'withdrawn'
      ) THEN
        RAISE EXCEPTION 'admissions.lead_shred_invalid: staff shred a converted lead only after the consent was withdrawn'
          USING ERRCODE = 'check_violation';
      END IF;
      -- Never while a legal hold covers the lead (its person or its
      -- tenant; SEC-08, task 46): the worker completes it after release.
      IF privacy.lead_on_hold(OLD.tenant_id, OLD.id) THEN
        RAISE EXCEPTION 'admissions.lead_shred_held: the lead is under a legal hold'
          USING ERRCODE = 'check_violation';
      END IF;
    END IF;
    NEW.pii_shredded_at := pg_catalog.now();
    -- Every shredded lead carries the marker too, so a marker alone never
    -- tells that a hold deferred the shred.
    NEW.matching_disabled_at := COALESCE(OLD.matching_disabled_at, pg_catalog.now());
  END IF;
  -- The key's destruction is recorded once, by the worker's definer only,
  -- after the shred (durable pending state, D14).
  IF NEW.dek_destroyed_at IS DISTINCT FROM OLD.dek_destroyed_at THEN
    IF NOT v_submit OR OLD.dek_destroyed_at IS NOT NULL OR OLD.pii_shredded_at IS NULL THEN
      RAISE EXCEPTION 'admissions.lead_shred_invalid: a key is marked destroyed once, after the shred'
        USING ERRCODE = 'check_violation';
    END IF;
    NEW.dek_destroyed_at := pg_catalog.now();
  END IF;
  NEW.updated_at := pg_catalog.now();
  NEW.row_version := OLD.row_version + 1;
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION admissions.guard_lead_change() IS
  'Lead guard: actors and times from the context, allowed steps only, first contact with evidence and a per-tenant limit (task 23); conversion and shredding of converted leads (task 24).';
