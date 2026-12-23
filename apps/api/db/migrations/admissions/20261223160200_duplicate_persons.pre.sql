-- Duplicate-person detection and the HQ review queue (Milestone 1 task 25;
-- SRS "global student identity" (student portability), OPS-02; database
-- design D3 "SECURITY DEFINER rules", D8, D9, D14, D23; data model 2.2,
-- 2.6; decision log 2026-12-23).
--
-- HQ owns the one global identity of each person. When an applicant
-- submits, the API stores their identity HMAC (core.index_applicant_identity(),
-- 20261223160100) and then asks admissions.flag_duplicate_persons() to
-- compare it with every other person's. A match is flagged, never refused:
-- the submission goes on exactly as without one, the applicant's answer is
-- the same, and the franchise handling the application never learns that
-- the person exists elsewhere. The flag goes to an HQ queue that holds IDs
-- only (no name, birth date or HMAC), where an HQ admissions officer
-- (`admissions.duplicate_person.review`, checked in the database too)
-- keeps the two records separate or links them.
--
-- admissions.duplicate_person_flags (kind T on the HQ tenant): one row per
--   pair of persons whose identity HMACs matched under one key version.
--   Status machine, checked by its guard trigger:
--     open -> kept_separate        (one officer: nothing changes)
--     open -> link_proposed        (one officer proposes a link)
--     link_proposed -> linked      (a second, different officer approves)
--     link_proposed -> open        (any officer rejects; the proposer may withdraw)
--     kept_separate | linked -> open  (reopen: the decision is reversed by
--                                      a new record, never by an edit)
--   Linking is a human decision with two-person approval; no AI path and
--   no automatic path reaches it (AGENTS.md section 4).
-- admissions.duplicate_person_events (kind T on the HQ tenant, append-only):
--   every status of every flag (the first and each step), with who acted:
--   the flag's timeline, written only by the status trigger.
--
-- Who never matches: a person who is not active (an erased person also has
-- no HMAC), a person with no live application (checked at every match by
-- core.person_has_live_application(); core.unindex_applicant_identity()
-- also clears a withdrawn applicant's HMAC), a person under an active
-- legal hold (privacy.person_on_hold()), and an HMAC of another key version.
--
-- Both definers belong to fn_admissions_dedupe, the owner of the duplicate
-- lead check, which already holds core.caller_holds_hq_admissions_permission();
-- the flags of one person change one at a time under advisory key 29
-- (keyed class 73868529, hashtext(person id)), always after the holds lock
-- 24 and in sorted person order, so a flag and a decision about the same
-- persons never interleave or wait in a cycle. The worker repeats the match
-- for every open application (admissions.flag_open_duplicate_persons()).
--
-- Squawk: row versions are small bounded integers, not keys.
-- squawk-ignore-file prefer-bigint-over-int
--
-- migration-safety: allow AUDIT_SCHEMA, GRANT, SECURITY_DEFINER, OWNER_TO -- reason: definers owned by the NOLOGIN fn_admissions_dedupe (D3), executable only by app_api and app_worker as FUNCTION_GRANTS lists; exact grants of the RLS manifest entries, an exact source-read grant on core.persons (active persons only), and one audit insert policy limited to the HQ stream and the two duplicate-person actions (codes and IDs only, D12)

-- ---------------------------------------------------------------------------
-- The flags (the HQ queue)
-- ---------------------------------------------------------------------------

CREATE TABLE admissions.duplicate_person_flags (
  -- Always the HQ tenant: the identity is HQ's (FMS-09, task 25).
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT app.uuidv7(),
  -- The person whose submission found the match, and the matching person
  -- (core.persons, loose references): IDs only.
  person_id uuid NOT NULL,
  other_person_id uuid NOT NULL,
  -- The submitted application that found it (admissions.applications, loose).
  application_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'open',
  -- The officer who proposed the link (link_proposed and linked).
  proposed_by uuid,
  proposed_at timestamptz,
  -- The officer who kept them separate, or the second officer who approved
  -- the link.
  decided_by uuid,
  decided_at timestamptz,
  row_version integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (tenant_id, id),
  CONSTRAINT duplicate_person_flags_hq_only CHECK (tenant_id = app.hq_tenant_id()),
  CONSTRAINT duplicate_person_flags_two_persons CHECK (other_person_id <> person_id),
  CONSTRAINT duplicate_person_flags_status_known
    CHECK (status IN ('open', 'link_proposed', 'kept_separate', 'linked')),
  -- Who acted, per status; a link always has two different officers.
  CONSTRAINT duplicate_person_flags_actors CHECK (
    (status = 'open' AND proposed_by IS NULL AND decided_by IS NULL)
    OR (status = 'link_proposed' AND proposed_by IS NOT NULL AND decided_by IS NULL)
    OR (status = 'kept_separate' AND proposed_by IS NULL AND decided_by IS NOT NULL)
    OR (status = 'linked' AND proposed_by IS NOT NULL AND decided_by IS NOT NULL
        AND decided_by <> proposed_by)),
  CONSTRAINT duplicate_person_flags_proposed_pair
    CHECK ((proposed_by IS NULL) = (proposed_at IS NULL)),
  CONSTRAINT duplicate_person_flags_decided_pair
    CHECK ((decided_by IS NULL) = (decided_at IS NULL)),
  CONSTRAINT duplicate_person_flags_row_version_positive CHECK (row_version > 0)
);
COMMENT ON TABLE admissions.duplicate_person_flags IS
  'HQ queue of persons whose identity HMACs match (task 25): IDs only, written only by fn_admissions_dedupe.';
COMMENT ON COLUMN admissions.duplicate_person_flags.tenant_id IS 'class=internal';
COMMENT ON COLUMN admissions.duplicate_person_flags.id IS 'class=internal';
COMMENT ON COLUMN admissions.duplicate_person_flags.person_id IS 'class=internal';
COMMENT ON COLUMN admissions.duplicate_person_flags.other_person_id IS 'class=internal';
COMMENT ON COLUMN admissions.duplicate_person_flags.application_id IS 'class=internal';
COMMENT ON COLUMN admissions.duplicate_person_flags.status IS 'class=internal';
COMMENT ON COLUMN admissions.duplicate_person_flags.proposed_by IS 'class=internal';
COMMENT ON COLUMN admissions.duplicate_person_flags.proposed_at IS 'class=internal';
COMMENT ON COLUMN admissions.duplicate_person_flags.decided_by IS 'class=internal';
COMMENT ON COLUMN admissions.duplicate_person_flags.decided_at IS 'class=internal';
COMMENT ON COLUMN admissions.duplicate_person_flags.row_version IS 'class=internal';
COMMENT ON COLUMN admissions.duplicate_person_flags.created_at IS 'class=internal';
COMMENT ON COLUMN admissions.duplicate_person_flags.updated_at IS 'class=internal';
-- One flag per pair of persons, whichever submitted first.
CREATE UNIQUE INDEX duplicate_person_flags_pair_unique
  ON admissions.duplicate_person_flags (tenant_id, LEAST(person_id, other_person_id),
                                        GREATEST(person_id, other_person_id));
-- The HQ queue, newest first with keyset pages, optionally by status.
CREATE INDEX duplicate_person_flags_queue_idx
  ON admissions.duplicate_person_flags (tenant_id, status, id DESC);
CREATE TRIGGER keep_tenant_key BEFORE UPDATE ON admissions.duplicate_person_flags
  FOR EACH ROW EXECUTE FUNCTION app.refuse_tenant_key_change();

ALTER TABLE admissions.duplicate_person_flags ENABLE ROW LEVEL SECURITY;
ALTER TABLE admissions.duplicate_person_flags FORCE ROW LEVEL SECURITY;
-- Only callers with the HQ tenant in scope see the queue; a franchise and
-- an applicant never read it (the routes also check the permission).
CREATE POLICY t_select ON admissions.duplicate_person_flags FOR SELECT TO app_api
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY hq_select ON admissions.duplicate_person_flags FOR SELECT TO app_api_hq
  USING ((SELECT app.scope_all()));
CREATE POLICY dedupe_select ON admissions.duplicate_person_flags FOR SELECT
  TO fn_admissions_dedupe
  USING (true);
CREATE POLICY dedupe_insert ON admissions.duplicate_person_flags FOR INSERT
  TO fn_admissions_dedupe
  WITH CHECK (tenant_id = app.hq_tenant_id() AND status = 'open');
CREATE POLICY dedupe_update ON admissions.duplicate_person_flags FOR UPDATE
  TO fn_admissions_dedupe
  USING (true) WITH CHECK (tenant_id = app.hq_tenant_id());

-- ---------------------------------------------------------------------------
-- The flag timeline (append-only)
-- ---------------------------------------------------------------------------

CREATE TABLE admissions.duplicate_person_events (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT app.uuidv7(),
  flag_id uuid NOT NULL,
  -- NULL for the first row (the flag was raised).
  from_status text,
  to_status text NOT NULL,
  -- `system` when a submission raised the flag; `person` (the signed-in
  -- officer) for every decision.
  actor_type text NOT NULL,
  actor_id uuid,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, flag_id) REFERENCES admissions.duplicate_person_flags (tenant_id, id),
  CONSTRAINT duplicate_person_events_hq_only CHECK (tenant_id = app.hq_tenant_id()),
  CONSTRAINT duplicate_person_events_status_known CHECK (
    (from_status IS NULL OR from_status IN ('open', 'link_proposed', 'kept_separate', 'linked'))
    AND to_status IN ('open', 'link_proposed', 'kept_separate', 'linked')),
  CONSTRAINT duplicate_person_events_status_changes
    CHECK (from_status IS DISTINCT FROM to_status),
  CONSTRAINT duplicate_person_events_actor CHECK (
    (actor_type = 'system' AND actor_id IS NULL AND from_status IS NULL)
    OR (actor_type = 'person' AND actor_id IS NOT NULL AND from_status IS NOT NULL))
);
COMMENT ON TABLE admissions.duplicate_person_events IS
  'Append-only timeline of each duplicate-person flag (task 25, D8): written only by its status trigger.';
COMMENT ON COLUMN admissions.duplicate_person_events.tenant_id IS 'class=internal';
COMMENT ON COLUMN admissions.duplicate_person_events.id IS 'class=internal';
COMMENT ON COLUMN admissions.duplicate_person_events.flag_id IS 'class=internal';
COMMENT ON COLUMN admissions.duplicate_person_events.from_status IS 'class=internal';
COMMENT ON COLUMN admissions.duplicate_person_events.to_status IS 'class=internal';
COMMENT ON COLUMN admissions.duplicate_person_events.actor_type IS 'class=internal';
COMMENT ON COLUMN admissions.duplicate_person_events.actor_id IS 'class=internal';
COMMENT ON COLUMN admissions.duplicate_person_events.created_at IS 'class=internal';
CREATE INDEX duplicate_person_events_flag_idx
  ON admissions.duplicate_person_events (tenant_id, flag_id, created_at);

CREATE TRIGGER append_only_row BEFORE UPDATE OR DELETE ON admissions.duplicate_person_events
  FOR EACH ROW EXECUTE FUNCTION app.refuse_append_only_change();
CREATE TRIGGER append_only_truncate BEFORE TRUNCATE ON admissions.duplicate_person_events
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();

ALTER TABLE admissions.duplicate_person_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE admissions.duplicate_person_events FORCE ROW LEVEL SECURITY;
CREATE POLICY t_select ON admissions.duplicate_person_events FOR SELECT TO app_api
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY hq_select ON admissions.duplicate_person_events FOR SELECT TO app_api_hq
  USING ((SELECT app.scope_all()));
CREATE POLICY dedupe_insert ON admissions.duplicate_person_events FOR INSERT
  TO fn_admissions_dedupe
  WITH CHECK (tenant_id = app.hq_tenant_id());

-- ---------------------------------------------------------------------------
-- The status machine (guard and timeline triggers)
-- ---------------------------------------------------------------------------

-- Every flag starts `open` and moves only along the steps in the header; a
-- decision is always the signed-in caller's, never one of the flag's two
-- persons, and the approver of a link is never its proposer. The definer below checks the permission, the scope
-- and the persons; this trigger keeps the machine for any writer.
CREATE FUNCTION admissions.guard_duplicate_person_flag() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_me uuid := app.person_id();
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'open' OR NEW.row_version <> 1 THEN
      RAISE EXCEPTION 'admissions.duplicate_person_transition_invalid: a flag starts open'
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.person_id IS DISTINCT FROM OLD.person_id
     OR NEW.other_person_id IS DISTINCT FROM OLD.other_person_id
     OR NEW.application_id IS DISTINCT FROM OLD.application_id
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'admissions.duplicate_person_transition_invalid: a flag names its persons once'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.status IS NOT DISTINCT FROM OLD.status THEN
    RAISE EXCEPTION 'admissions.duplicate_person_transition_invalid: every change is a step'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NOT ((OLD.status = 'open' AND NEW.status IN ('kept_separate', 'link_proposed'))
          OR (OLD.status = 'link_proposed' AND NEW.status IN ('linked', 'open'))
          OR (OLD.status IN ('kept_separate', 'linked') AND NEW.status = 'open')) THEN
    RAISE EXCEPTION 'admissions.duplicate_person_transition_invalid: not an allowed step'
      USING ERRCODE = 'check_violation';
  END IF;
  IF v_me IS NULL THEN
    RAISE EXCEPTION 'admissions.permission_denied: a decision is a signed-in person''s'
      USING ERRCODE = '42501';
  END IF;
  IF v_me IN (OLD.person_id, OLD.other_person_id) THEN
    RAISE EXCEPTION 'admissions.permission_denied: an officer never decides a flag about themself'
      USING ERRCODE = '42501';
  END IF;
  IF NEW.status = 'link_proposed' AND NEW.proposed_by IS DISTINCT FROM v_me THEN
    RAISE EXCEPTION 'admissions.permission_denied: the proposer is the caller'
      USING ERRCODE = '42501';
  END IF;
  IF NEW.status IN ('kept_separate', 'linked') AND NEW.decided_by IS DISTINCT FROM v_me THEN
    RAISE EXCEPTION 'admissions.permission_denied: the decider is the caller'
      USING ERRCODE = '42501';
  END IF;
  -- Two-person approval: the approver of a link is never its proposer.
  IF NEW.status = 'linked' AND NEW.proposed_by IS NOT DISTINCT FROM OLD.proposed_by
     AND OLD.proposed_by = v_me THEN
    RAISE EXCEPTION 'admissions.duplicate_person_self_approval: a second officer approves the link'
      USING ERRCODE = '42501';
  END IF;
  IF NEW.status = 'linked' AND NEW.proposed_by IS DISTINCT FROM OLD.proposed_by THEN
    RAISE EXCEPTION 'admissions.duplicate_person_transition_invalid: the proposal stays as made'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.row_version <> OLD.row_version + 1 THEN
    RAISE EXCEPTION 'admissions.duplicate_person_transition_invalid: the row version steps by one'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION admissions.guard_duplicate_person_flag() IS
  'The duplicate-person flag status machine and its two-person rule (task 25, D8).';
-- A trigger function: triggers run it without an EXECUTE check.
REVOKE ALL ON FUNCTION admissions.guard_duplicate_person_flag() FROM PUBLIC;
CREATE TRIGGER guard_flag BEFORE INSERT OR UPDATE ON admissions.duplicate_person_flags
  FOR EACH ROW EXECUTE FUNCTION admissions.guard_duplicate_person_flag();

-- Every status, the first one and each step, becomes a timeline row with
-- the signed-in officer (the first row is the system's: a submission raised
-- it). Runs as the writer, fn_admissions_dedupe.
CREATE FUNCTION admissions.record_duplicate_person_status() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF TG_OP = 'INSERT' THEN
    INSERT INTO admissions.duplicate_person_events (tenant_id, flag_id, from_status, to_status,
                                                    actor_type, actor_id)
    VALUES (NEW.tenant_id, NEW.id, NULL, NEW.status, 'system', NULL);
  ELSE
    INSERT INTO admissions.duplicate_person_events (tenant_id, flag_id, from_status, to_status,
                                                    actor_type, actor_id)
    VALUES (NEW.tenant_id, NEW.id, OLD.status, NEW.status, 'person', app.person_id());
  END IF;
  RETURN NULL;
END
$fn$;
COMMENT ON FUNCTION admissions.record_duplicate_person_status() IS
  'Writes the timeline row of every duplicate-person flag status (task 25, D8).';
REVOKE ALL ON FUNCTION admissions.record_duplicate_person_status() FROM PUBLIC;
CREATE TRIGGER record_status AFTER INSERT OR UPDATE ON admissions.duplicate_person_flags
  FOR EACH ROW EXECUTE FUNCTION admissions.record_duplicate_person_status();

-- ---------------------------------------------------------------------------
-- Flagging (definers, owner fn_admissions_dedupe)
-- ---------------------------------------------------------------------------

-- The match itself, for one person and the application that asks: never
-- executable by anyone but its owner (the two definers below call it).
-- Lock order, the same as every other path: the holds lock 24 first (every
-- privacy.person_on_hold() call), then key 29 for every person involved
-- in one sorted pass, so it never waits in a cycle with a decision.
-- A match is another active person with the same HMAC and key version who
-- still has a live application (core.person_has_live_application(): a
-- withdrawn applicant never matches, even if the clean-up of their HMAC
-- was missed) and no legal hold. A submitting person raises at most 5
-- flags in all (whatever the number of calls or replays), so fake accounts
-- sharing a name and birth date cannot flood the HQ queue. Returns how
-- many flags it raised.
CREATE FUNCTION admissions.match_duplicate_person(p_person_id uuid, p_application_id uuid,
                                                  p_correlation_id uuid)
  RETURNS integer
  LANGUAGE plpgsql
  VOLATILE
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_hmac bytea;
  v_key_version integer;
  v_room integer;
  v_candidates uuid[] := ARRAY[]::uuid[];
  v_other uuid;
  v_lock uuid;
  v_flag uuid;
  v_raised integer := 0;
BEGIN
  SELECT p.identity_hmac, p.identity_hmac_key_version INTO v_hmac, v_key_version
    FROM core.persons p
   WHERE p.id = p_person_id AND p.status = 'active';
  IF v_hmac IS NULL OR privacy.person_on_hold(p_person_id) THEN
    RETURN 0;
  END IF;
  SELECT 5 - pg_catalog.count(*) INTO v_room
    FROM admissions.duplicate_person_flags f
   WHERE f.tenant_id = app.hq_tenant_id() AND f.person_id = p_person_id;
  IF v_room <= 0 THEN
    RETURN 0;
  END IF;
  FOR v_other IN
    SELECT p.id FROM core.persons p
     WHERE p.identity_hmac = v_hmac AND p.identity_hmac_key_version = v_key_version
       AND p.status = 'active' AND p.id <> p_person_id
       -- A pair flagged before (any status) is left out.
       AND NOT EXISTS (SELECT 1 FROM admissions.duplicate_person_flags f
                        WHERE f.tenant_id = app.hq_tenant_id()
                          AND LEAST(f.person_id, f.other_person_id) = LEAST(p.id, p_person_id)
                          AND GREATEST(f.person_id, f.other_person_id)
                              = GREATEST(p.id, p_person_id))
     ORDER BY p.id
  LOOP
    EXIT WHEN pg_catalog.cardinality(v_candidates) >= v_room;
    CONTINUE WHEN privacy.person_on_hold(v_other)
                  OR NOT core.person_has_live_application(v_other);
    v_candidates := v_candidates || v_other;
  END LOOP;
  IF pg_catalog.cardinality(v_candidates) = 0 THEN
    RETURN 0;
  END IF;
  -- Key 29 for every person involved, in one sorted pass.
  FOR v_lock IN
    SELECT DISTINCT x FROM pg_catalog.unnest(v_candidates || p_person_id) AS x ORDER BY x
  LOOP
    PERFORM pg_catalog.pg_advisory_xact_lock(73868529, pg_catalog.hashtext(v_lock::text));
  END LOOP;
  FOREACH v_other IN ARRAY v_candidates LOOP
    v_flag := NULL;
    INSERT INTO admissions.duplicate_person_flags (tenant_id, person_id, other_person_id,
                                                   application_id)
    VALUES (app.hq_tenant_id(), p_person_id, v_other, p_application_id)
    ON CONFLICT DO NOTHING
    RETURNING id INTO v_flag;
    IF v_flag IS NOT NULL THEN
      v_raised := v_raised + 1;
      INSERT INTO audit.events (tenant_id, occurred_at, schema_version, category, action,
                                outcome, reason_code, actor_type, actor_id, target_type,
                                target_id, target_tenant_id, correlation_id)
      VALUES (app.hq_tenant_id(), pg_catalog.now(), 1, 'admin',
              'admissions.duplicate_person.flagged', 'success', 'identity_match', 'system', NULL,
              'admissions.duplicate_person_flag', v_flag, app.hq_tenant_id(), p_correlation_id);
    END IF;
  END LOOP;
  RETURN v_raised;
END
$fn$;
COMMENT ON FUNCTION admissions.match_duplicate_person(uuid, uuid, uuid) IS
  'Flags the active, unheld persons with a live application whose identity HMAC matches one person''s (task 25); its owner only.';
REVOKE ALL ON FUNCTION admissions.match_duplicate_person(uuid, uuid, uuid) FROM PUBLIC;

-- Runs in the applicant's own session right after their submission and
-- its identity HMAC. Takes only the application id: the person is the
-- caller, the HMAC is the one core stored. Returns nothing, so the
-- applicant learns nothing.
CREATE FUNCTION admissions.flag_duplicate_persons(p_application_id uuid, p_correlation_id uuid)
  RETURNS void
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_me uuid := app.person_id();
BEGIN
  IF v_me IS NULL THEN
    RAISE EXCEPTION 'admissions.permission_denied: a submission is a signed-in person''s'
      USING ERRCODE = '42501';
  END IF;
  -- The caller's own submitted application (the owner's policy shows open
  -- applications only: submitted, under review, waitlisted).
  PERFORM 1 FROM admissions.applications a
   WHERE a.id = p_application_id AND a.person_id = v_me;
  IF NOT FOUND THEN
    RETURN;
  END IF;
  PERFORM admissions.match_duplicate_person(v_me, p_application_id, p_correlation_id);
END
$fn$;
COMMENT ON FUNCTION admissions.flag_duplicate_persons(uuid, uuid) IS
  'Flags to HQ the persons whose identity HMAC matches the submitting applicant''s (task 25); returns nothing.';

-- The sweep's cursor (kind G, one row): the last open application the
-- worker matched, so each run continues where the last one stopped and
-- every application is reached in turn (coordinator finding on PR #100).
-- Written only by admissions.flag_open_duplicate_persons().
CREATE TABLE admissions.duplicate_person_sweep (
  -- Always true: a boolean key allows exactly one row.
  id boolean PRIMARY KEY DEFAULT true CONSTRAINT duplicate_person_sweep_one_row CHECK (id),
  -- NULL: the next page starts from the first open application.
  last_application_id uuid,
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now()
);
COMMENT ON TABLE admissions.duplicate_person_sweep IS
  'Cursor of the duplicate-person sweep (task 25): one row, IDs only, written only by fn_admissions_dedupe.';
COMMENT ON COLUMN admissions.duplicate_person_sweep.id IS 'class=internal';
COMMENT ON COLUMN admissions.duplicate_person_sweep.last_application_id IS 'class=internal';
COMMENT ON COLUMN admissions.duplicate_person_sweep.updated_at IS 'class=internal';
INSERT INTO admissions.duplicate_person_sweep (id, last_application_id) VALUES (true, NULL);

-- The worker's repair: the submission's own flag step runs after the
-- submission committed and may fail (its error never reaches the
-- applicant), and a held person is matched only once the hold is released
-- (a hold stops destruction, not creation: their fingerprint is stored, only
-- matching and linking wait). So each call matches one page of at most
-- p_limit (1 to 1000) open applications (submitted, under review,
-- waitlisted) after the saved cursor, in id order, and saves the new
-- cursor; an empty page sets it back to the start (the pass is complete).
-- The cursor row is locked first, so two runs never take the same page.
-- Matching is idempotent (one flag per pair, a pair flagged before is
-- skipped). Returns the flags raised and the page size (0: the pass ended).
CREATE FUNCTION admissions.flag_open_duplicate_persons(p_limit integer)
  RETURNS TABLE (raised integer, page_size integer)
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_after uuid;
  v_last uuid;
  v_app record;
BEGIN
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 1000 THEN
    RAISE EXCEPTION 'admissions.sweep_limit: the batch size is 1 to 1000'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  SELECT w.last_application_id INTO v_after
    FROM admissions.duplicate_person_sweep w WHERE w.id FOR UPDATE;
  raised := 0;
  page_size := 0;
  FOR v_app IN
    SELECT a.id, a.person_id FROM admissions.applications a
     WHERE v_after IS NULL OR a.id > v_after
     ORDER BY a.id
     LIMIT p_limit
  LOOP
    raised := raised + admissions.match_duplicate_person(v_app.person_id, v_app.id, NULL);
    page_size := page_size + 1;
    v_last := v_app.id;
  END LOOP;
  -- An empty page wraps the cursor to the start.
  UPDATE admissions.duplicate_person_sweep w
     SET last_application_id = v_last, updated_at = pg_catalog.now()
   WHERE w.id;
  RETURN NEXT;
END
$fn$;
COMMENT ON FUNCTION admissions.flag_open_duplicate_persons(integer) IS
  'Worker repair: matches again the next page of open applications after the saved cursor (task 25); returns the flags raised and the page size.';

-- ---------------------------------------------------------------------------
-- HQ decisions (definer, owner fn_admissions_dedupe)
-- ---------------------------------------------------------------------------

-- An HQ admissions officer's step on one flag: `keep_separate`,
-- `propose_link`, `approve_link` (a second officer), `reject_link` or
-- `reopen`. The route checks `admissions.duplicate_person.review` on the
-- HQ object; this checks it again (D3 rule 4) with the HQ scope, the row
-- version, and that a link is made or undone only between active persons
-- without a legal hold (a refusal names no hold: SEC-08). Audited on the
-- HQ stream with the action as the reason code, IDs only.
CREATE FUNCTION admissions.decide_duplicate_person(p_flag_id uuid, p_action text,
                                                   p_row_version integer,
                                                   p_correlation_id uuid)
  RETURNS void
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_me uuid := app.person_id();
  v_flag record;
  v_held boolean;
  v_to text;
BEGIN
  IF v_me IS NULL OR NOT (app.hq_tenant_id() = ANY ((SELECT app.tenant_ids())::uuid[]))
     OR NOT core.caller_holds_hq_admissions_permission('admissions.duplicate_person.review') THEN
    RAISE EXCEPTION 'admissions.permission_denied: the caller may not review duplicate persons'
      USING ERRCODE = '42501';
  END IF;
  IF p_action IS NULL OR p_action NOT IN ('keep_separate', 'propose_link', 'approve_link',
                                          'reject_link', 'reopen') THEN
    RAISE EXCEPTION 'admissions.duplicate_person_action_invalid: unknown action'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  SELECT f.person_id, f.other_person_id INTO v_flag
    FROM admissions.duplicate_person_flags f
   WHERE f.tenant_id = app.hq_tenant_id() AND f.id = p_flag_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'admissions.duplicate_person_not_found: no such flag'
      USING ERRCODE = 'no_data_found';
  END IF;
  -- No officer decides a flag about themself (conflict of interest; commit
  -- review of PR #100).
  IF v_me IN (v_flag.person_id, v_flag.other_person_id) THEN
    RAISE EXCEPTION 'admissions.permission_denied: an officer never decides a flag about themself'
      USING ERRCODE = '42501';
  END IF;
  -- Lock order, as in admissions.match_duplicate_person(): the holds lock 24
  -- first (the hold checks, held to commit), then key 29 for both persons in
  -- sorted order, then the row.
  v_held := privacy.person_on_hold(v_flag.person_id)
            OR privacy.person_on_hold(v_flag.other_person_id);
  PERFORM pg_catalog.pg_advisory_xact_lock(
    73868529, pg_catalog.hashtext(LEAST(v_flag.person_id, v_flag.other_person_id)::text));
  PERFORM pg_catalog.pg_advisory_xact_lock(
    73868529, pg_catalog.hashtext(GREATEST(v_flag.person_id, v_flag.other_person_id)::text));
  SELECT f.status, f.person_id, f.other_person_id, f.proposed_by, f.row_version INTO v_flag
    FROM admissions.duplicate_person_flags f
   WHERE f.tenant_id = app.hq_tenant_id() AND f.id = p_flag_id
     FOR UPDATE;
  IF v_flag.row_version <> p_row_version THEN
    RAISE EXCEPTION 'admissions.version_conflict: the flag changed since it was read'
      USING ERRCODE = 'check_violation';
  END IF;
  v_to := CASE
    WHEN p_action = 'keep_separate' AND v_flag.status = 'open' THEN 'kept_separate'
    WHEN p_action = 'propose_link' AND v_flag.status = 'open' THEN 'link_proposed'
    WHEN p_action = 'approve_link' AND v_flag.status = 'link_proposed' THEN 'linked'
    WHEN p_action = 'reject_link' AND v_flag.status = 'link_proposed' THEN 'open'
    WHEN p_action = 'reopen' AND v_flag.status IN ('kept_separate', 'linked') THEN 'open'
  END;
  IF v_to IS NULL THEN
    RAISE EXCEPTION 'admissions.duplicate_person_transition_invalid: not an allowed step'
      USING ERRCODE = 'check_violation';
  END IF;
  IF p_action = 'approve_link' AND v_flag.proposed_by = v_me THEN
    RAISE EXCEPTION 'admissions.duplicate_person_self_approval: a second officer approves the link'
      USING ERRCODE = '42501';
  END IF;
  -- A link is made, or undone, only between active persons without a hold:
  -- an erased person has no record left to link, and a held record stays
  -- exactly as it was (SEC-08).
  IF p_action IN ('propose_link', 'approve_link')
     OR (p_action = 'reopen' AND v_flag.status = 'linked') THEN
    IF v_held OR (SELECT pg_catalog.count(*) FROM core.persons p
                   WHERE p.id IN (v_flag.person_id, v_flag.other_person_id)
                     AND p.status = 'active') <> 2 THEN
      RAISE EXCEPTION 'admissions.duplicate_person_unavailable: the persons cannot be linked now'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  UPDATE admissions.duplicate_person_flags f
     SET status = v_to,
         proposed_by = CASE WHEN v_to = 'link_proposed' THEN v_me
                            WHEN v_to = 'linked' THEN f.proposed_by END,
         proposed_at = CASE WHEN v_to = 'link_proposed' THEN pg_catalog.now()
                            WHEN v_to = 'linked' THEN f.proposed_at END,
         decided_by = CASE WHEN v_to IN ('kept_separate', 'linked') THEN v_me END,
         decided_at = CASE WHEN v_to IN ('kept_separate', 'linked') THEN pg_catalog.now() END,
         row_version = f.row_version + 1, updated_at = pg_catalog.now()
   WHERE f.tenant_id = app.hq_tenant_id() AND f.id = p_flag_id;
  INSERT INTO audit.events (tenant_id, occurred_at, schema_version, category, action, outcome,
                            reason_code, actor_type, actor_id, target_type, target_id,
                            target_tenant_id, correlation_id)
  VALUES (app.hq_tenant_id(), pg_catalog.now(), 1, 'admin', 'admissions.duplicate_person.decided',
          'success', p_action, 'person', v_me, 'admissions.duplicate_person_flag', p_flag_id,
          app.hq_tenant_id(), p_correlation_id);
END
$fn$;
COMMENT ON FUNCTION admissions.decide_duplicate_person(uuid, text, integer, uuid) IS
  'An HQ admissions officer keeps two persons separate, or proposes, approves (a second officer), rejects or reopens a link; audited (task 25).';

-- ---------------------------------------------------------------------------
-- No reassignment away from a hold (coordinator finding on PR #100)
-- ---------------------------------------------------------------------------

-- A tenant hold covers the persons whose applications that tenant handles
-- (privacy.person_on_hold()); HQ's reassignment would move an application
-- away and drop that protection. admissions.reassign_application() (task
-- 24) is owned by the NOINHERIT fn_admissions_dedupe, so no migration can
-- replace it (20261222141100 explains why); this trigger enforces the rule
-- for every writer instead. A change of an existing handling tenant (the
-- submission's first one, from NULL, is not a reassignment) is refused with
-- the neutral code `admissions.reassignment_blocked` while a legal hold
-- covers the person or a tenant handling one of their applications, the
-- current handler included; the hold check takes the holds lock 24, held to
-- commit, so a hold placed meanwhile is seen or waits. The reassignment has
-- already locked the application row when the trigger runs: the existing
-- function cannot take lock 24 first, and no path takes lock 24 and then
-- an application row lock, so the two cannot wait in a cycle. A trigger
-- function: it runs as the writer (fn_admissions_dedupe, which may run the
-- hold check).
CREATE FUNCTION admissions.guard_application_reassignment_hold() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF privacy.person_on_hold(NEW.person_id) THEN
    RAISE EXCEPTION 'admissions.reassignment_blocked: the application cannot be reassigned now'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION admissions.guard_application_reassignment_hold() IS
  'Refuses moving an application to another handling tenant while a legal hold covers its person or handling tenant (task 25, SEC-08).';
REVOKE ALL ON FUNCTION admissions.guard_application_reassignment_hold() FROM PUBLIC;
CREATE TRIGGER reassignment_hold BEFORE UPDATE OF handling_tenant_id ON admissions.applications
  FOR EACH ROW
  WHEN (OLD.handling_tenant_id IS NOT NULL
        AND NEW.handling_tenant_id IS DISTINCT FROM OLD.handling_tenant_id)
  EXECUTE FUNCTION admissions.guard_application_reassignment_hold();

-- ---------------------------------------------------------------------------
-- Grants (they must match apps/api/src/platform/db/checks/rls-manifest.ts)
-- ---------------------------------------------------------------------------

GRANT SELECT ON admissions.duplicate_person_flags, admissions.duplicate_person_events
  TO app_api, app_api_hq;
GRANT SELECT ON admissions.duplicate_person_flags TO fn_admissions_dedupe;
GRANT INSERT (tenant_id, person_id, other_person_id, application_id)
  ON admissions.duplicate_person_flags TO fn_admissions_dedupe;
GRANT UPDATE (status, proposed_by, proposed_at, decided_by, decided_at, row_version, updated_at)
  ON admissions.duplicate_person_flags TO fn_admissions_dedupe;
GRANT INSERT (tenant_id, flag_id, from_status, to_status, actor_type, actor_id)
  ON admissions.duplicate_person_events TO fn_admissions_dedupe;
GRANT SELECT, UPDATE (last_application_id, updated_at) ON admissions.duplicate_person_sweep
  TO fn_admissions_dedupe;

-- The source read (02 D3): the identity HMAC of active persons only, never
-- a name; the HMAC key stays outside the database (PG-10).
GRANT SELECT (id, status, identity_hmac, identity_hmac_key_version) ON core.persons
  TO fn_admissions_dedupe;
CREATE POLICY persons_dedupe_select ON core.persons FOR SELECT TO fn_admissions_dedupe
  USING (status = 'active');

-- Its audit events, on the HQ stream only (codes and IDs, D12).
CREATE POLICY events_insert_duplicate_person ON audit.events FOR INSERT TO fn_admissions_dedupe
  WITH CHECK (tenant_id = app.hq_tenant_id() AND category = 'admin'
              AND action IN ('admissions.duplicate_person.flagged',
                             'admissions.duplicate_person.decided'));

-- Privileges first: the ACL moves with the ownership.
REVOKE ALL ON FUNCTION admissions.flag_duplicate_persons(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION admissions.decide_duplicate_person(uuid, text, integer, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION admissions.flag_duplicate_persons(uuid, uuid) TO app_api;
REVOKE ALL ON FUNCTION admissions.flag_open_duplicate_persons(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION admissions.flag_open_duplicate_persons(integer) TO app_worker;
GRANT EXECUTE ON FUNCTION admissions.decide_duplicate_person(uuid, text, integer, uuid) TO app_api;

-- ALTER ... OWNER TO needs CREATE on the schema for the new owner; granted
-- only for the hand-over and revoked right after.
GRANT CREATE ON SCHEMA admissions TO fn_admissions_dedupe;
ALTER FUNCTION admissions.match_duplicate_person(uuid, uuid, uuid) OWNER TO fn_admissions_dedupe;
ALTER FUNCTION admissions.flag_duplicate_persons(uuid, uuid) OWNER TO fn_admissions_dedupe;
ALTER FUNCTION admissions.flag_open_duplicate_persons(integer) OWNER TO fn_admissions_dedupe;
ALTER FUNCTION admissions.decide_duplicate_person(uuid, text, integer, uuid)
  OWNER TO fn_admissions_dedupe;
REVOKE CREATE ON SCHEMA admissions FROM fn_admissions_dedupe;
