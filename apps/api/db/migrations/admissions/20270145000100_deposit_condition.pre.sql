-- The deposit offer condition (Milestone 2 task 5; follow-up of Milestone 1
-- tasks 18, 27 and 31; Decisions 55, Q-8; SRS CMS-ADM-04, CMS-FIN-01,
-- CMS-FIN-02; database design D3, D9).
--
-- An intake asks for a deposit when HQ's approved fee schedule in force
-- holds a `deposit` fee item for it (finance, migration 20270145000000):
-- off by default, switched on per intake through the two-person fee
-- approval. An offer for such an intake then carries the condition
-- `deposit`, which is met only when its deposit invoice is paid through
-- hosted checkout (the payment posted from the verified webhook): the
-- admissions worker asks finance and marks it met with the method
-- `payment` (admissions.meet_deposit_condition()). Nobody else can: the
-- counsellor's finding takes no deposit, and a client never reaches the
-- worker's definer. HQ may still waive it through the two-person waiver of
-- task 27b. Met once: a met condition is never decided again, so a
-- replayed webhook or a second job run changes nothing. Unpaid 30 days
-- after the offer was accepted, the worker marks it failed (method
-- `unpaid`, admissions.fail_unpaid_deposit()), and the counsellor may
-- then withdraw the offer with `conditions_cannot_be_met` (decision log
-- 2026-12-26, for owner review).
--
-- admissions.issue_offer() is owned by the NOINHERIT fn_admissions_offers
-- and cannot be replaced, so admissions.issue_offer_v2() sits beside it
-- with the deposit flag (the API asks finance for it, D9). The old one
-- could issue an offer without the deposit an intake asks for, and only its
-- owner could revoke app_api's grant (migrations never switch roles), so it
-- stays callable: no code calls it any more, and a new caller is a reviewed
-- change (decision log 2026-12-26).
--
-- migration-safety: allow AUDIT_SCHEMA -- reason: the text gate reads the functions' `SELECT ... INTO` as unqualified DML in a file whose functions set search_path; every table is schema-qualified and nothing touches the audit schema
-- migration-safety: allow GRANT, SECURITY_DEFINER, OWNER_TO -- reason: definers owned by the NOLOGIN fn_admissions_offers (D3), executable only by app_api or app_worker as FUNCTION_GRANTS lists

-- ---------------------------------------------------------------------------
-- The condition code and the `payment` and `unpaid` methods
-- ---------------------------------------------------------------------------

-- The wider checks are added NOT VALID here and the narrower ones they
-- replace are dropped after the deploy, where these are validated
-- (20270145000110, D20). Until then the old checks refuse a deposit
-- condition; no intake asks for a deposit before HQ approves a deposit fee
-- after this release, so nothing waits on them.
ALTER TABLE admissions.offer_conditions
  ADD CONSTRAINT offer_conditions_code_known_v2 CHECK (code = ANY (ARRAY[
    'final_transcript', 'english_test_result', 'qualification_completion',
    'original_documents', 'deposit'])) NOT VALID,
  ADD CONSTRAINT offer_conditions_method_known_v3 CHECK (method = ANY (ARRAY[
    'document', 'video_call', 'post', 'waiver', 'payment', 'unpaid'])) NOT VALID,
  -- A payment, or its absence by the deadline, decides a deposit, not a
  -- person: no decider then.
  ADD CONSTRAINT offer_conditions_decided_set_v2 CHECK (
    ((status = 'pending') = (decided_at IS NULL))
    AND ((status = 'pending') = (method IS NULL))
    AND ((status = 'pending' OR method IN ('payment', 'unpaid')) = (decided_by IS NULL))) NOT VALID,
  ADD CONSTRAINT offer_conditions_payment_deposit CHECK (
    ((method IS NOT DISTINCT FROM 'payment') <= (code = 'deposit' AND status = 'met'))
    AND ((method IS NOT DISTINCT FROM 'unpaid') <= (code = 'deposit' AND status = 'failed')))
    NOT VALID;

-- The condition guard of task 27, word for word, but for one more step: a
-- deposit failed unpaid by its deadline becomes met when its payment lands
-- late while the offer is still accepted (guard_deposit_condition() below
-- keeps that step to the worker's definer).
CREATE OR REPLACE FUNCTION admissions.guard_offer_condition_change() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF CURRENT_USER = (SELECT pg_catalog.pg_get_userbyid(c.relowner)
                         FROM pg_catalog.pg_class c WHERE c.oid = TG_RELID) THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'pending' THEN
      RAISE EXCEPTION 'admissions.condition_step_invalid: a condition starts pending'
        USING ERRCODE = 'check_violation';
    END IF;
    NEW.created_at := pg_catalog.now();
    RETURN NEW;
  END IF;
  IF NEW.id IS DISTINCT FROM OLD.id OR NEW.offer_id IS DISTINCT FROM OLD.offer_id
     OR NEW.code IS DISTINCT FROM OLD.code OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'admissions.offer_field_locked: a condition''s terms never change'
      USING ERRCODE = '42501';
  END IF;
  IF NOT ((OLD.status = 'pending' AND NEW.status IN ('met', 'failed'))
          OR (OLD.code = 'deposit' AND OLD.status = 'failed' AND OLD.method = 'unpaid'
              AND NEW.status = 'met' AND NEW.method = 'payment')) THEN
    RAISE EXCEPTION 'admissions.condition_decided: a condition is decided once'
      USING ERRCODE = 'check_violation';
  END IF;
  NEW.decided_at := pg_catalog.now();
  RETURN NEW;
END
$fn$;

-- A deposit is met only by its payment (the worker's definer) or by an
-- approved HQ waiver (task 27b's guard checks the waiver), and fails only
-- unpaid by its deadline (the worker's definer), never by a counsellor's
-- finding. The `payment` and `unpaid` methods only for a deposit and only
-- from the worker's definers (owner fn_admissions_offers; the counsellor's
-- definer of the same owner takes neither method).
CREATE FUNCTION admissions.guard_deposit_condition() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF CURRENT_USER = (SELECT pg_catalog.pg_get_userbyid(c.relowner)
                         FROM pg_catalog.pg_class c WHERE c.oid = TG_RELID) THEN
    RETURN NEW;
  END IF;
  IF OLD.status = 'failed' AND OLD.method = 'unpaid' AND NOT (
       NEW.status = 'met' AND NEW.method = 'payment' AND CURRENT_USER = 'fn_admissions_offers') THEN
    RAISE EXCEPTION 'admissions.deposit_condition_locked: a deposit failed unpaid is met only by its late payment'
      USING ERRCODE = '42501';
  END IF;
  IF NEW.status IS DISTINCT FROM OLD.status AND NEW.code = 'deposit'
     AND NOT ((NEW.status = 'met' AND NEW.method IN ('payment', 'waiver'))
              OR (NEW.status = 'failed' AND NEW.method = 'unpaid')) THEN
    RAISE EXCEPTION 'admissions.deposit_condition_locked: a deposit is decided only by its payment, its deadline or an approved waiver'
      USING ERRCODE = '42501';
  END IF;
  IF NEW.method IN ('payment', 'unpaid') AND OLD.method IS DISTINCT FROM NEW.method
     AND (NEW.code <> 'deposit' OR CURRENT_USER <> 'fn_admissions_offers') THEN
    RAISE EXCEPTION 'admissions.deposit_condition_locked: only a deposit is decided by payment or deadline'
      USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION admissions.guard_deposit_condition() IS
  'Offer condition guard: a deposit is decided only by its payment, its deadline or an approved waiver (Milestone 2 task 5).';
CREATE TRIGGER guard_deposit BEFORE UPDATE ON admissions.offer_conditions
  FOR EACH ROW EXECUTE FUNCTION admissions.guard_deposit_condition();

-- The definers' update policy checks that the signed-in person decides; a
-- deposit decided by its payment or deadline has no person, so it gets its
-- own, as narrow as the trigger.
CREATE POLICY offers_update_deposit ON admissions.offer_conditions FOR UPDATE
  TO fn_admissions_offers
  USING (code = 'deposit' AND (status = 'pending' OR (status = 'failed' AND method = 'unpaid')))
  WITH CHECK (code = 'deposit' AND decided_by IS NULL
              AND ((status = 'met' AND method = 'payment')
                   OR (status = 'failed' AND method = 'unpaid')));

-- ---------------------------------------------------------------------------
-- Issuing an offer with the deposit flag (app_api, the counsellor)
-- ---------------------------------------------------------------------------

-- As admissions.issue_offer() (task 27), plus the condition `deposit` when
-- p_deposit is true: the API sets it from finance.intake_deposit() for the
-- application's intake (D9: asked in its own transaction). A deposit makes
-- the offer conditional. The counsellor's own codes never include it.
CREATE FUNCTION admissions.issue_offer_v2(p_application_id uuid, p_conditions text[],
                                          p_response_days integer,
                                          p_program_authorization_id uuid, p_deposit boolean)
  RETURNS uuid
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_app admissions.applications%ROWTYPE;
  v_conditions text[] := COALESCE(p_conditions, ARRAY[]::text[]);
  v_id uuid;
BEGIN
  v_app := admissions.offers_application(p_application_id);
  PERFORM admissions.assert_offer_counsellor(v_app);
  IF v_app.status NOT IN ('submitted', 'under_review', 'waitlisted', 'offer_made') THEN
    RAISE EXCEPTION 'admissions.application_not_open: an offer needs an open application'
      USING ERRCODE = 'check_violation';
  END IF;
  IF admissions.has_live_offer(v_app.id) THEN
    RAISE EXCEPTION 'admissions.offer_live: the application has a live offer'
      USING ERRCODE = 'check_violation';
  END IF;
  IF pg_catalog.cardinality(admissions.offer_blockers(v_app.id)) > 0 THEN
    RAISE EXCEPTION 'admissions.offer_blocked: eligibility or identity is not settled'
      USING ERRCODE = 'check_violation';
  END IF;
  IF p_program_authorization_id IS NULL THEN
    RAISE EXCEPTION 'admissions.gate_required: an offer keeps the gate''s authorization'
      USING ERRCODE = 'check_violation';
  END IF;
  IF p_deposit IS NULL OR p_response_days IS NULL OR p_response_days NOT BETWEEN 7 AND 60
     OR pg_catalog.cardinality(v_conditions) > 4
     OR EXISTS (SELECT 1 FROM pg_catalog.unnest(v_conditions) c(code)
                 WHERE c.code IS NULL
                    OR c.code NOT IN ('final_transcript', 'english_test_result',
                                      'qualification_completion', 'original_documents'))
     OR (SELECT pg_catalog.count(DISTINCT c.code) FROM pg_catalog.unnest(v_conditions) c(code))
        <> pg_catalog.cardinality(v_conditions) THEN
    RAISE EXCEPTION 'admissions.offer_invalid: response window or conditions'
      USING ERRCODE = 'check_violation';
  END IF;
  IF (SELECT pg_catalog.count(*) FROM admissions.offers o WHERE o.application_id = v_app.id) >= 5 THEN
    RAISE EXCEPTION 'admissions.offer_limit: too many offers for this application'
      USING ERRCODE = 'check_violation';
  END IF;
  IF p_deposit THEN
    v_conditions := v_conditions || 'deposit'::text;
  END IF;
  INSERT INTO admissions.offers (application_id, kind, response_days, expires_at, issued_by,
                                 issued_for_tenant_id, program_authorization_id)
  VALUES (v_app.id,
          CASE WHEN pg_catalog.cardinality(v_conditions) > 0 THEN 'conditional'
               ELSE 'unconditional' END,
          p_response_days, pg_catalog.now() + pg_catalog.make_interval(days => p_response_days),
          app.person_id(), v_app.handling_tenant_id, p_program_authorization_id)
  RETURNING id INTO v_id;
  INSERT INTO admissions.offer_conditions (offer_id, code)
  SELECT v_id, c.code FROM pg_catalog.unnest(v_conditions) c(code);
  IF v_app.status <> 'offer_made' THEN
    UPDATE admissions.applications a SET status = 'offer_made' WHERE a.id = v_app.id;
  END IF;
  PERFORM admissions.queue_applicant_notice(v_app, 'offer_issued', v_id);
  RETURN v_id;
END
$fn$;
COMMENT ON FUNCTION admissions.issue_offer_v2(uuid, text[], integer, uuid, boolean) IS
  'The counsellor issues an offer, with the deposit condition when the intake asks for one (CMS-ADM-04; Milestone 2 task 5).';

-- ---------------------------------------------------------------------------
-- What finance needs to bill the deposit (app_api, HQ's book only)
-- ---------------------------------------------------------------------------

-- A deposit condition that may be billed: pending, on an accepted offer,
-- asked in HQ's scope (HQ collects pilot fees, Q-8). Answers the applicant,
-- the intake and the offer's issue day (UTC), so finance checks the bill-to
-- person and bills the deposit fee item in force when the offer was made;
-- no row otherwise.
CREATE FUNCTION admissions.deposit_billing_facts(p_condition_id uuid)
  RETURNS TABLE (person_id uuid, intake_id uuid, offer_issued_on date)
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
  SELECT a.person_id, a.intake_id, (o.issued_at AT TIME ZONE 'UTC')::date
    FROM admissions.offer_conditions c
    JOIN admissions.offers o ON o.id = c.offer_id
    JOIN admissions.applications a ON a.id = o.application_id
   WHERE c.id = p_condition_id AND c.code = 'deposit' AND c.status = 'pending'
     AND o.status = 'accepted'
     AND app.hq_tenant_id() = ANY (app.tenant_ids())
$fn$;
COMMENT ON FUNCTION admissions.deposit_billing_facts(uuid) IS
  'The applicant, intake and offer day of a pending deposit condition of an accepted offer, for HQ''s deposit invoice (Milestone 2 task 5).';

-- ---------------------------------------------------------------------------
-- The worker: pending deposits, and meeting one once it is paid (app_worker)
-- ---------------------------------------------------------------------------

-- Deposit conditions of accepted offers still awaiting their payment
-- (pending, or failed unpaid by the deadline) in id order after p_after
-- (NULL: from the start), at most p_limit (1 to 500): condition ids only.
-- The worker keeps its place between runs, so unpaid ones never hide the
-- rest.
CREATE FUNCTION admissions.pending_deposit_conditions(p_after uuid, p_limit integer)
  RETURNS TABLE (condition_id uuid)
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
  SELECT c.id
    FROM admissions.offer_conditions c
    JOIN admissions.offers o ON o.id = c.offer_id
   WHERE c.code = 'deposit' AND o.status = 'accepted'
     AND (c.status = 'pending' OR (c.status = 'failed' AND c.method = 'unpaid'))
     AND (p_after IS NULL OR c.id > p_after)
   ORDER BY c.id
   LIMIT LEAST(GREATEST(COALESCE(p_limit, 0), 1), 500)
$fn$;
COMMENT ON FUNCTION admissions.pending_deposit_conditions(uuid, integer) IS
  'Pending deposit conditions of accepted offers, for the deposit job (Milestone 2 task 5).';

-- Marks a deposit condition of an accepted offer met by payment, after the
-- worker found its deposit invoice paid in finance: a pending one, or one
-- failed unpaid by the deadline whose payment landed late while the offer
-- is still accepted (the payment is honoured, never kept while the offer
-- stands lost). Returns the application's id when this call met it (for the
-- audit event); NULL otherwise (met before, by payment or waiver, or its
-- offer ended): a second run is a no-op. The applicant is told.
CREATE FUNCTION admissions.meet_deposit_condition(p_condition_id uuid)
  RETURNS uuid
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_app admissions.applications%ROWTYPE;
  v_application uuid;
  v_status text;
BEGIN
  SELECT c.status, o.application_id INTO v_status, v_application
    FROM admissions.offer_conditions c
    JOIN admissions.offers o ON o.id = c.offer_id
   WHERE c.id = p_condition_id AND c.code = 'deposit'
     AND (c.status = 'pending' OR (c.status = 'failed' AND c.method = 'unpaid'))
     AND o.status = 'accepted'
     FOR UPDATE OF o, c;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;
  SELECT a.* INTO v_app FROM admissions.applications a WHERE a.id = v_application;
  UPDATE admissions.offer_conditions c
     SET status = 'met', method = 'payment', decided_at = pg_catalog.now()
   WHERE c.id = p_condition_id;
  -- One `condition_decided` notice per condition (applicant_notices_subject_once):
  -- a deposit met late after its failure was told once already, and the
  -- portal shows it met (decision log 2026-12-26).
  IF v_status = 'pending' THEN
    PERFORM admissions.queue_applicant_notice(v_app, 'condition_decided', p_condition_id);
  END IF;
  RETURN v_app.id;
END
$fn$;
COMMENT ON FUNCTION admissions.meet_deposit_condition(uuid) IS
  'The worker marks a pending deposit condition met once its invoice is paid through hosted checkout (Milestone 2 task 5).';

-- Pending deposit conditions of offers accepted more than 30 days ago (the
-- worker fails only those whose issued deposit invoice is due and unpaid),
-- without an open HQ waiver (one requested and not yet approved or refused
-- pauses the deadline, task 27b), leaving out p_skip (conditions whose step
-- failed in this run, so they never block the rest), at most p_limit (1 to
-- 500): the worker asks finance whether exactly these
-- are paid, meets the paid ones and fails only the rest
-- (admissions.fail_unpaid_deposit()), so a payment posted between two steps
-- is never failed. The 30 days are a decision taken under standing
-- authority, for owner review (decision log 2026-12-26).
CREATE FUNCTION admissions.overdue_deposit_conditions(p_skip uuid[], p_limit integer)
  RETURNS TABLE (condition_id uuid)
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
  SELECT c.id
    FROM admissions.offer_conditions c
    JOIN admissions.offers o ON o.id = c.offer_id
   WHERE c.code = 'deposit' AND c.status = 'pending' AND o.status = 'accepted'
     AND o.decided_at <= pg_catalog.now() - interval '30 days'
     AND NOT (c.id = ANY (COALESCE(p_skip, ARRAY[]::uuid[])))
     AND NOT EXISTS (
       SELECT 1 FROM admissions.condition_waiver_decisions d
        WHERE d.condition_id = c.id
        GROUP BY d.condition_id
       HAVING pg_catalog.bool_and(d.step NOT IN ('approved', 'refused')))
   ORDER BY o.decided_at, c.id
   LIMIT LEAST(GREATEST(COALESCE(p_limit, 0), 1), 500)
$fn$;
COMMENT ON FUNCTION admissions.overdue_deposit_conditions(uuid[], integer) IS
  'Deposits still pending 30 days after the offer was accepted (Milestone 2 task 5, for owner review).';

-- Fails one deposit whose issued invoice the worker found due and unpaid in
-- finance just before (method `unpaid`), when it is still pending and overdue, so the counsellor may
-- withdraw the offer with `conditions_cannot_be_met`. Returns the
-- application's id when this call failed it, NULL otherwise. A payment that
-- still lands while the offer stays accepted is honoured:
-- admissions.meet_deposit_condition() also meets a deposit failed unpaid.
CREATE FUNCTION admissions.fail_unpaid_deposit(p_condition_id uuid)
  RETURNS uuid
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_app admissions.applications%ROWTYPE;
BEGIN
  SELECT a.* INTO v_app
    FROM admissions.offer_conditions c
    JOIN admissions.offers o ON o.id = c.offer_id
    JOIN admissions.applications a ON a.id = o.application_id
   WHERE c.id = p_condition_id AND c.code = 'deposit' AND c.status = 'pending'
     AND o.status = 'accepted' AND o.decided_at <= pg_catalog.now() - interval '30 days'
     AND NOT EXISTS (
       SELECT 1 FROM admissions.condition_waiver_decisions d
        WHERE d.condition_id = c.id
        GROUP BY d.condition_id
       HAVING pg_catalog.bool_and(d.step NOT IN ('approved', 'refused')))
     FOR UPDATE OF o, c;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;
  UPDATE admissions.offer_conditions c
     SET status = 'failed', method = 'unpaid', decided_at = pg_catalog.now()
   WHERE c.id = p_condition_id AND c.status = 'pending';
  PERFORM admissions.queue_applicant_notice(v_app, 'condition_decided', p_condition_id);
  RETURN v_app.id;
END
$fn$;
COMMENT ON FUNCTION admissions.fail_unpaid_deposit(uuid) IS
  'The worker fails an overdue deposit it found unpaid (Milestone 2 task 5, for owner review).';

-- A withdrawal for failed conditions holds only while a condition is still
-- failed when the offer row is locked: admissions.withdraw_offer() reads the
-- conditions before it locks the offer (it cannot be replaced), and
-- admissions.meet_deposit_condition() locks the offer before it meets a late
-- deposit, so this re-check under the row lock refuses a withdrawal whose
-- only failed deposit was just met by its payment (review of task 5).
CREATE FUNCTION admissions.guard_offer_withdrawal() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF NEW.status = 'withdrawn' AND OLD.status = 'accepted'
     AND NEW.withdrawal_reason_code = 'conditions_cannot_be_met'
     AND NOT EXISTS (SELECT 1 FROM admissions.offer_conditions c
                      WHERE c.offer_id = NEW.id AND c.status = 'failed') THEN
    RAISE EXCEPTION 'admissions.offer_not_open: no condition of this offer is failed any more'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION admissions.guard_offer_withdrawal() IS
  'Offer guard: a withdrawal for failed conditions needs a failed condition under the row lock (Milestone 2 task 5).';
-- Named to fire after sis's refuse_enrolled_withdrawal (BEFORE triggers run
-- in name order): an offer that became a student record is refused as such
-- first (admissions.offer_enrolled), whatever its conditions.
CREATE TRIGGER withdrawal_conditions_guard BEFORE UPDATE OF status ON admissions.offers
  FOR EACH ROW EXECUTE FUNCTION admissions.guard_offer_withdrawal();

-- Deposit conditions whose offer ended (declined, expired or withdrawn) in
-- the last 180 days and were never met by payment, at most p_limit (1 to
-- 500): the worker asks finance whether any was paid anyway (a checkout
-- opened before the offer ended) and raises an alert, so finance refunds it
-- (task 54); a payment is never kept for a lost offer.
CREATE FUNCTION admissions.ended_deposit_conditions(p_limit integer)
  RETURNS TABLE (condition_id uuid)
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
  SELECT c.id
    FROM admissions.offer_conditions c
    JOIN admissions.offers o ON o.id = c.offer_id
   WHERE c.code = 'deposit' AND c.method IS DISTINCT FROM 'payment'
     AND o.status IN ('declined', 'expired', 'withdrawn')
     AND o.decided_at > pg_catalog.now() - interval '180 days'
   ORDER BY o.decided_at DESC, c.id
   LIMIT LEAST(GREATEST(COALESCE(p_limit, 0), 1), 500)
$fn$;
COMMENT ON FUNCTION admissions.ended_deposit_conditions(integer) IS
  'Deposit conditions of offers ended in the last 180 days and never met by payment, for the refund alert (Milestone 2 task 5).';

-- ---------------------------------------------------------------------------
-- Grants (they must match apps/api/src/platform/db/checks/rls-manifest.ts)
-- ---------------------------------------------------------------------------

REVOKE ALL ON FUNCTION
  admissions.guard_deposit_condition(),
  admissions.issue_offer_v2(uuid, text[], integer, uuid, boolean),
  admissions.deposit_billing_facts(uuid),
  admissions.pending_deposit_conditions(uuid, integer),
  admissions.meet_deposit_condition(uuid),
  admissions.overdue_deposit_conditions(uuid[], integer),
  admissions.fail_unpaid_deposit(uuid),
  admissions.guard_offer_withdrawal(),
  admissions.ended_deposit_conditions(integer)
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION admissions.issue_offer_v2(uuid, text[], integer, uuid, boolean)
  TO app_api;
GRANT EXECUTE ON FUNCTION admissions.deposit_billing_facts(uuid) TO app_api;
GRANT EXECUTE ON FUNCTION admissions.pending_deposit_conditions(uuid, integer),
  admissions.meet_deposit_condition(uuid),
  admissions.overdue_deposit_conditions(uuid[], integer),
  admissions.fail_unpaid_deposit(uuid),
  admissions.ended_deposit_conditions(integer)
  TO app_worker;

-- ALTER ... OWNER TO needs CREATE on the schema for the new owner; granted
-- only for the hand-over and revoked right after.
GRANT CREATE ON SCHEMA admissions TO fn_admissions_offers;
ALTER FUNCTION admissions.issue_offer_v2(uuid, text[], integer, uuid, boolean)
  OWNER TO fn_admissions_offers;
ALTER FUNCTION admissions.deposit_billing_facts(uuid) OWNER TO fn_admissions_offers;
ALTER FUNCTION admissions.pending_deposit_conditions(uuid, integer) OWNER TO fn_admissions_offers;
ALTER FUNCTION admissions.meet_deposit_condition(uuid) OWNER TO fn_admissions_offers;
ALTER FUNCTION admissions.overdue_deposit_conditions(uuid[], integer) OWNER TO fn_admissions_offers;
ALTER FUNCTION admissions.fail_unpaid_deposit(uuid) OWNER TO fn_admissions_offers;
ALTER FUNCTION admissions.ended_deposit_conditions(integer) OWNER TO fn_admissions_offers;
REVOKE CREATE ON SCHEMA admissions FROM fn_admissions_offers;
