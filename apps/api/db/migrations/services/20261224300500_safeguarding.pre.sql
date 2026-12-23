-- The safeguarding report route (Milestone 1 task 45, go-live gate (b);
-- SRS OPS-09 "High-risk safeguarding report reaches designated human
-- officer", REG-04, CMS-SVC-02; database design D3 "SECURITY DEFINER rules",
-- D8, D9, D12, D13, D15, D16; data model 2.16; decision log 2026-12-20,
-- 2026-12-21 (Q-37, Decisions 34) and 2026-12-24).
--
-- A franchise staff member (`safeguarding.report.create`; students follow
-- with their record, task 28) reports a concern. The case is a minimal
-- services.tickets row of kind `safeguarding` on the reporter's tenant (from
-- the verified membership the permission check reads, never a form field);
-- the details and the reporter's identity are envelopes in
-- sensitive.case_notes under the case's own data key; who may read the case
-- is sensitive.case_access. A human decides everything: the server routes
-- the report at once to the designated HQ safeguarding officer, or to the
-- named alternate when the report is about the officer or the officer can
-- no longer handle cases; no AI and no rule decides anything about a case.
--
-- Tables (all written only by fn_services_safeguarding, the separate
-- sensitive role of D15; no login role has a grant on any of them):
--   services.tickets                   (T, the case tenant) the case: kind,
--                                      priority, open -> closed (once).
--   services.ticket_events             (T, the case tenant, append-only) the
--                                      case's timeline; the reporter is
--                                      never named in it.
--   services.safeguarding_designations (T on HQ, append-only) the designated
--                                      officer and the named alternate; the
--                                      latest row is current (Q-37).
--   services.case_alerts               (T on HQ, append-only) one row per
--                                      case and recipient: the email and
--                                      in-app alert "new case, sign in".
--   sensitive.case_notes               (T, the case tenant, append-only) the
--                                      report (body, reporter, subject) and
--                                      the officers' notes, envelopes only.
--   sensitive.case_access              (T, the case tenant) assignment-based
--                                      access; written only by the automatic
--                                      routing or a safeguarding lead; a
--                                      CHECK keeps granted_by apart from
--                                      person_id; a grant only ever ends.
--
-- Need to know: only a person with a current access row and a standard
-- grant of `safeguarding.case.handle` on HQ reads a case; another officer,
-- the franchise (whose roles conflict with every safeguarding role, task 65)
-- and HQ staff without the assignment find nothing (404). A lead
-- (`safeguarding.case.assign`) sees IDs, status and assignees only, never
-- the content, and never assigns a case to themself or to its subject. The
-- reporter reads only the status of their own report, matched by a keyed
-- HMAC of their person id (the key stays in the key store; PG-10).
--
-- Every read is a definer that writes its audit event on the HQ stream
-- (D15), so a franchise's own audit stream never shows that a case exists.
-- Audit events hold codes and IDs only; the reporter's own events (the
-- report, their status reads) name no actor and carry the reporter only as
-- encrypted details under the case key (services.audit_reporter_event()),
-- so an audit reader never links a reporter to a case (SEC-07).
--
-- The alert: the routing writes one services.case_alerts row and one
-- core.outbox event per case and recipient in the report's transaction, so
-- it fires exactly once; the notifications module turns it into an email and
-- an in-app notice that say only that a case is waiting, with its id. The
-- services module has no outbox of its own yet (D13 "outbox per module"):
-- writing core.outbox from this definer is a recorded D9 exception, limited
-- by a policy to this one event type (decision log 2026-12-24).
--
-- Deletion: nothing deletes a case today; a delete is refused while the
-- case is open or under a legal hold (privacy.case_on_hold()), and its notes
-- and access rows only ever go after the case itself.
--
-- Squawk: row versions and key versions are small bounded integers, not keys.
-- squawk-ignore-file prefer-bigint-over-int
--
-- migration-safety: allow AUDIT_SCHEMA, GRANT, SECURITY_DEFINER, OWNER_TO -- reason: definers owned by the NOLOGIN fn_services_safeguarding (D3, D15), executable only by app_api and app_worker as FUNCTION_GRANTS lists; exact grants of the RLS manifest entries; one core.outbox insert policy limited to the safeguarding alert event on the HQ tenant; one audit insert policy limited to the HQ stream and the safeguarding actions (codes and IDs only, D12)

-- ---------------------------------------------------------------------------
-- The case (services.tickets)
-- ---------------------------------------------------------------------------

CREATE TABLE services.tickets (
  -- The reporter's tenant, from their verified membership (task 45).
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT app.uuidv7(),
  -- Only safeguarding cases so far; task 55 adds the helpdesk kinds.
  kind text NOT NULL,
  -- The reporter's own judgement of urgency; every report reaches the
  -- officer the same way (OPS-09).
  priority text NOT NULL,
  status text NOT NULL DEFAULT 'open',
  -- The case's data key: every envelope in sensitive.case_notes of this
  -- case is under it (D15; the sensitive data-class key wraps it with task 14).
  dek_id uuid NOT NULL,
  -- A high-priority report past the reporter's daily limit (never refused,
  -- owner decision 2026-12-24): stored and routed, but only the first such
  -- case of a reporter in 24 hours alerts the officer (one combined alert).
  over_limit boolean NOT NULL DEFAULT false,
  -- The officer's outcome code when closing; never free text.
  outcome text,
  closed_by uuid,
  closed_at timestamptz,
  row_version integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (tenant_id, id),
  CONSTRAINT tickets_kind_known CHECK (kind IN ('safeguarding')),
  CONSTRAINT tickets_priority_known CHECK (priority IN ('high', 'standard')),
  CONSTRAINT tickets_status_known CHECK (status IN ('open', 'closed')),
  CONSTRAINT tickets_outcome_known CHECK (
    outcome IN ('referred_to_authorities', 'support_provided', 'no_further_action',
                'not_substantiated')),
  CONSTRAINT tickets_closed CHECK (
    (status = 'open' AND outcome IS NULL AND closed_by IS NULL AND closed_at IS NULL)
    OR (status = 'closed' AND outcome IS NOT NULL AND closed_by IS NOT NULL
        AND closed_at IS NOT NULL)),
  CONSTRAINT tickets_row_version_positive CHECK (row_version > 0)
);
COMMENT ON TABLE services.tickets IS
  'Service tickets; safeguarding cases since task 45 (details in sensitive.case_notes); written only by fn_services_safeguarding.';
COMMENT ON COLUMN services.tickets.tenant_id IS 'class=internal';
COMMENT ON COLUMN services.tickets.id IS 'class=internal';
COMMENT ON COLUMN services.tickets.kind IS 'class=internal';
COMMENT ON COLUMN services.tickets.priority IS 'class=confidential';
COMMENT ON COLUMN services.tickets.status IS 'class=internal';
COMMENT ON COLUMN services.tickets.dek_id IS 'class=internal';
COMMENT ON COLUMN services.tickets.over_limit IS 'class=internal';
COMMENT ON COLUMN services.tickets.outcome IS 'class=confidential';
COMMENT ON COLUMN services.tickets.closed_by IS 'class=internal';
COMMENT ON COLUMN services.tickets.closed_at IS 'class=internal';
COMMENT ON COLUMN services.tickets.row_version IS 'class=internal';
COMMENT ON COLUMN services.tickets.created_at IS 'class=internal';
COMMENT ON COLUMN services.tickets.updated_at IS 'class=internal';
-- Queues: newest first with keyset pages.
CREATE INDEX tickets_queue_idx ON services.tickets (tenant_id, kind, status, id DESC);
CREATE TRIGGER keep_tenant_key BEFORE UPDATE ON services.tickets
  FOR EACH ROW EXECUTE FUNCTION app.refuse_tenant_key_change();
ALTER TABLE services.tickets ENABLE ROW LEVEL SECURITY;
ALTER TABLE services.tickets FORCE ROW LEVEL SECURITY;
CREATE POLICY safeguarding_select ON services.tickets FOR SELECT TO fn_services_safeguarding
  USING (kind = 'safeguarding');
CREATE POLICY safeguarding_insert ON services.tickets FOR INSERT TO fn_services_safeguarding
  WITH CHECK (kind = 'safeguarding');
CREATE POLICY safeguarding_update ON services.tickets FOR UPDATE TO fn_services_safeguarding
  USING (kind = 'safeguarding') WITH CHECK (kind = 'safeguarding');

-- ---------------------------------------------------------------------------
-- The case timeline (append-only)
-- ---------------------------------------------------------------------------

CREATE TABLE services.ticket_events (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT app.uuidv7(),
  ticket_id uuid NOT NULL,
  event text NOT NULL,
  -- The officer an access grant names (assigned, access_ended).
  person_id uuid,
  -- `reporter` (never named: actor_id stays NULL), `system` (the automatic
  -- routing) or `person` (an officer or a lead, named).
  actor_type text NOT NULL,
  actor_id uuid,
  reason_code text,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, ticket_id) REFERENCES services.tickets (tenant_id, id),
  CONSTRAINT ticket_events_event_known CHECK (
    event IN ('reported', 'assigned', 'unassigned', 'access_ended', 'note_added', 'closed')),
  CONSTRAINT ticket_events_actor CHECK (
    (actor_type IN ('reporter', 'system') AND actor_id IS NULL)
    OR (actor_type = 'person' AND actor_id IS NOT NULL)),
  CONSTRAINT ticket_events_person CHECK (
    (event IN ('assigned', 'access_ended')) = (person_id IS NOT NULL)),
  CONSTRAINT ticket_events_reason_code_format CHECK (reason_code ~ '^[a-z][a-z0-9_]{0,63}$')
);
COMMENT ON TABLE services.ticket_events IS
  'Append-only timeline of each ticket (task 45, D8): IDs and codes only; the reporter is never named.';
COMMENT ON COLUMN services.ticket_events.tenant_id IS 'class=internal';
COMMENT ON COLUMN services.ticket_events.id IS 'class=internal';
COMMENT ON COLUMN services.ticket_events.ticket_id IS 'class=internal';
COMMENT ON COLUMN services.ticket_events.event IS 'class=internal';
COMMENT ON COLUMN services.ticket_events.person_id IS 'class=internal';
COMMENT ON COLUMN services.ticket_events.actor_type IS 'class=internal';
COMMENT ON COLUMN services.ticket_events.actor_id IS 'class=internal';
COMMENT ON COLUMN services.ticket_events.reason_code IS 'class=internal';
COMMENT ON COLUMN services.ticket_events.created_at IS 'class=internal';
CREATE INDEX ticket_events_ticket_idx
  ON services.ticket_events (tenant_id, ticket_id, created_at);
CREATE TRIGGER append_only_row BEFORE UPDATE OR DELETE ON services.ticket_events
  FOR EACH ROW EXECUTE FUNCTION app.refuse_append_only_change();
CREATE TRIGGER append_only_truncate BEFORE TRUNCATE ON services.ticket_events
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();
ALTER TABLE services.ticket_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE services.ticket_events FORCE ROW LEVEL SECURITY;
CREATE POLICY safeguarding_select ON services.ticket_events FOR SELECT
  TO fn_services_safeguarding
  USING (true);
CREATE POLICY safeguarding_insert ON services.ticket_events FOR INSERT
  TO fn_services_safeguarding
  WITH CHECK (true);

-- ---------------------------------------------------------------------------
-- The designated officer and the named alternate (OPS-09, Q-37)
-- ---------------------------------------------------------------------------

CREATE TABLE services.safeguarding_designations (
  -- Always the HQ tenant: the officers are HQ people (Decisions 34).
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT app.uuidv7(),
  officer_person_id uuid NOT NULL,
  alternate_person_id uuid NOT NULL,
  -- The safeguarding lead who named them, never one of the two.
  designated_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (tenant_id, id),
  CONSTRAINT safeguarding_designations_hq_only CHECK (tenant_id = app.hq_tenant_id()),
  CONSTRAINT safeguarding_designations_two_people
    CHECK (alternate_person_id <> officer_person_id),
  CONSTRAINT safeguarding_designations_not_self CHECK (
    designated_by <> officer_person_id AND designated_by <> alternate_person_id)
);
COMMENT ON TABLE services.safeguarding_designations IS
  'Designated HQ safeguarding officer and named alternate, latest row current (task 45, OPS-09, Q-37); append-only.';
COMMENT ON COLUMN services.safeguarding_designations.tenant_id IS 'class=internal';
COMMENT ON COLUMN services.safeguarding_designations.id IS 'class=internal';
COMMENT ON COLUMN services.safeguarding_designations.officer_person_id IS 'class=internal';
COMMENT ON COLUMN services.safeguarding_designations.alternate_person_id IS 'class=internal';
COMMENT ON COLUMN services.safeguarding_designations.designated_by IS 'class=internal';
COMMENT ON COLUMN services.safeguarding_designations.created_at IS 'class=internal';
CREATE INDEX safeguarding_designations_current_idx
  ON services.safeguarding_designations (tenant_id, created_at DESC, id DESC);
CREATE TRIGGER append_only_row BEFORE UPDATE OR DELETE ON services.safeguarding_designations
  FOR EACH ROW EXECUTE FUNCTION app.refuse_append_only_change();
CREATE TRIGGER append_only_truncate BEFORE TRUNCATE ON services.safeguarding_designations
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();
ALTER TABLE services.safeguarding_designations ENABLE ROW LEVEL SECURITY;
ALTER TABLE services.safeguarding_designations FORCE ROW LEVEL SECURITY;
CREATE POLICY safeguarding_select ON services.safeguarding_designations FOR SELECT
  TO fn_services_safeguarding
  USING (true);
CREATE POLICY safeguarding_insert ON services.safeguarding_designations FOR INSERT
  TO fn_services_safeguarding
  WITH CHECK (tenant_id = app.hq_tenant_id());

-- ---------------------------------------------------------------------------
-- Case alerts (one per case and recipient)
-- ---------------------------------------------------------------------------

CREATE TABLE services.case_alerts (
  -- Always the HQ tenant: the recipient is an HQ officer, and the email
  -- job and the in-app notice run there.
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT app.uuidv7(),
  ticket_tenant_id uuid NOT NULL,
  ticket_id uuid NOT NULL,
  recipient_person_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (tenant_id, id),
  CONSTRAINT case_alerts_hq_only CHECK (tenant_id = app.hq_tenant_id())
);
COMMENT ON TABLE services.case_alerts IS
  'One alert per safeguarding case and recipient (task 45): IDs only; the email and in-app notice name the case id only.';
COMMENT ON COLUMN services.case_alerts.tenant_id IS 'class=internal';
COMMENT ON COLUMN services.case_alerts.id IS 'class=internal';
COMMENT ON COLUMN services.case_alerts.ticket_tenant_id IS 'class=internal';
COMMENT ON COLUMN services.case_alerts.ticket_id IS 'class=internal';
COMMENT ON COLUMN services.case_alerts.recipient_person_id IS 'class=internal';
COMMENT ON COLUMN services.case_alerts.created_at IS 'class=internal';
-- The alert fires once per case and recipient, however often a grant is retried.
CREATE UNIQUE INDEX case_alerts_once
  ON services.case_alerts (tenant_id, ticket_tenant_id, ticket_id, recipient_person_id);
CREATE TRIGGER append_only_row BEFORE UPDATE OR DELETE ON services.case_alerts
  FOR EACH ROW EXECUTE FUNCTION app.refuse_append_only_change();
CREATE TRIGGER append_only_truncate BEFORE TRUNCATE ON services.case_alerts
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();
ALTER TABLE services.case_alerts ENABLE ROW LEVEL SECURITY;
ALTER TABLE services.case_alerts FORCE ROW LEVEL SECURITY;
CREATE POLICY safeguarding_select ON services.case_alerts FOR SELECT TO fn_services_safeguarding
  USING (true);
CREATE POLICY safeguarding_insert ON services.case_alerts FOR INSERT TO fn_services_safeguarding
  WITH CHECK (tenant_id = app.hq_tenant_id());

-- ---------------------------------------------------------------------------
-- sensitive.case_notes (append-only envelopes)
-- ---------------------------------------------------------------------------

CREATE TABLE sensitive.case_notes (
  -- The case tenant (services.tickets, loose reference: another schema).
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT app.uuidv7(),
  ticket_id uuid NOT NULL,
  -- `report`: the reporter's account, exactly one per case; `note`: an
  -- officer's note.
  kind text NOT NULL,
  -- Who the report is about, when the reporter names a person (a member of
  -- staff, a student): routes the case away from them (task 45).
  subject_person_id uuid,
  -- The officer who wrote a note; never set on the report.
  author_person_id uuid,
  -- The reporter, on the report only: a keyed HMAC of their person id (their
  -- own status read and the per-person limit) and the id itself as an
  -- envelope under the case key, so a dump never shows who reported.
  reporter_index bytea,
  reporter_index_key_version integer,
  reporter_enc bytea,
  -- The text, an envelope under the case key (dek:<tickets.dek_id>).
  body_enc bytea NOT NULL,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (tenant_id, id),
  CONSTRAINT case_notes_kind_known CHECK (kind IN ('report', 'note')),
  CONSTRAINT case_notes_shape CHECK (
    (kind = 'report' AND author_person_id IS NULL AND reporter_index IS NOT NULL
     AND reporter_index_key_version IS NOT NULL AND reporter_enc IS NOT NULL)
    OR (kind = 'note' AND author_person_id IS NOT NULL AND subject_person_id IS NULL
        AND reporter_index IS NULL AND reporter_index_key_version IS NULL
        AND reporter_enc IS NULL)),
  CONSTRAINT case_notes_reporter_index_size CHECK (pg_catalog.length(reporter_index) = 32),
  CONSTRAINT case_notes_reporter_index_version_positive CHECK (reporter_index_key_version > 0),
  -- Envelopes only (the key store's IVE1 format), with size caps: a report
  -- or note is at most 4000 characters (the contract), 16 KiB of UTF-8.
  CONSTRAINT case_notes_body_envelope CHECK (
    pg_catalog.substr(body_enc, 1, 4) = '\x49564501'::bytea
    AND pg_catalog.length(body_enc) BETWEEN 32 AND 20480),
  CONSTRAINT case_notes_reporter_envelope CHECK (
    pg_catalog.substr(reporter_enc, 1, 4) = '\x49564501'::bytea
    AND pg_catalog.length(reporter_enc) BETWEEN 32 AND 1024)
);
COMMENT ON TABLE sensitive.case_notes IS
  'Safeguarding report and case notes (task 45, D15): envelopes under the case key; owned by services; reached only through its audited definers.';
COMMENT ON COLUMN sensitive.case_notes.tenant_id IS 'class=internal';
COMMENT ON COLUMN sensitive.case_notes.id IS 'class=internal';
COMMENT ON COLUMN sensitive.case_notes.ticket_id IS 'class=internal';
COMMENT ON COLUMN sensitive.case_notes.kind IS 'class=internal';
COMMENT ON COLUMN sensitive.case_notes.subject_person_id IS 'class=sensitive';
COMMENT ON COLUMN sensitive.case_notes.author_person_id IS 'class=internal';
COMMENT ON COLUMN sensitive.case_notes.reporter_index IS 'class=sensitive';
COMMENT ON COLUMN sensitive.case_notes.reporter_index_key_version IS 'class=internal';
COMMENT ON COLUMN sensitive.case_notes.reporter_enc IS 'class=sensitive';
COMMENT ON COLUMN sensitive.case_notes.body_enc IS 'class=sensitive';
COMMENT ON COLUMN sensitive.case_notes.created_at IS 'class=internal';
CREATE INDEX case_notes_ticket_idx ON sensitive.case_notes (tenant_id, ticket_id, created_at);
-- One report per case.
CREATE UNIQUE INDEX case_notes_one_report
  ON sensitive.case_notes (tenant_id, ticket_id) WHERE kind = 'report';
-- The reporter's own reports and the per-person limit.
CREATE INDEX case_notes_reporter_idx
  ON sensitive.case_notes (tenant_id, reporter_index, created_at) WHERE kind = 'report';
CREATE TRIGGER append_only_update BEFORE UPDATE ON sensitive.case_notes
  FOR EACH ROW EXECUTE FUNCTION app.refuse_append_only_change();
CREATE TRIGGER append_only_truncate BEFORE TRUNCATE ON sensitive.case_notes
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();
ALTER TABLE sensitive.case_notes ENABLE ROW LEVEL SECURITY;
ALTER TABLE sensitive.case_notes FORCE ROW LEVEL SECURITY;
CREATE POLICY safeguarding_select ON sensitive.case_notes FOR SELECT TO fn_services_safeguarding
  USING (true);
CREATE POLICY safeguarding_insert ON sensitive.case_notes FOR INSERT TO fn_services_safeguarding
  WITH CHECK (true);

-- ---------------------------------------------------------------------------
-- sensitive.case_access (assignment-based access, OPS-09, CMS-SVC-02)
-- ---------------------------------------------------------------------------

CREATE TABLE sensitive.case_access (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT app.uuidv7(),
  -- The case (services.tickets, loose reference: another schema).
  ticket_id uuid NOT NULL,
  -- The HQ safeguarding officer who may read and handle the case.
  person_id uuid NOT NULL,
  -- `automatic`: the server's routing at report time (no granter);
  -- `assigned`: a safeguarding lead's grant (the lead is the granter).
  grant_kind text NOT NULL,
  granted_by uuid,
  reason_code text NOT NULL,
  valid_from timestamptz NOT NULL DEFAULT pg_catalog.now(),
  -- A grant only ever ends (a reassignment); it is never changed otherwise.
  ended_at timestamptz,
  ended_by uuid,
  end_reason text,
  PRIMARY KEY (tenant_id, id),
  CONSTRAINT case_access_kind_known CHECK (grant_kind IN ('automatic', 'assigned')),
  -- Nobody grants access to themself (decision log 2026-12-20, D16: the
  -- rule cannot pass with NULL for an assigned grant).
  CONSTRAINT case_access_granter CHECK (
    (grant_kind = 'automatic' AND granted_by IS NULL)
    OR (grant_kind = 'assigned' AND granted_by IS NOT NULL AND granted_by <> person_id)),
  CONSTRAINT case_access_reason_known CHECK (
    reason_code IN ('designated_officer', 'designated_alternate', 'reassigned', 'additional')),
  CONSTRAINT case_access_reason_kind CHECK (
    (grant_kind = 'automatic') = (reason_code IN ('designated_officer', 'designated_alternate'))),
  CONSTRAINT case_access_ended CHECK (
    (ended_at IS NULL AND ended_by IS NULL AND end_reason IS NULL)
    OR (ended_at IS NOT NULL AND ended_by IS NOT NULL AND end_reason IN ('reassigned'))),
  CONSTRAINT case_access_end_after_start CHECK (ended_at IS NULL OR ended_at >= valid_from)
);
COMMENT ON TABLE sensitive.case_access IS
  'Who may read and handle each safeguarding case (task 45, D15): written only by the automatic routing or a safeguarding lead; a grant only ever ends.';
COMMENT ON COLUMN sensitive.case_access.tenant_id IS 'class=internal';
COMMENT ON COLUMN sensitive.case_access.id IS 'class=internal';
COMMENT ON COLUMN sensitive.case_access.ticket_id IS 'class=internal';
COMMENT ON COLUMN sensitive.case_access.person_id IS 'class=internal';
COMMENT ON COLUMN sensitive.case_access.grant_kind IS 'class=internal';
COMMENT ON COLUMN sensitive.case_access.granted_by IS 'class=internal';
COMMENT ON COLUMN sensitive.case_access.reason_code IS 'class=internal';
COMMENT ON COLUMN sensitive.case_access.valid_from IS 'class=internal';
COMMENT ON COLUMN sensitive.case_access.ended_at IS 'class=internal';
COMMENT ON COLUMN sensitive.case_access.ended_by IS 'class=internal';
COMMENT ON COLUMN sensitive.case_access.end_reason IS 'class=internal';
-- One current grant per case and person.
CREATE UNIQUE INDEX case_access_current_unique
  ON sensitive.case_access (tenant_id, ticket_id, person_id) WHERE ended_at IS NULL;
-- An officer's own cases.
CREATE INDEX case_access_person_idx
  ON sensitive.case_access (tenant_id, person_id, ticket_id) WHERE ended_at IS NULL;
CREATE TRIGGER keep_tenant_key BEFORE UPDATE ON sensitive.case_access
  FOR EACH ROW EXECUTE FUNCTION app.refuse_tenant_key_change();
CREATE TRIGGER append_only_truncate BEFORE TRUNCATE ON sensitive.case_access
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();
ALTER TABLE sensitive.case_access ENABLE ROW LEVEL SECURITY;
ALTER TABLE sensitive.case_access FORCE ROW LEVEL SECURITY;
CREATE POLICY safeguarding_select ON sensitive.case_access FOR SELECT TO fn_services_safeguarding
  USING (true);
CREATE POLICY safeguarding_insert ON sensitive.case_access FOR INSERT TO fn_services_safeguarding
  WITH CHECK (true);
CREATE POLICY safeguarding_update ON sensitive.case_access FOR UPDATE TO fn_services_safeguarding
  USING (ended_at IS NULL) WITH CHECK (true);

-- ---------------------------------------------------------------------------
-- Guards (every writer; the definers below check permissions and scope)
-- ---------------------------------------------------------------------------

-- A case is born open and closes once; only the outcome and its closer are
-- ever set, by the signed-in caller.
CREATE FUNCTION services.guard_ticket_change() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'open' OR NEW.row_version <> 1 THEN
      RAISE EXCEPTION 'services.case_transition_invalid: a case starts open'
        USING ERRCODE = 'check_violation';
    END IF;
    NEW.created_at := pg_catalog.now();
    NEW.updated_at := pg_catalog.now();
    RETURN NEW;
  END IF;
  IF NEW.kind IS DISTINCT FROM OLD.kind OR NEW.priority IS DISTINCT FROM OLD.priority
     OR NEW.over_limit IS DISTINCT FROM OLD.over_limit
     OR NEW.dek_id IS DISTINCT FROM OLD.dek_id OR NEW.created_at IS DISTINCT FROM OLD.created_at
  THEN
    RAISE EXCEPTION 'services.case_transition_invalid: a case keeps what was reported'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NOT (OLD.status = 'open' AND NEW.status = 'closed') THEN
    RAISE EXCEPTION 'services.case_transition_invalid: a case only closes, once'
      USING ERRCODE = 'check_violation';
  END IF;
  IF app.person_id() IS NULL OR NEW.closed_by IS DISTINCT FROM app.person_id() THEN
    RAISE EXCEPTION 'services.permission_denied: the closer is the signed-in caller'
      USING ERRCODE = '42501';
  END IF;
  IF NEW.row_version <> OLD.row_version + 1 THEN
    RAISE EXCEPTION 'services.case_transition_invalid: the row version steps by one'
      USING ERRCODE = 'check_violation';
  END IF;
  NEW.closed_at := pg_catalog.now();
  NEW.updated_at := pg_catalog.now();
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION services.guard_ticket_change() IS
  'A safeguarding case is born open and closes once, by the signed-in caller (task 45, D8).';
REVOKE ALL ON FUNCTION services.guard_ticket_change() FROM PUBLIC;
CREATE TRIGGER guard_change BEFORE INSERT OR UPDATE ON services.tickets
  FOR EACH ROW EXECUTE FUNCTION services.guard_ticket_change();

-- Access is granted by the routing (automatic, no granter) or by the
-- signed-in lead (assigned), never to the caller themself, and only ever
-- ended afterwards, by a signed-in person.
CREATE FUNCTION services.guard_case_access_change() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.person_id IS NOT DISTINCT FROM app.person_id() THEN
      RAISE EXCEPTION 'services.self_grant: nobody grants case access to themself'
        USING ERRCODE = '42501';
    END IF;
    IF NEW.grant_kind = 'assigned' AND NEW.granted_by IS DISTINCT FROM app.person_id() THEN
      RAISE EXCEPTION 'services.permission_denied: the granter is the signed-in caller'
        USING ERRCODE = '42501';
    END IF;
    IF NEW.ended_at IS NOT NULL OR NEW.ended_by IS NOT NULL OR NEW.end_reason IS NOT NULL THEN
      RAISE EXCEPTION 'services.case_transition_invalid: a grant starts current'
        USING ERRCODE = 'check_violation';
    END IF;
    NEW.valid_from := pg_catalog.now();
    RETURN NEW;
  END IF;
  IF NEW.ticket_id IS DISTINCT FROM OLD.ticket_id OR NEW.person_id IS DISTINCT FROM OLD.person_id
     OR NEW.grant_kind IS DISTINCT FROM OLD.grant_kind
     OR NEW.granted_by IS DISTINCT FROM OLD.granted_by
     OR NEW.reason_code IS DISTINCT FROM OLD.reason_code
     OR NEW.valid_from IS DISTINCT FROM OLD.valid_from
     OR OLD.ended_at IS NOT NULL OR NEW.ended_at IS NULL THEN
    RAISE EXCEPTION 'services.case_transition_invalid: a grant only ends, once'
      USING ERRCODE = 'check_violation';
  END IF;
  IF app.person_id() IS NULL OR NEW.ended_by IS DISTINCT FROM app.person_id() THEN
    RAISE EXCEPTION 'services.permission_denied: the ender is the signed-in caller'
      USING ERRCODE = '42501';
  END IF;
  NEW.ended_at := pg_catalog.now();
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION services.guard_case_access_change() IS
  'Case access: no self-grant, the granter is the caller, a grant only ever ends (task 45, D16).';
REVOKE ALL ON FUNCTION services.guard_case_access_change() FROM PUBLIC;
CREATE TRIGGER guard_change BEFORE INSERT OR UPDATE ON sensitive.case_access
  FOR EACH ROW EXECUTE FUNCTION services.guard_case_access_change();

-- A case is never deleted while open or under a legal hold (SEC-08). A
-- definer, so the hold check runs whoever deletes; refuses with one code
-- that never names a hold.
CREATE FUNCTION services.guard_ticket_delete() RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_subject uuid;
BEGIN
  IF OLD.status = 'open' THEN
    RAISE EXCEPTION 'services.case_not_deletable: an open case is never deleted'
      USING ERRCODE = 'check_violation';
  END IF;
  SELECT n.subject_person_id INTO v_subject
    FROM sensitive.case_notes n
   WHERE n.tenant_id = OLD.tenant_id AND n.ticket_id = OLD.id AND n.kind = 'report';
  IF privacy.case_on_hold(OLD.tenant_id, v_subject) THEN
    RAISE EXCEPTION 'services.case_not_deletable: the case cannot be deleted now'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN OLD;
END
$fn$;
COMMENT ON FUNCTION services.guard_ticket_delete() IS
  'Refuses deleting a safeguarding case while it is open or under a legal hold (task 45, SEC-08).';
REVOKE ALL ON FUNCTION services.guard_ticket_delete() FROM PUBLIC;
CREATE TRIGGER guard_delete BEFORE DELETE ON services.tickets
  FOR EACH ROW EXECUTE FUNCTION services.guard_ticket_delete();
CREATE TRIGGER refuse_truncate BEFORE TRUNCATE ON services.tickets
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();

-- A case's notes and access rows go only after the case itself, so they
-- are never deleted while the case is open or held.
CREATE FUNCTION services.guard_case_record_delete() RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF EXISTS (SELECT 1 FROM services.tickets t
              WHERE t.tenant_id = OLD.tenant_id AND t.id = OLD.ticket_id) THEN
    RAISE EXCEPTION 'services.case_not_deletable: a case record goes only after its case'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN OLD;
END
$fn$;
COMMENT ON FUNCTION services.guard_case_record_delete() IS
  'Refuses deleting a safeguarding note or access row while its case exists (task 45, SEC-08).';
REVOKE ALL ON FUNCTION services.guard_case_record_delete() FROM PUBLIC;
CREATE TRIGGER guard_delete BEFORE DELETE ON sensitive.case_notes
  FOR EACH ROW EXECUTE FUNCTION services.guard_case_record_delete();
CREATE TRIGGER guard_delete BEFORE DELETE ON sensitive.case_access
  FOR EACH ROW EXECUTE FUNCTION services.guard_case_record_delete();

-- ---------------------------------------------------------------------------
-- Owner-only helpers (no EXECUTE for anyone: the definers below call them)
-- ---------------------------------------------------------------------------

-- One audit event on the HQ stream (D12, D15): codes and IDs only.
CREATE FUNCTION services.audit_safeguarding(p_category text, p_action text, p_reason text,
                                            p_severity text, p_actor_type text, p_actor uuid,
                                            p_target_type text, p_target uuid,
                                            p_target_tenant uuid, p_correlation_id uuid)
  RETURNS void
  LANGUAGE plpgsql
  VOLATILE
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  INSERT INTO audit.events (tenant_id, occurred_at, schema_version, category, action, outcome,
                            reason_code, severity, actor_type, actor_id, target_type, target_id,
                            target_tenant_id, correlation_id)
  VALUES (app.hq_tenant_id(), pg_catalog.now(), 1, p_category, p_action, 'success', p_reason,
          p_severity, p_actor_type, p_actor, p_target_type, p_target, p_target_tenant,
          p_correlation_id);
END
$fn$;
COMMENT ON FUNCTION services.audit_safeguarding(text, text, text, text, text, uuid, text, uuid,
                                                uuid, uuid) IS
  'Writes one safeguarding audit event on the HQ stream (task 45, D12, D15); its owner only.';
REVOKE ALL ON FUNCTION services.audit_safeguarding(text, text, text, text, text, uuid, text,
                                                   uuid, uuid, uuid) FROM PUBLIC;

-- The reporter's own events (the report and their status reads): the
-- reporter is never in a clear audit column, since an audit reader is not
-- on the need-to-know list (decision log 2026-12-24). The event names no
-- actor (`system`); the reporter's id is its details, the reporter envelope
-- under the case key (`dek:<tickets.dek_id>`), so only the key store can
-- recover it, and destroying the case key shreds it here too (D12, D14).
CREATE FUNCTION services.audit_reporter_event(p_category text, p_action text, p_reason text,
                                              p_severity text, p_target uuid,
                                              p_target_tenant uuid, p_dek_id uuid,
                                              p_reporter_enc bytea, p_correlation_id uuid)
  RETURNS void
  LANGUAGE plpgsql
  VOLATILE
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  INSERT INTO audit.events (tenant_id, occurred_at, schema_version, category, action, outcome,
                            reason_code, severity, actor_type, actor_id, target_type, target_id,
                            target_tenant_id, correlation_id, details_dek_id, details)
  VALUES (app.hq_tenant_id(), pg_catalog.now(), 1, p_category, p_action, 'success', p_reason,
          p_severity, 'system', NULL, 'services.ticket', p_target, p_target_tenant,
          p_correlation_id, 'dek:' || p_dek_id::text, p_reporter_enc);
END
$fn$;
COMMENT ON FUNCTION services.audit_reporter_event(text, text, text, text, uuid, uuid, uuid, bytea,
                                                  uuid) IS
  'Writes a reporter''s audit event on the HQ stream with the reporter only as an envelope (task 45, D12, D15); its owner only.';
REVOKE ALL ON FUNCTION services.audit_reporter_event(text, text, text, text, uuid, uuid, uuid,
                                                     bytea, uuid) FROM PUBLIC;

-- The tenant a signed-in applicant reports to (owner decision 2026-12-24):
-- the handling franchise of their latest live application, from server
-- data only, and only while the catalog's applicant role holds
-- `safeguarding.report.create`; NULL otherwise. Its owner only.
CREATE FUNCTION services.applicant_report_tenant()
  RETURNS uuid
  LANGUAGE sql
  STABLE
  SET search_path = pg_catalog, pg_temp
  RETURN (SELECT a.handling_tenant_id FROM admissions.applications a
           WHERE app.person_id() IS NOT NULL AND a.person_id = app.person_id()
             AND a.handling_tenant_id IS NOT NULL
             AND a.status IN ('submitted', 'under_review', 'waitlisted', 'offer_made', 'accepted')
             AND core.applicant_may_report()
           ORDER BY a.submitted_at DESC NULLS LAST, a.id DESC
           LIMIT 1);
COMMENT ON FUNCTION services.applicant_report_tenant() IS
  'The handling tenant of the signed-in applicant''s latest live application, when applicants may report (task 45); its owner only.';
REVOKE ALL ON FUNCTION services.applicant_report_tenant() FROM PUBLIC;

-- The applicant route's tenant for the API, in self scope (no tenant in
-- the context yet): the same answer, never a client value.
CREATE FUNCTION services.my_report_tenant()
  RETURNS uuid
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  RETURN services.applicant_report_tenant();
COMMENT ON FUNCTION services.my_report_tenant() IS
  'The tenant a signed-in applicant reports safeguarding concerns to, or NULL (task 45).';

-- An applicant's retry of a report keeps the tenant of the first try: the
-- tenant of the caller's own unexpired idempotency key, so a change of their
-- latest application between a POST and its retry never makes a second case.
CREATE FUNCTION services.my_report_key_tenant(p_key text)
  RETURNS uuid
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  RETURN (SELECT k.tenant_id FROM services.idempotency_keys k
           WHERE app.person_id() IS NOT NULL AND k.principal_id = app.person_id()
             AND k.key = p_key AND k.route = 'POST /v1/me/safeguarding-reports'
             AND k.expires_at > pg_catalog.now()
           ORDER BY k.tenant_id
           LIMIT 1);
COMMENT ON FUNCTION services.my_report_key_tenant(text) IS
  'The tenant of the caller''s own unexpired report key, for an applicant''s retry (task 45).';

-- The caller must be signed in and hold the code (checked again in core,
-- D3 rule 4); for HQ codes the HQ tenant must be in the transaction scope.
-- A report may also come from an applicant on the handling tenant of their
-- live application (owner decision 2026-12-24).
CREATE FUNCTION services.assert_safeguarding_caller(p_tenant_id uuid, p_code text)
  RETURNS uuid
  LANGUAGE plpgsql
  STABLE
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_me uuid := app.person_id();
BEGIN
  IF v_me IS NULL OR p_tenant_id IS NULL
     OR NOT (p_tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]))
     OR NOT (core.caller_holds_safeguarding_permission(p_tenant_id, p_code)
             OR (p_code = 'safeguarding.report.create'
                 AND p_tenant_id IS NOT DISTINCT FROM services.applicant_report_tenant())) THEN
    RAISE EXCEPTION 'services.permission_denied: the caller may not do this'
      USING ERRCODE = '42501';
  END IF;
  RETURN v_me;
END
$fn$;
COMMENT ON FUNCTION services.assert_safeguarding_caller(uuid, text) IS
  'The signed-in caller holds a safeguarding code on a tenant in scope (task 45); its owner only.';
REVOKE ALL ON FUNCTION services.assert_safeguarding_caller(uuid, text) FROM PUBLIC;

-- One current access grant, its timeline row, its audit event and, once per
-- case and recipient, the alert row and its outbox event (the email and the
-- in-app notice: "new case, sign in", the case id only).
CREATE FUNCTION services.grant_case_access(p_tenant_id uuid, p_ticket_id uuid,
                                           p_person_id uuid, p_kind text, p_reason text,
                                           p_alert boolean, p_correlation_id uuid)
  RETURNS uuid
  LANGUAGE plpgsql
  VOLATILE
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_me uuid := app.person_id();
  v_access uuid;
  v_alert uuid;
BEGIN
  INSERT INTO sensitive.case_access (tenant_id, ticket_id, person_id, grant_kind, granted_by,
                                     reason_code)
  VALUES (p_tenant_id, p_ticket_id, p_person_id, p_kind,
          CASE WHEN p_kind = 'assigned' THEN v_me END, p_reason)
  RETURNING id INTO v_access;
  INSERT INTO services.ticket_events (tenant_id, ticket_id, event, person_id, actor_type,
                                      actor_id, reason_code)
  VALUES (p_tenant_id, p_ticket_id, 'assigned', p_person_id,
          CASE WHEN p_kind = 'assigned' THEN 'person' ELSE 'system' END,
          CASE WHEN p_kind = 'assigned' THEN v_me END, p_reason);
  PERFORM services.audit_safeguarding(
    'admin', 'services.safeguarding_case.access_granted', p_reason, 'medium',
    CASE WHEN p_kind = 'assigned' THEN 'person' ELSE 'system' END,
    CASE WHEN p_kind = 'assigned' THEN v_me END,
    'services.case_access', v_access, p_tenant_id, p_correlation_id);
  -- No alert when the caller says so: a high-priority case past the limit
  -- whose recipient was already alerted for an earlier over-limit case of
  -- the same reporter in the 24 hours.
  IF p_alert THEN
    INSERT INTO services.case_alerts (tenant_id, ticket_tenant_id, ticket_id,
                                      recipient_person_id)
    VALUES (app.hq_tenant_id(), p_tenant_id, p_ticket_id, p_person_id)
    ON CONFLICT DO NOTHING
    RETURNING id INTO v_alert;
  END IF;
  IF v_alert IS NOT NULL THEN
    INSERT INTO core.outbox (tenant_id, actor_type, actor_id, event_type, schema_version,
                             aggregate_type, aggregate_id, payload, correlation_id)
    VALUES (app.hq_tenant_id(), 'system', NULL, 'services.safeguarding_case.assigned', 1,
            'services.case_alert', v_alert, pg_catalog.jsonb_build_object('alert_id', v_alert),
            p_correlation_id);
  END IF;
  RETURN v_access;
END
$fn$;
COMMENT ON FUNCTION services.grant_case_access(uuid, uuid, uuid, text, text, boolean, uuid) IS
  'One safeguarding case access grant with its timeline, audit and once-only alert (task 45); its owner only.';
REVOKE ALL ON FUNCTION services.grant_case_access(uuid, uuid, uuid, text, text, boolean, uuid)
  FROM PUBLIC;

-- ---------------------------------------------------------------------------
-- The report (franchise staff; definer)
-- ---------------------------------------------------------------------------

-- Report attempts (T, the reporting tenant): one row per attempt that
-- passed the caller check, written by the pre-check in its own committed
-- transaction, so an attempt refused later (an invalid subject, a failed
-- write) still counts toward the per-person limit. The reporter's HMAC and
-- a time only (security review of task 45).
CREATE TABLE services.report_attempts (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT app.uuidv7(),
  reporter_index bytea NOT NULL,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (tenant_id, id),
  CONSTRAINT report_attempts_index_size CHECK (pg_catalog.length(reporter_index) = 32)
);
COMMENT ON TABLE services.report_attempts IS
  'Safeguarding report attempts per reporter HMAC, for the per-person limit (task 45); written only by fn_services_safeguarding.';
COMMENT ON COLUMN services.report_attempts.tenant_id IS 'class=internal';
COMMENT ON COLUMN services.report_attempts.id IS 'class=internal';
COMMENT ON COLUMN services.report_attempts.reporter_index IS 'class=sensitive';
COMMENT ON COLUMN services.report_attempts.created_at IS 'class=internal';
CREATE INDEX report_attempts_reporter_idx
  ON services.report_attempts (tenant_id, reporter_index, created_at);
CREATE TRIGGER append_only_row BEFORE UPDATE ON services.report_attempts
  FOR EACH ROW EXECUTE FUNCTION app.refuse_append_only_change();
ALTER TABLE services.report_attempts ENABLE ROW LEVEL SECURITY;
ALTER TABLE services.report_attempts FORCE ROW LEVEL SECURITY;
CREATE POLICY safeguarding_select ON services.report_attempts FOR SELECT
  TO fn_services_safeguarding
  USING (true);
CREATE POLICY safeguarding_insert ON services.report_attempts FOR INSERT
  TO fn_services_safeguarding
  WITH CHECK (true);

-- The attempts of one reporter on one tenant in the last 24 hours (an
-- index range: the index leads with the tenant). Its owner only.
CREATE FUNCTION services.recent_report_attempts(p_tenant_id uuid, p_reporter_index bytea)
  RETURNS bigint
  LANGUAGE sql
  STABLE
  SET search_path = pg_catalog, pg_temp
  RETURN (SELECT pg_catalog.count(*) FROM services.report_attempts a
           WHERE a.tenant_id = p_tenant_id AND a.reporter_index = p_reporter_index
             AND a.created_at > pg_catalog.now() - interval '24 hours');
COMMENT ON FUNCTION services.recent_report_attempts(uuid, bytea) IS
  'Report attempts of one reporter on one tenant in 24 hours (task 45); its owner only.';
REVOKE ALL ON FUNCTION services.recent_report_attempts(uuid, bytea) FROM PUBLIC;

-- The API's check before it makes a case key, in its own transaction:
-- the caller may report on the tenant, has made fewer than 5 attempts there
-- in 24 hours (this attempt is then recorded and counts, whatever happens
-- next), and the named subject is a person related to the tenant (staff or
-- linked, of the tenant, an ancestor or a descendant: core
-- .person_related_to_tenant()). Answers `ok`, `limit` or `invalid`; an
-- unknown and an unrelated subject get the same `invalid`. The checks in
-- services.report_safeguarding_concern() stay the gate.
-- TODO(M1-14): count by the HMAC at its stored key version once the key
-- store rotates its HMAC key.
CREATE FUNCTION services.safeguarding_report_allowed(p_tenant_id uuid, p_reporter_index bytea,
                                                     p_subject_person_id uuid,
                                                     p_priority text, p_correlation_id uuid)
  RETURNS text
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_over boolean := false;
BEGIN
  PERFORM services.assert_safeguarding_caller(p_tenant_id, 'safeguarding.report.create');
  IF p_reporter_index IS NULL OR pg_catalog.length(p_reporter_index) <> 32 THEN
    RETURN 'invalid';
  END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(
    73868535, pg_catalog.hashtext(pg_catalog.encode(p_reporter_index, 'hex')));
  IF p_priority IS NULL OR p_priority NOT IN ('high', 'standard') THEN
    RETURN 'invalid';
  END IF;
  IF services.recent_report_attempts(p_tenant_id, p_reporter_index) >= 5 THEN
    -- A high-priority report is never refused by the limit (owner decision
    -- 2026-12-24, OPS-09); it still counts and is audited as over the limit.
    IF p_priority <> 'high' THEN
      RETURN 'limit';
    END IF;
    v_over := true;
  END IF;
  INSERT INTO services.report_attempts (tenant_id, reporter_index)
  VALUES (p_tenant_id, p_reporter_index);
  IF p_subject_person_id IS NOT NULL
     AND NOT core.person_related_to_tenant(p_subject_person_id, p_tenant_id) THEN
    RETURN 'invalid';
  END IF;
  -- Audited only once every input is valid (security review, final round).
  IF v_over THEN
    PERFORM services.audit_safeguarding(
      'admin', 'services.safeguarding_report.over_limit', 'high_priority', 'high', 'system',
      NULL, NULL, NULL, p_tenant_id, p_correlation_id);
  END IF;
  RETURN 'ok';
END
$fn$;
COMMENT ON FUNCTION services.safeguarding_report_allowed(uuid, bytea, uuid, text, uuid) IS
  'The check before a case key is made (task 45): records the attempt and answers ok, limit or invalid.';

-- The reporter's session reports a concern on a tenant in their scope where
-- they hold `safeguarding.report.create` (their verified membership). The
-- API has made the case key and encrypted the text and the reporter's id
-- under it, and computed the reporter's HMAC, after the pre-check recorded
-- the attempt. At most 5 attempts per person and tenant in 24 hours
-- (advisory key 35 keyed by the HMAC), so one person cannot flood the
-- officers; a report without an unused recorded attempt is refused too. A
-- high-priority report past the limit is still accepted (owner decision
-- 2026-12-24), flagged and alerted at most once per recipient a day. The
-- routing: the current designation's officer, unless the report is about
-- them, they reported it or they no longer handle cases; then the named
-- alternate under the same rules; when neither can take it, the case waits
-- unassigned for a lead (audited as high severity). Returns the case id,
-- whether an officer has it, whether it is over the limit and the reporter's
-- first over-limit case of the day (the API's once-a-day over-limit alert),
-- and whether the API raises the unassigned alert (every unassigned case
-- under the limit; once per reporter a day past it).
CREATE FUNCTION services.report_safeguarding_concern(p_tenant_id uuid, p_priority text,
                                                     p_subject_person_id uuid,
                                                     p_reporter_index bytea,
                                                     p_reporter_index_key_version integer,
                                                     p_reporter_enc bytea, p_body_enc bytea,
                                                     p_dek_id uuid, p_correlation_id uuid)
  RETURNS TABLE (ticket_id_out uuid, assigned_out boolean, over_limit_out boolean,
                 first_over_limit_out boolean, unassigned_alert_out boolean)
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_me uuid;
  v_ticket uuid;
  v_officer uuid;
  v_alternate uuid;
  v_recipient uuid;
  v_reason text;
  v_over boolean;
  v_first boolean;
  v_alert boolean;
BEGIN
  v_me := services.assert_safeguarding_caller(p_tenant_id, 'safeguarding.report.create');
  IF p_priority IS NULL OR p_priority NOT IN ('high', 'standard') THEN
    RAISE EXCEPTION 'services.report_invalid: unknown priority'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_reporter_index IS NULL OR pg_catalog.length(p_reporter_index) <> 32 THEN
    RAISE EXCEPTION 'services.report_invalid: the reporter index is a 32-byte HMAC'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(
    73868535, pg_catalog.hashtext(pg_catalog.encode(p_reporter_index, 'hex')));
  -- Every report uses up an attempt of its own: fewer reports than recorded
  -- attempts in the window, at most 5 attempts.
  IF services.recent_report_attempts(p_tenant_id, p_reporter_index) < 1
     OR (p_priority <> 'high'
         AND services.recent_report_attempts(p_tenant_id, p_reporter_index) > 5)
     OR (SELECT pg_catalog.count(*) FROM sensitive.case_notes n
          WHERE n.tenant_id = p_tenant_id AND n.kind = 'report'
            AND n.reporter_index = p_reporter_index
            AND n.created_at > pg_catalog.now() - interval '24 hours')
        >= services.recent_report_attempts(p_tenant_id, p_reporter_index) THEN
    RAISE EXCEPTION 'services.report_limit: too many reports from one person'
      USING ERRCODE = 'check_violation';
  END IF;
  -- D9: the named subject must be a person related to the tenant (a
  -- mistyped id would route the case to its real subject and miss their
  -- legal hold).
  IF p_subject_person_id IS NOT NULL
     AND NOT core.person_related_to_tenant(p_subject_person_id, p_tenant_id) THEN
    RAISE EXCEPTION 'services.report_invalid: unknown subject'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  -- Past the limit (only a high-priority report gets here): stored and
  -- routed and flagged; the alert is decided below, once the recipient is
  -- known, all under advisory key 35.
  v_over := services.recent_report_attempts(p_tenant_id, p_reporter_index) > 5;
  -- The reporter's first over-limit case of the 24 hours: the API raises one
  -- operational alert per reporter a day, not one per report.
  v_first := v_over AND NOT EXISTS (
    SELECT 1 FROM services.tickets t
      JOIN sensitive.case_notes n
        ON n.tenant_id = t.tenant_id AND n.ticket_id = t.id AND n.kind = 'report'
     WHERE t.tenant_id = p_tenant_id AND t.over_limit
       AND n.reporter_index = p_reporter_index
       AND t.created_at > pg_catalog.now() - interval '24 hours');
  INSERT INTO services.tickets (tenant_id, kind, priority, dek_id, over_limit)
  VALUES (p_tenant_id, 'safeguarding', p_priority, p_dek_id, v_over)
  RETURNING id INTO v_ticket;
  INSERT INTO sensitive.case_notes (tenant_id, ticket_id, kind, subject_person_id,
                                    reporter_index, reporter_index_key_version, reporter_enc,
                                    body_enc)
  VALUES (p_tenant_id, v_ticket, 'report', p_subject_person_id, p_reporter_index,
          p_reporter_index_key_version, p_reporter_enc, p_body_enc);
  INSERT INTO services.ticket_events (tenant_id, ticket_id, event, actor_type, reason_code)
  VALUES (p_tenant_id, v_ticket, 'reported', 'reporter', p_priority);
  PERFORM services.audit_reporter_event(
    'admin', 'services.safeguarding_case.reported', p_priority,
    CASE WHEN p_priority = 'high' THEN 'high' ELSE 'medium' END, v_ticket, p_tenant_id,
    p_dek_id, p_reporter_enc, p_correlation_id);

  SELECT d.officer_person_id, d.alternate_person_id INTO v_officer, v_alternate
    FROM services.safeguarding_designations d
   WHERE d.tenant_id = app.hq_tenant_id()
   ORDER BY d.created_at DESC, d.id DESC
   LIMIT 1;
  IF v_officer IS NOT NULL AND v_officer <> v_me
     AND v_officer IS DISTINCT FROM p_subject_person_id
     AND core.person_holds_safeguarding_handle(v_officer) THEN
    v_recipient := v_officer;
    v_reason := 'designated_officer';
  ELSIF v_alternate IS NOT NULL AND v_alternate <> v_me
        AND v_alternate IS DISTINCT FROM p_subject_person_id
        AND core.person_holds_safeguarding_handle(v_alternate) THEN
    v_recipient := v_alternate;
    v_reason := 'designated_alternate';
  END IF;

  -- One combined alert per recipient: an over-limit case alerts its
  -- recipient unless that same person was already alerted for an earlier
  -- over-limit case of this reporter in the 24 hours (so a case routed to
  -- the alternate, or after an unassigned one, still reaches someone).
  v_alert := NOT v_over OR NOT EXISTS (
    SELECT 1 FROM services.tickets t
      JOIN sensitive.case_notes n
        ON n.tenant_id = t.tenant_id AND n.ticket_id = t.id AND n.kind = 'report'
      JOIN services.case_alerts ca
        ON ca.tenant_id = app.hq_tenant_id() AND ca.ticket_tenant_id = t.tenant_id
       AND ca.ticket_id = t.id AND ca.recipient_person_id = v_recipient
     WHERE t.tenant_id = p_tenant_id AND t.over_limit AND t.id <> v_ticket
       AND n.reporter_index = p_reporter_index
       AND t.created_at > pg_catalog.now() - interval '24 hours');

  -- The unassigned operational alert: every case under the limit, but only
  -- the reporter's first unassigned over-limit case of the 24 hours, so a
  -- scripted run cannot flood operations (security review, final round).
  unassigned_alert_out := v_recipient IS NULL AND (NOT v_over OR NOT EXISTS (
    SELECT 1 FROM services.tickets t
      JOIN sensitive.case_notes n
        ON n.tenant_id = t.tenant_id AND n.ticket_id = t.id AND n.kind = 'report'
      JOIN services.ticket_events e
        ON e.tenant_id = t.tenant_id AND e.ticket_id = t.id AND e.event = 'unassigned'
     WHERE t.tenant_id = p_tenant_id AND t.over_limit AND t.id <> v_ticket
       AND n.reporter_index = p_reporter_index
       AND t.created_at > pg_catalog.now() - interval '24 hours'));

  IF v_recipient IS NULL THEN
    INSERT INTO services.ticket_events (tenant_id, ticket_id, event, actor_type, reason_code)
    VALUES (p_tenant_id, v_ticket, 'unassigned', 'system', 'no_designated_officer');
    PERFORM services.audit_safeguarding(
      'admin', 'services.safeguarding_case.unassigned', 'no_designated_officer', 'high',
      'system', NULL, 'services.ticket', v_ticket, p_tenant_id, p_correlation_id);
  ELSE
    PERFORM services.grant_case_access(p_tenant_id, v_ticket, v_recipient, 'automatic',
                                       v_reason, v_alert, p_correlation_id);
  END IF;
  ticket_id_out := v_ticket;
  assigned_out := v_recipient IS NOT NULL;
  over_limit_out := v_over;
  first_over_limit_out := v_first;
  RETURN NEXT;
END
$fn$;
COMMENT ON FUNCTION services.report_safeguarding_concern(uuid, text, uuid, bytea, integer, bytea,
                                                         bytea, uuid, uuid) IS
  'A franchise staff member reports a safeguarding concern; routed at once to the designated HQ officer or the named alternate (task 45, OPS-09).';

-- The reporter's own report: its status only, never the officer, the
-- outcome or any content. Another person's report, or one on another
-- tenant, is not found. Audited.
CREATE FUNCTION services.own_safeguarding_report(p_tenant_id uuid, p_ticket_id uuid,
                                                 p_reporter_index bytea,
                                                 p_correlation_id uuid)
  RETURNS TABLE (ticket_id_out uuid, priority_out text, status_out text,
                 created_at_out timestamptz)
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_dek uuid;
  v_reporter bytea;
BEGIN
  PERFORM services.assert_safeguarding_caller(p_tenant_id, 'safeguarding.report.create');
  SELECT t.dek_id, n.reporter_enc INTO v_dek, v_reporter
    FROM services.tickets t
    JOIN sensitive.case_notes n
      ON n.tenant_id = t.tenant_id AND n.ticket_id = t.id AND n.kind = 'report'
   WHERE t.tenant_id = p_tenant_id AND t.id = p_ticket_id
     AND n.reporter_index = p_reporter_index;
  RETURN QUERY
    SELECT t.id, t.priority, t.status, t.created_at
      FROM services.tickets t
      JOIN sensitive.case_notes n
        ON n.tenant_id = t.tenant_id AND n.ticket_id = t.id AND n.kind = 'report'
     WHERE t.tenant_id = p_tenant_id AND t.id = p_ticket_id
       AND n.reporter_index = p_reporter_index;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'services.case_not_found: no such report'
      USING ERRCODE = 'no_data_found';
  END IF;
  PERFORM services.audit_reporter_event(
    'data_access', 'services.safeguarding_report.read', 'reporter', 'info', p_ticket_id,
    p_tenant_id, v_dek, v_reporter, p_correlation_id);
END
$fn$;
-- An applicant's own report, whatever has happened to their applications
-- since (rejected, withdrawn, a newer one elsewhere): matched only by the
-- reporter's HMAC, while the catalog lets applicants report. Its status
-- only; audited like the staff read.
CREATE FUNCTION services.my_own_report(p_ticket_id uuid, p_reporter_index bytea,
                                       p_correlation_id uuid)
  RETURNS TABLE (tenant_id_out uuid, ticket_id_out uuid, priority_out text, status_out text,
                 created_at_out timestamptz)
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_tenant uuid;
  v_dek uuid;
  v_reporter bytea;
BEGIN
  IF app.person_id() IS NULL OR NOT core.applicant_may_report() THEN
    RAISE EXCEPTION 'services.permission_denied: the caller may not do this'
      USING ERRCODE = '42501';
  END IF;
  SELECT t.tenant_id, t.dek_id, n.reporter_enc INTO v_tenant, v_dek, v_reporter
    FROM services.tickets t
    JOIN sensitive.case_notes n
      ON n.tenant_id = t.tenant_id AND n.ticket_id = t.id AND n.kind = 'report'
   WHERE t.id = p_ticket_id AND n.reporter_index = p_reporter_index;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'services.case_not_found: no such report'
      USING ERRCODE = 'no_data_found';
  END IF;
  RETURN QUERY
    SELECT t.tenant_id, t.id, t.priority, t.status, t.created_at
      FROM services.tickets t WHERE t.tenant_id = v_tenant AND t.id = p_ticket_id;
  PERFORM services.audit_reporter_event(
    'data_access', 'services.safeguarding_report.read', 'reporter', 'info', p_ticket_id,
    v_tenant, v_dek, v_reporter, p_correlation_id);
END
$fn$;
COMMENT ON FUNCTION services.my_own_report(uuid, bytea, uuid) IS
  'An applicant reads the status of their own safeguarding report, by their HMAC only (task 45); audited.';

COMMENT ON FUNCTION services.own_safeguarding_report(uuid, uuid, bytea, uuid) IS
  'The reporter reads the status of their own safeguarding report (task 45); audited.';

-- ---------------------------------------------------------------------------
-- The officer (safeguarding.case.handle on HQ; definers)
-- ---------------------------------------------------------------------------

-- The ticket of a case the caller currently has access to and may handle,
-- or not found: another officer, the franchise, HQ staff without the
-- assignment and the case's own subject all get the same answer (task 45
-- acceptance). The writers call it again after locking the ticket row, as
-- a new statement with a fresh snapshot, so a grant ended by a concurrent
-- reassignment is seen (no check-then-act gap).
CREATE FUNCTION services.assigned_case(p_ticket_id uuid)
  RETURNS services.tickets
  LANGUAGE plpgsql
  STABLE
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_ticket services.tickets;
BEGIN
  PERFORM services.assert_safeguarding_caller(app.hq_tenant_id(), 'safeguarding.case.handle');
  SELECT t.* INTO v_ticket
    FROM services.tickets t
   WHERE t.id = p_ticket_id
     AND EXISTS (SELECT 1 FROM sensitive.case_access a
                  WHERE a.tenant_id = t.tenant_id AND a.ticket_id = t.id
                    AND a.person_id = app.person_id() AND a.ended_at IS NULL)
     -- Conflict of interest: the subject of a case never reads it, even
     -- with a grant (the routing and the lead already keep it from them).
     AND NOT EXISTS (SELECT 1 FROM sensitive.case_notes n
                      WHERE n.tenant_id = t.tenant_id AND n.ticket_id = t.id
                        AND n.kind = 'report' AND n.subject_person_id = app.person_id());
  IF NOT FOUND THEN
    RAISE EXCEPTION 'services.case_not_found: no such case'
      USING ERRCODE = 'no_data_found';
  END IF;
  RETURN v_ticket;
END
$fn$;
COMMENT ON FUNCTION services.assigned_case(uuid) IS
  'A case the caller is assigned to and may handle, or not found (task 45); its owner only.';
REVOKE ALL ON FUNCTION services.assigned_case(uuid) FROM PUBLIC;

-- The caller's own cases, newest first, in keyset pages: IDs and codes only.
CREATE FUNCTION services.officer_safeguarding_cases(p_limit integer, p_before_id uuid,
                                                    p_correlation_id uuid)
  RETURNS TABLE (tenant_id_out uuid, ticket_id_out uuid, priority_out text, status_out text,
                 created_at_out timestamptz, row_version_out integer, over_limit_out boolean)
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_me uuid;
BEGIN
  v_me := services.assert_safeguarding_caller(app.hq_tenant_id(), 'safeguarding.case.handle');
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 101 THEN
    RAISE EXCEPTION 'services.page_invalid: the page size is 1 to 101'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  PERFORM services.audit_safeguarding(
    'data_access', 'services.safeguarding_case.listed', 'officer', 'info', 'person', v_me,
    NULL, NULL, NULL, p_correlation_id);
  RETURN QUERY
    SELECT t.tenant_id, t.id, t.priority, t.status, t.created_at, t.row_version, t.over_limit
      FROM services.tickets t
     WHERE EXISTS (SELECT 1 FROM sensitive.case_access a
                    WHERE a.tenant_id = t.tenant_id AND a.ticket_id = t.id
                      AND a.person_id = v_me AND a.ended_at IS NULL)
       AND (p_before_id IS NULL OR t.id < p_before_id)
     ORDER BY t.id DESC
     LIMIT p_limit;
END
$fn$;
COMMENT ON FUNCTION services.officer_safeguarding_cases(integer, uuid, uuid) IS
  'The safeguarding officer''s own assigned cases, IDs and codes only (task 45); audited.';

-- One assigned case with every note, as envelopes the API decrypts. The
-- audit event is written before the rows are returned, in the same
-- transaction (D15: every sensitive read is audited).
CREATE FUNCTION services.officer_safeguarding_case(p_ticket_id uuid, p_correlation_id uuid)
  RETURNS TABLE (tenant_id_out uuid, priority_out text, status_out text, outcome_out text,
                 created_at_out timestamptz, closed_at_out timestamptz,
                 row_version_out integer, dek_id_out uuid, note_id_out uuid,
                 note_kind_out text, author_person_id_out uuid,
                 subject_person_id_out uuid, reporter_enc_out bytea, body_enc_out bytea,
                 note_created_at_out timestamptz, over_limit_out boolean)
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_ticket services.tickets;
BEGIN
  v_ticket := services.assigned_case(p_ticket_id);
  PERFORM services.audit_safeguarding(
    'data_access', 'services.safeguarding_case.read', 'officer', 'medium', 'person',
    app.person_id(), 'services.ticket', v_ticket.id, v_ticket.tenant_id, p_correlation_id);
  RETURN QUERY
    SELECT v_ticket.tenant_id, v_ticket.priority, v_ticket.status, v_ticket.outcome,
           v_ticket.created_at, v_ticket.closed_at, v_ticket.row_version, v_ticket.dek_id,
           n.id, n.kind, n.author_person_id, n.subject_person_id, n.reporter_enc, n.body_enc,
           n.created_at, v_ticket.over_limit
      FROM sensitive.case_notes n
     WHERE n.tenant_id = v_ticket.tenant_id AND n.ticket_id = v_ticket.id
     ORDER BY n.created_at, n.id
     LIMIT 1000;
END
$fn$;
COMMENT ON FUNCTION services.officer_safeguarding_case(uuid, uuid) IS
  'One case assigned to the caller, with its notes as envelopes (task 45, D15); audited.';

-- The key of an open case assigned to the caller, to encrypt a new note.
CREATE FUNCTION services.officer_case_key(p_ticket_id uuid)
  RETURNS uuid
  LANGUAGE plpgsql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_ticket services.tickets;
BEGIN
  v_ticket := services.assigned_case(p_ticket_id);
  IF v_ticket.status <> 'open' THEN
    RAISE EXCEPTION 'services.case_closed: the case is closed'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN v_ticket.dek_id;
END
$fn$;
COMMENT ON FUNCTION services.officer_case_key(uuid) IS
  'The data key id of an open case assigned to the caller, to encrypt a note (task 45).';

-- An officer's note on an open case assigned to them.
CREATE FUNCTION services.add_safeguarding_note(p_ticket_id uuid, p_body_enc bytea,
                                               p_correlation_id uuid)
  RETURNS uuid
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_ticket services.tickets;
  v_note uuid;
BEGIN
  v_ticket := services.assigned_case(p_ticket_id);
  PERFORM 1 FROM services.tickets t
   WHERE t.tenant_id = v_ticket.tenant_id AND t.id = v_ticket.id FOR UPDATE;
  -- Again under the row lock: a reassignment holds the same lock.
  v_ticket := services.assigned_case(p_ticket_id);
  IF v_ticket.status <> 'open' THEN
    RAISE EXCEPTION 'services.case_closed: the case is closed'
      USING ERRCODE = 'check_violation';
  END IF;
  -- Bounded history: the case read returns at most 1000 notes (the report
  -- and 999 notes), so no note is ever hidden from the officer.
  IF (SELECT pg_catalog.count(*) FROM sensitive.case_notes n
       WHERE n.tenant_id = v_ticket.tenant_id AND n.ticket_id = v_ticket.id) >= 1000 THEN
    RAISE EXCEPTION 'services.case_note_limit: the case has the most notes it can hold'
      USING ERRCODE = 'check_violation';
  END IF;
  INSERT INTO sensitive.case_notes (tenant_id, ticket_id, kind, author_person_id, body_enc)
  VALUES (v_ticket.tenant_id, v_ticket.id, 'note', app.person_id(), p_body_enc)
  RETURNING id INTO v_note;
  INSERT INTO services.ticket_events (tenant_id, ticket_id, event, actor_type, actor_id)
  VALUES (v_ticket.tenant_id, v_ticket.id, 'note_added', 'person', app.person_id());
  PERFORM services.audit_safeguarding(
    'admin', 'services.safeguarding_case.note_added', 'officer', 'info', 'person',
    app.person_id(), 'services.ticket', v_ticket.id, v_ticket.tenant_id, p_correlation_id);
  RETURN v_note;
END
$fn$;
COMMENT ON FUNCTION services.add_safeguarding_note(uuid, bytea, uuid) IS
  'An assigned officer adds a note to an open safeguarding case (task 45); audited.';

-- The officer closes an open case with an outcome code (a human decision).
CREATE FUNCTION services.close_safeguarding_case(p_ticket_id uuid, p_outcome text,
                                                 p_row_version integer, p_correlation_id uuid)
  RETURNS void
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_ticket services.tickets;
  v_current services.tickets;
BEGIN
  v_ticket := services.assigned_case(p_ticket_id);
  PERFORM 1 FROM services.tickets t
   WHERE t.tenant_id = v_ticket.tenant_id AND t.id = v_ticket.id FOR UPDATE;
  -- Again under the row lock: a reassignment holds the same lock.
  v_current := services.assigned_case(p_ticket_id);
  IF v_current.row_version <> p_row_version THEN
    RAISE EXCEPTION 'services.version_conflict: the case changed since it was read'
      USING ERRCODE = 'check_violation';
  END IF;
  IF v_current.status <> 'open' THEN
    RAISE EXCEPTION 'services.case_closed: the case is closed'
      USING ERRCODE = 'check_violation';
  END IF;
  IF p_outcome IS NULL OR p_outcome NOT IN ('referred_to_authorities', 'support_provided',
                                             'no_further_action', 'not_substantiated') THEN
    RAISE EXCEPTION 'services.outcome_invalid: unknown outcome'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  UPDATE services.tickets t
     SET status = 'closed', outcome = p_outcome, closed_by = app.person_id(),
         row_version = t.row_version + 1
   WHERE t.tenant_id = v_ticket.tenant_id AND t.id = v_ticket.id;
  INSERT INTO services.ticket_events (tenant_id, ticket_id, event, actor_type, actor_id,
                                      reason_code)
  VALUES (v_ticket.tenant_id, v_ticket.id, 'closed', 'person', app.person_id(), p_outcome);
  PERFORM services.audit_safeguarding(
    'admin', 'services.safeguarding_case.closed', p_outcome, 'medium', 'person',
    app.person_id(), 'services.ticket', v_ticket.id, v_ticket.tenant_id, p_correlation_id);
END
$fn$;
COMMENT ON FUNCTION services.close_safeguarding_case(uuid, text, integer, uuid) IS
  'An assigned officer closes a safeguarding case with an outcome code (task 45); audited.';

-- ---------------------------------------------------------------------------
-- The lead (safeguarding.case.assign on HQ; definers): routing, never content
-- ---------------------------------------------------------------------------

-- Every case, newest first, with its current assignees: IDs and codes only,
-- never a note, a subject or a reporter. Audited.
CREATE FUNCTION services.lead_safeguarding_cases(p_limit integer, p_before_id uuid,
                                                 p_correlation_id uuid)
  RETURNS TABLE (tenant_id_out uuid, ticket_id_out uuid, priority_out text, status_out text,
                 created_at_out timestamptz, assignees_out uuid[])
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_me uuid;
BEGIN
  v_me := services.assert_safeguarding_caller(app.hq_tenant_id(), 'safeguarding.case.assign');
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 101 THEN
    RAISE EXCEPTION 'services.page_invalid: the page size is 1 to 101'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  PERFORM services.audit_safeguarding(
    'data_access', 'services.safeguarding_case.listed', 'lead', 'info', 'person', v_me,
    NULL, NULL, NULL, p_correlation_id);
  RETURN QUERY
    SELECT t.tenant_id, t.id, t.priority, t.status, t.created_at,
           COALESCE((SELECT pg_catalog.array_agg(a.person_id ORDER BY a.person_id)
                       FROM sensitive.case_access a
                      WHERE a.tenant_id = t.tenant_id AND a.ticket_id = t.id
                        AND a.ended_at IS NULL), ARRAY[]::uuid[])
      FROM services.tickets t
     WHERE (p_before_id IS NULL OR t.id < p_before_id)
       -- A case about the lead is left out; another lead routes it.
       AND NOT EXISTS (SELECT 1 FROM sensitive.case_notes n
                        WHERE n.tenant_id = t.tenant_id AND n.ticket_id = t.id
                          AND n.kind = 'report' AND n.subject_person_id = v_me)
     ORDER BY t.id DESC
     LIMIT p_limit;
END
$fn$;
COMMENT ON FUNCTION services.lead_safeguarding_cases(integer, uuid, uuid) IS
  'The safeguarding lead''s routing queue: cases and current assignees, IDs and codes only (task 45); audited.';

-- A case as a lead may route it: found, and not about the lead (a case
-- about the lead answers as an unknown case, so a refusal never says who
-- it is about; another lead routes it). Its owner only.
CREATE FUNCTION services.lead_case(p_ticket_id uuid)
  RETURNS services.tickets
  LANGUAGE plpgsql
  STABLE
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_ticket services.tickets;
BEGIN
  PERFORM services.assert_safeguarding_caller(app.hq_tenant_id(), 'safeguarding.case.assign');
  SELECT t.* INTO v_ticket
    FROM services.tickets t
   WHERE t.id = p_ticket_id
     AND NOT EXISTS (SELECT 1 FROM sensitive.case_notes n
                      WHERE n.tenant_id = t.tenant_id AND n.ticket_id = t.id
                        AND n.kind = 'report' AND n.subject_person_id = app.person_id());
  IF NOT FOUND THEN
    RAISE EXCEPTION 'services.case_not_found: no such case'
      USING ERRCODE = 'no_data_found';
  END IF;
  RETURN v_ticket;
END
$fn$;
COMMENT ON FUNCTION services.lead_case(uuid) IS
  'A case a lead may route, or not found (task 45); its owner only.';
REVOKE ALL ON FUNCTION services.lead_case(uuid) FROM PUBLIC;

-- Whether one officer may take one case: a current officer, not the lead,
-- not the case's subject, not already assigned, and not its reporter (the
-- assignee's reporter HMAC, computed by the API at the key version of the
-- report: another version fails closed). Its owner only.
CREATE FUNCTION services.officer_eligible(p_ticket services.tickets, p_person_id uuid,
                                          p_assignee_index bytea,
                                          p_assignee_key_version integer)
  RETURNS boolean
  LANGUAGE sql
  STABLE
  SET search_path = pg_catalog, pg_temp
  RETURN p_person_id IS NOT NULL AND p_person_id IS DISTINCT FROM app.person_id()
    AND p_assignee_index IS NOT NULL
    AND EXISTS (SELECT 1 FROM core.current_safeguarding_officers() AS o (person_id)
                 WHERE o.person_id = p_person_id)
    AND NOT EXISTS (SELECT 1 FROM sensitive.case_access a
                     WHERE a.tenant_id = p_ticket.tenant_id AND a.ticket_id = p_ticket.id
                       AND a.person_id = p_person_id AND a.ended_at IS NULL)
    AND EXISTS (SELECT 1 FROM sensitive.case_notes n
                 WHERE n.tenant_id = p_ticket.tenant_id AND n.ticket_id = p_ticket.id
                   AND n.kind = 'report'
                   AND n.subject_person_id IS DISTINCT FROM p_person_id
                   AND n.reporter_index_key_version = p_assignee_key_version
                   AND n.reporter_index <> p_assignee_index);
COMMENT ON FUNCTION services.officer_eligible(services.tickets, uuid, bytea, integer) IS
  'Whether an officer may take a case: current, not the lead, subject, reporter or an assignee (task 45); its owner only.';
REVOKE ALL ON FUNCTION services.officer_eligible(services.tickets, uuid, bytea, integer)
  FROM PUBLIC;

-- The lead's first step to list the officers who may take a case: every
-- current officer but the lead and the current assignees. The API then
-- computes each one's reporter HMAC and asks eligible_case_officers().
CREATE FUNCTION services.case_officer_candidates(p_ticket_id uuid)
  RETURNS SETOF uuid
  LANGUAGE plpgsql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_ticket services.tickets;
BEGIN
  v_ticket := services.lead_case(p_ticket_id);
  RETURN QUERY
    SELECT o.person_id FROM core.current_safeguarding_officers() AS o (person_id)
     WHERE o.person_id IS DISTINCT FROM app.person_id()
       AND NOT EXISTS (SELECT 1 FROM sensitive.case_access a
                        WHERE a.tenant_id = v_ticket.tenant_id AND a.ticket_id = v_ticket.id
                          AND a.person_id = o.person_id AND a.ended_at IS NULL)
     ORDER BY o.person_id
     LIMIT 100;
END
$fn$;
COMMENT ON FUNCTION services.case_officer_candidates(uuid) IS
  'The current officers a lead might give a case to, before the conflict checks (task 45).';

-- The lead's reads of eligible officers (T on HQ, append-only): the
-- per-lead limit of that list (at most 30 reads an hour), since the list
-- lets a lead who knows every officer infer that someone is conflicted.
CREATE TABLE services.eligible_officer_reads (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT app.uuidv7(),
  lead_person_id uuid NOT NULL,
  ticket_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (tenant_id, id),
  CONSTRAINT eligible_officer_reads_hq_only CHECK (tenant_id = app.hq_tenant_id())
);
COMMENT ON TABLE services.eligible_officer_reads IS
  'Reads of the eligible-officer list per lead, for its rate limit (task 45); IDs only, written only by fn_services_safeguarding.';
COMMENT ON COLUMN services.eligible_officer_reads.tenant_id IS 'class=internal';
COMMENT ON COLUMN services.eligible_officer_reads.id IS 'class=internal';
COMMENT ON COLUMN services.eligible_officer_reads.lead_person_id IS 'class=internal';
COMMENT ON COLUMN services.eligible_officer_reads.ticket_id IS 'class=internal';
COMMENT ON COLUMN services.eligible_officer_reads.created_at IS 'class=internal';
CREATE INDEX eligible_officer_reads_lead_idx
  ON services.eligible_officer_reads (tenant_id, lead_person_id, created_at);
CREATE TRIGGER append_only_row BEFORE UPDATE ON services.eligible_officer_reads
  FOR EACH ROW EXECUTE FUNCTION app.refuse_append_only_change();
ALTER TABLE services.eligible_officer_reads ENABLE ROW LEVEL SECURITY;
ALTER TABLE services.eligible_officer_reads FORCE ROW LEVEL SECURITY;
CREATE POLICY safeguarding_select ON services.eligible_officer_reads FOR SELECT
  TO fn_services_safeguarding
  USING (true);
CREATE POLICY safeguarding_insert ON services.eligible_officer_reads FOR INSERT
  TO fn_services_safeguarding
  WITH CHECK (tenant_id = app.hq_tenant_id());

-- The officers who may take a case, from the candidates with their
-- reporter HMACs: conflicted people (the subject, the reporter) are left
-- out silently, so the list never says why. The grant accepts no one else.
-- A sensitive read: at most 30 an hour per lead, and audited (the lead and
-- the case; no officer named) before the rows are returned.
CREATE FUNCTION services.eligible_case_officers(p_ticket_id uuid, p_person_ids uuid[],
                                                p_assignee_indexes bytea[],
                                                p_key_version integer, p_correlation_id uuid)
  RETURNS SETOF uuid
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_ticket services.tickets;
BEGIN
  v_ticket := services.lead_case(p_ticket_id);
  IF pg_catalog.cardinality(p_person_ids) IS DISTINCT FROM pg_catalog.cardinality(p_assignee_indexes)
     OR pg_catalog.cardinality(p_person_ids) > 100 THEN
    RAISE EXCEPTION 'services.grant_invalid: one HMAC per candidate, at most 100'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  -- One read of one lead at a time (advisory key 36, keyed by the lead), so
  -- parallel requests cannot all pass the count before any inserts; the
  -- count is a new statement after the lock (a fresh snapshot).
  PERFORM pg_catalog.pg_advisory_xact_lock(
    73868536, pg_catalog.hashtext(app.person_id()::text));
  IF (SELECT pg_catalog.count(*) FROM services.eligible_officer_reads r
       WHERE r.tenant_id = app.hq_tenant_id() AND r.lead_person_id = app.person_id()
         AND r.created_at > pg_catalog.now() - interval '1 hour') >= 30 THEN
    RAISE EXCEPTION 'services.eligibility_read_limit: too many reads of eligible officers'
      USING ERRCODE = 'check_violation';
  END IF;
  INSERT INTO services.eligible_officer_reads (tenant_id, lead_person_id, ticket_id)
  VALUES (app.hq_tenant_id(), app.person_id(), v_ticket.id);
  PERFORM services.audit_safeguarding(
    'data_access', 'services.safeguarding_case.eligible_officers_read', 'lead', 'medium',
    'person', app.person_id(), 'services.ticket', v_ticket.id, v_ticket.tenant_id,
    p_correlation_id);
  RETURN QUERY
    SELECT c.person_id
      FROM ROWS FROM (pg_catalog.unnest(p_person_ids), pg_catalog.unnest(p_assignee_indexes))
             AS c (person_id, assignee_index)
     WHERE services.officer_eligible(v_ticket, c.person_id, c.assignee_index, p_key_version)
     ORDER BY c.person_id;
END
$fn$;
COMMENT ON FUNCTION services.eligible_case_officers(uuid, uuid[], bytea[], integer, uuid) IS
  'The officers who may take a case; conflicted people are left out silently; rate-limited and audited (task 45).';

-- A lead gives an open case to an eligible officer: `reassign` ends every
-- other current grant, `add` keeps them. Never to the lead themself (also
-- the CHECK and the guard); anyone else who is not eligible (unknown, not an
-- officer, already assigned, the subject, the reporter) gets one and the
-- same refusal, which the API audits in a transaction of its own. Every
-- ended and new grant is audited; the new officer is alerted.
CREATE FUNCTION services.grant_safeguarding_case(p_ticket_id uuid, p_person_id uuid,
                                                 p_mode text, p_assignee_index bytea,
                                                 p_assignee_key_version integer,
                                                 p_correlation_id uuid)
  RETURNS uuid
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_me uuid := app.person_id();
  v_ticket services.tickets;
  v_ended record;
BEGIN
  IF p_mode IS NULL OR p_mode NOT IN ('reassign', 'add') THEN
    RAISE EXCEPTION 'services.grant_invalid: unknown mode'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  v_ticket := services.lead_case(p_ticket_id);
  PERFORM 1 FROM services.tickets t
   WHERE t.tenant_id = v_ticket.tenant_id AND t.id = v_ticket.id FOR UPDATE;
  -- Again under the row lock, as a new statement (a fresh snapshot).
  v_ticket := services.lead_case(p_ticket_id);
  IF v_ticket.status <> 'open' THEN
    RAISE EXCEPTION 'services.case_closed: the case is closed'
      USING ERRCODE = 'check_violation';
  END IF;
  IF p_person_id IS NULL OR p_person_id = v_me THEN
    RAISE EXCEPTION 'services.self_grant: nobody grants case access to themself'
      USING ERRCODE = '42501';
  END IF;
  IF NOT services.officer_eligible(v_ticket, p_person_id, p_assignee_index,
                                   p_assignee_key_version) THEN
    RAISE EXCEPTION 'services.assignee_invalid: the person cannot take this case'
      USING ERRCODE = 'check_violation';
  END IF;
  IF p_mode = 'reassign' THEN
    FOR v_ended IN
      UPDATE sensitive.case_access a
         SET ended_at = pg_catalog.now(), ended_by = v_me, end_reason = 'reassigned'
       WHERE a.tenant_id = v_ticket.tenant_id AND a.ticket_id = v_ticket.id
         AND a.ended_at IS NULL
      RETURNING a.id, a.person_id
    LOOP
      INSERT INTO services.ticket_events (tenant_id, ticket_id, event, person_id, actor_type,
                                          actor_id, reason_code)
      VALUES (v_ticket.tenant_id, v_ticket.id, 'access_ended', v_ended.person_id, 'person', v_me,
              'reassigned');
      PERFORM services.audit_safeguarding(
        'admin', 'services.safeguarding_case.access_ended', 'reassigned', 'medium', 'person',
        v_me, 'services.case_access', v_ended.id, v_ticket.tenant_id, p_correlation_id);
    END LOOP;
  END IF;
  RETURN services.grant_case_access(v_ticket.tenant_id, v_ticket.id, p_person_id, 'assigned',
                                    CASE WHEN p_mode = 'reassign' THEN 'reassigned'
                                         ELSE 'additional' END,
                                    true, p_correlation_id);
END
$fn$;
COMMENT ON FUNCTION services.grant_safeguarding_case(uuid, uuid, text, bytea, integer, uuid) IS
  'A safeguarding lead reassigns a case or adds an eligible officer (task 45); audited.';

-- A refused assignment leaves a durable trace: the grant's own transaction
-- rolls back, so the API records the refusal here in a transaction of its
-- own (the lead, the case when the lead may route it, a fixed reason; no
-- assignee, so the event says nothing about who was refused).
CREATE FUNCTION services.record_refused_assignment(p_ticket_id uuid, p_correlation_id uuid)
  RETURNS void
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_me uuid;
  v_ticket uuid;
  v_tenant uuid;
BEGIN
  v_me := services.assert_safeguarding_caller(app.hq_tenant_id(), 'safeguarding.case.assign');
  SELECT t.id, t.tenant_id INTO v_ticket, v_tenant
    FROM services.tickets t
   WHERE t.id = p_ticket_id
     AND NOT EXISTS (SELECT 1 FROM sensitive.case_notes n
                      WHERE n.tenant_id = t.tenant_id AND n.ticket_id = t.id
                        AND n.kind = 'report' AND n.subject_person_id = v_me);
  INSERT INTO audit.events (tenant_id, occurred_at, schema_version, category, action, outcome,
                            reason_code, severity, actor_type, actor_id, target_type, target_id,
                            target_tenant_id, correlation_id)
  VALUES (app.hq_tenant_id(), pg_catalog.now(), 1, 'admin',
          'services.safeguarding_case.assignment_refused', 'denied', 'assignee_ineligible',
          'medium', 'person', v_me,
          CASE WHEN v_ticket IS NULL THEN NULL ELSE 'services.ticket' END, v_ticket, v_tenant,
          p_correlation_id);
END
$fn$;
COMMENT ON FUNCTION services.record_refused_assignment(uuid, uuid) IS
  'Audits a refused safeguarding assignment in its own transaction (task 45): the lead and the case only.';

-- The lead names the designated officer and the alternate (Q-37): two
-- different current officers, neither of them the lead.
CREATE FUNCTION services.designate_safeguarding_officers(p_officer_person_id uuid,
                                                         p_alternate_person_id uuid,
                                                         p_correlation_id uuid)
  RETURNS uuid
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_me uuid;
  v_id uuid;
BEGIN
  v_me := services.assert_safeguarding_caller(app.hq_tenant_id(), 'safeguarding.case.assign');
  IF p_officer_person_id IS NULL OR p_alternate_person_id IS NULL
     OR p_officer_person_id = p_alternate_person_id
     OR v_me IN (p_officer_person_id, p_alternate_person_id) THEN
    RAISE EXCEPTION 'services.designation_invalid: two different officers, neither the caller'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NOT core.person_holds_safeguarding_handle(p_officer_person_id)
     OR NOT core.person_holds_safeguarding_handle(p_alternate_person_id) THEN
    RAISE EXCEPTION 'services.designation_invalid: both must be current safeguarding officers'
      USING ERRCODE = 'check_violation';
  END IF;
  INSERT INTO services.safeguarding_designations (tenant_id, officer_person_id,
                                                  alternate_person_id, designated_by)
  VALUES (app.hq_tenant_id(), p_officer_person_id, p_alternate_person_id, v_me)
  RETURNING id INTO v_id;
  PERFORM services.audit_safeguarding(
    'admin', 'services.safeguarding.designated', 'officer_and_alternate', 'high', 'person',
    v_me, 'services.safeguarding_designation', v_id, app.hq_tenant_id(), p_correlation_id);
  RETURN v_id;
END
$fn$;
COMMENT ON FUNCTION services.designate_safeguarding_officers(uuid, uuid, uuid) IS
  'A safeguarding lead names the designated HQ officer and the alternate (task 45, OPS-09, Q-37); audited.';

-- The current designation, for the lead.
CREATE FUNCTION services.current_safeguarding_designation()
  RETURNS TABLE (id_out uuid, officer_person_id_out uuid, alternate_person_id_out uuid,
                 designated_by_out uuid, created_at_out timestamptz)
  LANGUAGE plpgsql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  PERFORM services.assert_safeguarding_caller(app.hq_tenant_id(), 'safeguarding.case.assign');
  RETURN QUERY
    SELECT d.id, d.officer_person_id, d.alternate_person_id, d.designated_by, d.created_at
      FROM services.safeguarding_designations d
     WHERE d.tenant_id = app.hq_tenant_id()
     ORDER BY d.created_at DESC, d.id DESC
     LIMIT 1;
END
$fn$;
COMMENT ON FUNCTION services.current_safeguarding_designation() IS
  'The current designated safeguarding officer and alternate (task 45).';

-- ---------------------------------------------------------------------------
-- The alert job (app_worker; definer)
-- ---------------------------------------------------------------------------

-- One alert: its case and recipient, and whether the recipient still has
-- the case and still handles cases (otherwise no message goes).
CREATE FUNCTION services.safeguarding_case_alert(p_alert_id uuid)
  RETURNS TABLE (ticket_id_out uuid, recipient_person_id_out uuid, recipient_current_out boolean)
  LANGUAGE plpgsql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  RETURN QUERY
    SELECT a.ticket_id, a.recipient_person_id,
           EXISTS (SELECT 1 FROM sensitive.case_access c
                    WHERE c.tenant_id = a.ticket_tenant_id AND c.ticket_id = a.ticket_id
                      AND c.person_id = a.recipient_person_id AND c.ended_at IS NULL)
           AND core.person_holds_safeguarding_handle(a.recipient_person_id)
      FROM services.case_alerts a
     WHERE a.tenant_id = app.hq_tenant_id() AND a.id = p_alert_id;
END
$fn$;
COMMENT ON FUNCTION services.safeguarding_case_alert(uuid) IS
  'A safeguarding case alert for the email job: IDs and whether the recipient is still current (task 45).';

-- ---------------------------------------------------------------------------
-- Grants (they must match apps/api/src/platform/db/checks/rls-manifest.ts)
-- ---------------------------------------------------------------------------

GRANT USAGE ON SCHEMA services, sensitive, app, audit TO fn_services_safeguarding;
GRANT EXECUTE ON FUNCTION app.person_id(), app.tenant_ids(), app.hq_tenant_id(), app.uuidv7()
  TO fn_services_safeguarding;
GRANT SELECT ON services.tickets, services.ticket_events, services.safeguarding_designations,
  services.case_alerts, services.report_attempts, sensitive.case_notes, sensitive.case_access
  TO fn_services_safeguarding;
GRANT INSERT (tenant_id, reporter_index) ON services.report_attempts TO fn_services_safeguarding;
-- An applicant's retry: the tenant of their own unexpired report key.
GRANT SELECT (tenant_id, principal_id, key, route, expires_at) ON services.idempotency_keys
  TO fn_services_safeguarding;
CREATE POLICY safeguarding_own_key_select ON services.idempotency_keys FOR SELECT
  TO fn_services_safeguarding
  USING (principal_id = app.person_id());
-- The applicant route's tenant: the caller's own live applications only.
GRANT USAGE ON SCHEMA admissions TO fn_services_safeguarding;
GRANT SELECT (id, person_id, handling_tenant_id, status, submitted_at)
  ON admissions.applications TO fn_services_safeguarding;
CREATE POLICY safeguarding_applicant_select ON admissions.applications FOR SELECT
  TO fn_services_safeguarding
  USING (person_id = app.person_id());
GRANT SELECT, INSERT (tenant_id, lead_person_id, ticket_id) ON services.eligible_officer_reads
  TO fn_services_safeguarding;
GRANT INSERT (tenant_id, kind, priority, dek_id, over_limit) ON services.tickets
  TO fn_services_safeguarding;
GRANT UPDATE (status, outcome, closed_by, row_version) ON services.tickets
  TO fn_services_safeguarding;
GRANT INSERT (tenant_id, ticket_id, event, person_id, actor_type, actor_id, reason_code)
  ON services.ticket_events TO fn_services_safeguarding;
GRANT INSERT (tenant_id, officer_person_id, alternate_person_id, designated_by)
  ON services.safeguarding_designations TO fn_services_safeguarding;
GRANT INSERT (tenant_id, ticket_tenant_id, ticket_id, recipient_person_id)
  ON services.case_alerts TO fn_services_safeguarding;
GRANT INSERT (tenant_id, ticket_id, kind, subject_person_id, author_person_id, reporter_index,
              reporter_index_key_version, reporter_enc, body_enc)
  ON sensitive.case_notes TO fn_services_safeguarding;
GRANT INSERT (tenant_id, ticket_id, person_id, grant_kind, granted_by, reason_code)
  ON sensitive.case_access TO fn_services_safeguarding;
GRANT UPDATE (ended_at, ended_by, end_reason) ON sensitive.case_access
  TO fn_services_safeguarding;

-- The alert event, on the HQ tenant only (D13; the D9 exception above).
GRANT INSERT (tenant_id, actor_type, actor_id, event_type, schema_version, aggregate_type,
              aggregate_id, payload, correlation_id)
  ON core.outbox TO fn_services_safeguarding;
CREATE POLICY outbox_insert_safeguarding ON core.outbox FOR INSERT TO fn_services_safeguarding
  WITH CHECK (tenant_id = app.hq_tenant_id()
              AND aggregate_type = 'services.case_alert'
              AND event_type = 'services.safeguarding_case.assigned');

-- Its audit events, on the HQ stream only (codes and IDs, D12).
GRANT INSERT (tenant_id, occurred_at, schema_version, category, action, outcome, reason_code,
              severity, actor_type, actor_id, actor_session_id, auth_method, mfa_level,
              role_grant_id, on_behalf_of_actor_id, agent_config_version_id, agent_run_id,
              target_type, target_id, target_tenant_id, acting_scope_tenant_id, request_id,
              correlation_id, route, context_key_id, src_ip_enc, user_agent_enc,
              subject_person_id, details_dek_id, details)
  ON audit.events TO fn_services_safeguarding;
CREATE POLICY events_insert_safeguarding ON audit.events FOR INSERT TO fn_services_safeguarding
  WITH CHECK (tenant_id = app.hq_tenant_id()
              AND ((category = 'admin'
                    AND action IN ('services.safeguarding_case.reported',
                                   'services.safeguarding_case.unassigned',
                                   'services.safeguarding_case.access_granted',
                                   'services.safeguarding_case.access_ended',
                                   'services.safeguarding_case.assignment_refused',
                                   'services.safeguarding_case.note_added',
                                   'services.safeguarding_case.closed',
                                   'services.safeguarding.designated'))
                   OR (category = 'data_access'
                       AND action IN ('services.safeguarding_case.listed',
                                   'services.safeguarding_case.eligible_officers_read',
                                      'services.safeguarding_case.read',
                                      'services.safeguarding_report.read'))
                   OR (category = 'admin'
                       AND action = 'services.safeguarding_report.over_limit')));

-- Privileges first: the ACL moves with the ownership.
REVOKE ALL ON FUNCTION services.guard_ticket_delete(), services.guard_case_record_delete(),
  services.assigned_case(uuid),
  services.report_safeguarding_concern(uuid, text, uuid, bytea, integer, bytea, bytea, uuid,
                                       uuid),
  services.own_safeguarding_report(uuid, uuid, bytea, uuid),
  services.officer_safeguarding_cases(integer, uuid, uuid),
  services.officer_safeguarding_case(uuid, uuid),
  services.officer_case_key(uuid),
  services.add_safeguarding_note(uuid, bytea, uuid),
  services.close_safeguarding_case(uuid, text, integer, uuid),
  services.lead_safeguarding_cases(integer, uuid, uuid),
  services.grant_safeguarding_case(uuid, uuid, text, bytea, integer, uuid),
  services.designate_safeguarding_officers(uuid, uuid, uuid),
  services.current_safeguarding_designation(),
  services.safeguarding_case_alert(uuid),
  services.safeguarding_report_allowed(uuid, bytea, uuid, text, uuid),
  services.my_report_tenant(),
  services.my_report_key_tenant(text),
  services.my_own_report(uuid, bytea, uuid),
  services.case_officer_candidates(uuid),
  services.eligible_case_officers(uuid, uuid[], bytea[], integer, uuid),
  services.record_refused_assignment(uuid, uuid)
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION
  services.report_safeguarding_concern(uuid, text, uuid, bytea, integer, bytea, bytea, uuid,
                                       uuid),
  services.own_safeguarding_report(uuid, uuid, bytea, uuid),
  services.safeguarding_report_allowed(uuid, bytea, uuid, text, uuid),
  services.my_report_tenant(),
  services.my_report_key_tenant(text),
  services.my_own_report(uuid, bytea, uuid),
  services.officer_safeguarding_cases(integer, uuid, uuid),
  services.officer_safeguarding_case(uuid, uuid),
  services.officer_case_key(uuid),
  services.add_safeguarding_note(uuid, bytea, uuid),
  services.close_safeguarding_case(uuid, text, integer, uuid),
  services.lead_safeguarding_cases(integer, uuid, uuid),
  services.grant_safeguarding_case(uuid, uuid, text, bytea, integer, uuid),
  services.case_officer_candidates(uuid),
  services.eligible_case_officers(uuid, uuid[], bytea[], integer, uuid),
  services.record_refused_assignment(uuid, uuid),
  services.designate_safeguarding_officers(uuid, uuid, uuid),
  services.current_safeguarding_designation()
  TO app_api;
GRANT EXECUTE ON FUNCTION services.safeguarding_case_alert(uuid) TO app_worker;

-- ALTER ... OWNER TO needs CREATE on the schema for the new owner; granted
-- only for the hand-over and revoked right after.
GRANT CREATE ON SCHEMA services TO fn_services_safeguarding;
ALTER FUNCTION services.guard_ticket_delete() OWNER TO fn_services_safeguarding;
ALTER FUNCTION services.guard_case_record_delete() OWNER TO fn_services_safeguarding;
ALTER FUNCTION services.audit_safeguarding(text, text, text, text, text, uuid, text, uuid, uuid,
                                           uuid) OWNER TO fn_services_safeguarding;
ALTER FUNCTION services.assert_safeguarding_caller(uuid, text) OWNER TO fn_services_safeguarding;
ALTER FUNCTION services.audit_reporter_event(text, text, text, text, uuid, uuid, uuid, bytea, uuid)
  OWNER TO fn_services_safeguarding;
ALTER FUNCTION services.recent_report_attempts(uuid, bytea) OWNER TO fn_services_safeguarding;
ALTER FUNCTION services.lead_case(uuid) OWNER TO fn_services_safeguarding;
ALTER FUNCTION services.applicant_report_tenant() OWNER TO fn_services_safeguarding;
ALTER FUNCTION services.my_report_tenant() OWNER TO fn_services_safeguarding;
ALTER FUNCTION services.my_report_key_tenant(text) OWNER TO fn_services_safeguarding;
ALTER FUNCTION services.my_own_report(uuid, bytea, uuid) OWNER TO fn_services_safeguarding;
ALTER FUNCTION services.officer_eligible(services.tickets, uuid, bytea, integer)
  OWNER TO fn_services_safeguarding;
ALTER FUNCTION services.case_officer_candidates(uuid) OWNER TO fn_services_safeguarding;
ALTER FUNCTION services.eligible_case_officers(uuid, uuid[], bytea[], integer, uuid)
  OWNER TO fn_services_safeguarding;
ALTER FUNCTION services.record_refused_assignment(uuid, uuid) OWNER TO fn_services_safeguarding;
ALTER FUNCTION services.safeguarding_report_allowed(uuid, bytea, uuid, text, uuid)
  OWNER TO fn_services_safeguarding;
ALTER FUNCTION services.grant_case_access(uuid, uuid, uuid, text, text, boolean, uuid)
  OWNER TO fn_services_safeguarding;
ALTER FUNCTION services.assigned_case(uuid) OWNER TO fn_services_safeguarding;
ALTER FUNCTION services.report_safeguarding_concern(uuid, text, uuid, bytea, integer, bytea,
                                                    bytea, uuid, uuid)
  OWNER TO fn_services_safeguarding;
ALTER FUNCTION services.own_safeguarding_report(uuid, uuid, bytea, uuid)
  OWNER TO fn_services_safeguarding;
ALTER FUNCTION services.officer_safeguarding_cases(integer, uuid, uuid)
  OWNER TO fn_services_safeguarding;
ALTER FUNCTION services.officer_safeguarding_case(uuid, uuid) OWNER TO fn_services_safeguarding;
ALTER FUNCTION services.officer_case_key(uuid) OWNER TO fn_services_safeguarding;
ALTER FUNCTION services.add_safeguarding_note(uuid, bytea, uuid)
  OWNER TO fn_services_safeguarding;
ALTER FUNCTION services.close_safeguarding_case(uuid, text, integer, uuid)
  OWNER TO fn_services_safeguarding;
ALTER FUNCTION services.lead_safeguarding_cases(integer, uuid, uuid)
  OWNER TO fn_services_safeguarding;
ALTER FUNCTION services.grant_safeguarding_case(uuid, uuid, text, bytea, integer, uuid)
  OWNER TO fn_services_safeguarding;
ALTER FUNCTION services.designate_safeguarding_officers(uuid, uuid, uuid)
  OWNER TO fn_services_safeguarding;
ALTER FUNCTION services.current_safeguarding_designation() OWNER TO fn_services_safeguarding;
ALTER FUNCTION services.safeguarding_case_alert(uuid) OWNER TO fn_services_safeguarding;
REVOKE CREATE ON SCHEMA services FROM fn_services_safeguarding;
