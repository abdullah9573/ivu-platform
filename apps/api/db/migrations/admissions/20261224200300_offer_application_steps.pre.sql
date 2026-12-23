-- The application, eligibility and timeline rules that offers, waitlisting
-- and appeals need (Milestone 1 task 27; SRS CMS-ADM-04; milestone Q-16,
-- Decisions 50; data model 2.6; database design D8, D20). Each replaced
-- function is owned by app_migrator (none belongs to a fn_* owner, so none
-- moves owner and every grant stays); only the lines named below change.
--
-- 1. admissions.guard_application_change() (task 24): the offer definers
--    (fn_admissions_offers) may change the status of a submitted
--    application by the decision steps only; a new draft is refused for an
--    intake whose offer the person declined (Decisions 50: `declined` is
--    final, the applicant may apply again for a later intake); and the
--    applicant may also withdraw an `offer_made` application whose offer
--    ended (no live offer).
-- 2. admissions.guard_eligibility_decision() (task 26): an upheld appeal
--    (`appeal_upheld`, by an HQ admissions officer through the appeal
--    definer) may follow a not_eligible; nothing follows it.
-- 3. admissions.offer_blockers() (task 26): `appeal_upheld` counts as a
--    positive eligibility decision.
-- 4. The eligibility outcome checks and the timeline's entity check widen
--    (NOT VALID here, validated after the deploy in 20261224200400; between
--    the phases the new steps fail closed).

-- ---------------------------------------------------------------------------
-- 1. Application guard
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION admissions.guard_application_change() RETURNS trigger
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
    -- A declined offer ends that application for good, and its intake is
    -- closed to the person: they may apply again for a later intake only
    -- (Decisions 50; task 27). Checked under the same person lock.
    IF EXISTS (SELECT 1 FROM admissions.applications a
                WHERE a.person_id = v_me AND a.intake_id = v_entry.intake_id
                  AND a.status = 'declined') THEN
      RAISE EXCEPTION 'admissions.application_intake_declined: an offer for this intake was declined'
        USING ERRCODE = 'check_violation';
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
  ELSIF CURRENT_USER = 'fn_admissions_offers' THEN
    -- The offer, waitlist and appeal definers (task 27): only the status,
    -- by these steps (who takes each one is the definers' check):
    --   submitted    -> under_review, waitlisted, rejected, offer_made
    --   under_review -> waitlisted, rejected, offer_made
    --   waitlisted   -> under_review, rejected, offer_made
    --   offer_made   -> under_review, waitlisted, rejected (no live offer),
    --                   accepted, declined (the applicant's answer)
    --   accepted     -> rejected (an accepted offer withdrawn for a failed
    --                   condition)
    --   rejected     -> under_review (an upheld appeal)
    -- Declined is final (Decisions 50); accepted ends only as above; a
    -- withdrawal stays the applicant's.
    IF (pg_catalog.to_jsonb(NEW) - ARRAY['status', 'row_version', 'updated_at'])
       IS DISTINCT FROM
       (pg_catalog.to_jsonb(OLD) - ARRAY['status', 'row_version', 'updated_at'])
       OR NOT ((OLD.status = 'submitted'
                AND NEW.status IN ('under_review', 'waitlisted', 'rejected', 'offer_made'))
               OR (OLD.status = 'under_review'
                   AND NEW.status IN ('waitlisted', 'rejected', 'offer_made'))
               OR (OLD.status = 'waitlisted'
                   AND NEW.status IN ('under_review', 'rejected', 'offer_made'))
               OR (OLD.status = 'offer_made'
                   AND NEW.status IN ('under_review', 'waitlisted', 'rejected', 'accepted',
                                      'declined'))
               OR (OLD.status = 'accepted' AND NEW.status = 'rejected')
               OR (OLD.status = 'rejected' AND NEW.status = 'under_review')) THEN
      RAISE EXCEPTION 'admissions.application_status_invalid: % to % is not a decision step', OLD.status, NEW.status
        USING ERRCODE = 'check_violation';
    END IF;
  ELSE
    -- App roles: the applicant on their own application only. Staff steps
    -- run through the eligibility and offer definers (tasks 26 and 27).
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
    -- Since task 27 also from `offer_made` once no offer is live (an
    -- expired or withdrawn one): a live offer is declined instead.
    IF NEW.status IS DISTINCT FROM OLD.status
       AND NOT (NEW.status = 'withdrawn'
                AND (OLD.status IN ('draft', 'submitted', 'under_review', 'waitlisted')
                     OR (OLD.status = 'offer_made'
                         AND NOT EXISTS (SELECT 1 FROM admissions.offers o
                                          WHERE o.application_id = OLD.id
                                            AND o.status IN ('issued', 'accepted'))))) THEN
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
  'Application guard: bare self drafts from a published entry (never for an intake the person declined), applicant edits of a draft, submission, reassignment and the offer steps by their definers only (tasks 24, 27).';

-- ---------------------------------------------------------------------------
-- 2. Eligibility chain
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION admissions.guard_eligibility_decision() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_me uuid := app.person_id();
  v_last admissions.eligibility_decisions%ROWTYPE;
  v_requester uuid;
BEGIN
  IF v_me IS NULL OR NEW.decided_by IS DISTINCT FROM v_me THEN
    RAISE EXCEPTION 'admissions.permission_denied: a decision is the signed-in caller''s'
      USING ERRCODE = '42501';
  END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(73868533, pg_catalog.hashtext(NEW.application_id::text));
  SELECT d.* INTO v_last
    FROM admissions.eligibility_decisions d
   WHERE d.application_id = NEW.application_id
   ORDER BY d.sequence_no DESC
   LIMIT 1;
  IF NOT FOUND THEN
    IF NEW.decided_by_kind <> 'rule' THEN
      RAISE EXCEPTION 'admissions.eligibility_step_invalid: the rule decides first'
        USING ERRCODE = 'check_violation';
    END IF;
    NEW.sequence_no := 1;
    NEW.follows_decision_id := NULL;
  ELSE
    IF NEW.decided_by_kind <> 'person' THEN
      RAISE EXCEPTION 'admissions.eligibility_decided: the rule has decided already'
        USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.outcome = 'appeal_upheld' THEN
      -- An upheld appeal of a rejection that rested on not_eligible (task
      -- 27, Q-16, Decisions 50): only the appeal definer, only after a
      -- not_eligible (the rule's or a person's), and never by a person who
      -- took a decision of this chain (the appeal's independence).
      IF CURRENT_USER <> 'fn_admissions_offers' OR v_last.outcome <> 'not_eligible' THEN
        RAISE EXCEPTION 'admissions.eligibility_step_invalid: an upheld appeal follows a not_eligible'
          USING ERRCODE = 'check_violation';
      END IF;
      IF EXISTS (SELECT 1 FROM admissions.eligibility_decisions d
                  WHERE d.application_id = NEW.application_id AND d.decided_by = v_me) THEN
        RAISE EXCEPTION 'admissions.appeal_independence_required: the appeal is decided by someone else'
          USING ERRCODE = '42501';
      END IF;
    ELSIF v_last.decided_by_kind = 'rule' AND v_last.outcome = 'not_eligible' THEN
      IF NEW.outcome <> 'exception_requested' THEN
        RAISE EXCEPTION 'admissions.eligibility_step_invalid: only an exception request follows the rule''s refusal'
          USING ERRCODE = 'check_violation';
      END IF;
    ELSIF v_last.outcome = 'exception_requested' THEN
      IF NEW.outcome NOT IN ('exception_first_approval', 'not_eligible') THEN
        RAISE EXCEPTION 'admissions.eligibility_step_invalid: an exception request is approved first or refused'
          USING ERRCODE = 'check_violation';
      END IF;
      IF v_last.decided_by = v_me THEN
        RAISE EXCEPTION 'admissions.eligibility_self_decision: the requester never decides the exception'
          USING ERRCODE = '42501';
      END IF;
    ELSIF v_last.outcome = 'exception_first_approval' THEN
      -- Two different HQ officers approve (owner decision 2026-12-24): the
      -- second step is never the first approver's nor the requester's.
      IF NEW.outcome NOT IN ('exception_approved', 'not_eligible') THEN
        RAISE EXCEPTION 'admissions.eligibility_step_invalid: a first approval is completed or refused'
          USING ERRCODE = 'check_violation';
      END IF;
      SELECT d.decided_by INTO v_requester
        FROM admissions.eligibility_decisions d
       WHERE d.id = v_last.follows_decision_id;
      IF v_last.decided_by = v_me THEN
        RAISE EXCEPTION 'admissions.eligibility_second_approver_required: a second, different officer completes the approval'
          USING ERRCODE = '42501';
      END IF;
      IF v_requester IS NOT DISTINCT FROM v_me THEN
        RAISE EXCEPTION 'admissions.eligibility_self_decision: the requester never decides the exception'
          USING ERRCODE = '42501';
      END IF;
    ELSE
      RAISE EXCEPTION 'admissions.eligibility_decided: the eligibility chain has ended'
        USING ERRCODE = 'check_violation';
    END IF;
    NEW.sequence_no := v_last.sequence_no + 1;
    NEW.follows_decision_id := v_last.id;
    NEW.rule_version_id := v_last.rule_version_id;
  END IF;
  NEW.created_at := pg_catalog.clock_timestamp();
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION admissions.guard_eligibility_decision() IS
  'The eligibility decision chain: the rule first, exceptions only as HQ steps by two different officers, an upheld appeal after a not_eligible (tasks 26, 27; OPS-03, D8).';

-- ---------------------------------------------------------------------------
-- 3. Offer blockers
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION admissions.offer_blockers(p_application_id uuid)
  RETURNS text[]
  LANGUAGE sql
  STABLE
  SET search_path = pg_catalog, pg_temp
AS $fn$
  SELECT pg_catalog.array_remove(ARRAY[
      CASE WHEN COALESCE((SELECT d.outcome FROM admissions.eligibility_decisions d
                           WHERE d.application_id = p_application_id
                           ORDER BY d.sequence_no DESC LIMIT 1), '')
                NOT IN ('eligible', 'exception_approved', 'appeal_upheld')
           THEN 'eligibility_not_positive' END,
      CASE WHEN COALESCE((SELECT c.result FROM admissions.identity_confirmations c
                           WHERE c.application_id = p_application_id
                           ORDER BY c.created_at DESC, c.id DESC LIMIT 1), '')
                <> 'confirmed'
           THEN 'identity_not_confirmed' END
    ]::text[], NULL)
$fn$;
COMMENT ON FUNCTION admissions.offer_blockers(uuid) IS
  'Eligibility and identity blockers of an offer, as the caller may see them (CMS-ADM-04, Decisions 51; tasks 26, 27).';

-- ---------------------------------------------------------------------------
-- 4. Wider checks (validated in 20261224200400)
-- ---------------------------------------------------------------------------

ALTER TABLE admissions.eligibility_decisions
  ADD CONSTRAINT eligibility_decisions_outcome_known_v2
    CHECK (outcome IN ('eligible', 'not_eligible', 'exception_requested',
                       'exception_first_approval', 'exception_approved', 'appeal_upheld'))
    NOT VALID;
ALTER TABLE admissions.eligibility_decisions
  ADD CONSTRAINT eligibility_decisions_kind_outcome_v2 CHECK (
    (decided_by_kind = 'rule' AND outcome IN ('eligible', 'not_eligible') AND sequence_no = 1
     AND check_ids IS NOT NULL)
    OR (decided_by_kind = 'person'
        AND outcome IN ('exception_requested', 'exception_first_approval', 'exception_approved',
                        'not_eligible', 'appeal_upheld')
        AND sequence_no > 1 AND check_ids IS NULL)) NOT VALID;
ALTER TABLE admissions.eligibility_decisions
  ADD CONSTRAINT eligibility_decisions_positive_authorized_v2 CHECK (
    (outcome IN ('eligible', 'exception_approved', 'appeal_upheld'))
    = (program_authorization_id IS NOT NULL)) NOT VALID;
ALTER TABLE admissions.status_history
  ADD CONSTRAINT status_history_entity_type_known_v4 CHECK (entity_type IN (
    'admissions.lead', 'admissions.catalog_entry', 'admissions.application',
    'admissions.application_handler', 'admissions.offer', 'admissions.decision_appeal'))
    NOT VALID;
COMMENT ON TABLE admissions.status_history IS
  'Append-only status timeline of admissions entities (D8, D9): leads, catalog entries, applications (with HQ reassignments), offers and appeals, each by its own trigger or definer.';
