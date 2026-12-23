-- The helpdesk: tickets, accessibility requests, complaints, appeals and
-- counselling referrals (Milestone 1 task 55; SRS CMS-SVC-02 "Provide
-- helpdesk tickets, accessibility requests, complaints and counseling
-- referrals. Route sensitive case to authorized specialist", NFR-06
-- "accessible alternative to every required activity", OPS-09 "ticketing ...
-- service-level timers; route critical cases to HQ", REG-06 "accessible
-- complaints/appeals for each franchise"; database design D8, D9, D12, D13,
-- D15, D16; data model 2.14; decision log 2026-12-26).
--
-- The helpdesk EXTENDS services.tickets of task 45 with five new kinds
-- (`support`, `accessibility`, `complaint`, `appeal`, `counselling_referral`)
-- and the columns they need. The safeguarding rows and their protections
-- stay exactly as task 45 built them: each kind has its own NOLOGIN owner
-- (fn_services_safeguarding, fn_services_helpdesk) whose policies see only
-- its own kinds, so neither path can read, write or route the other's cases;
-- safeguarding cases never appear in a helpdesk queue.
--
-- Who works a ticket (need to know, CMS-SVC-02):
--   - a non-sensitive ticket: the support agents of its handling tenant
--     (`services.ticket.manage`): the franchise's `support_agent` for the
--     tickets of its own staff, centres and applicants, or the HQ support
--     agent for the tickets routed to HQ;
--   - a sensitive case (every accessibility request and counselling
--     referral, and any ticket its requester or an agent marks sensitive):
--     only the HQ support specialist the server routes it to, through a
--     current sensitive.case_access row (the task 45 rules: written only by
--     the automatic routing or by the specialist who holds the case and hands
--     it over; never to oneself; a grant only ever ends);
--   - a complaint about the requester's own franchise, and every appeal of a
--     complaint outcome, is raised on the HQ tenant and handled at HQ: the
--     franchise never sees that it exists, let alone who made it (REG-06);
--   - a critical ticket goes to HQ at once (OPS-09); agents refer tickets
--     between their franchise and HQ, and to a specialist (never back).
-- Nobody works their own ticket, and whoever closed a complaint never
-- handles its appeal.
--
-- Tables (all written only by fn_services_helpdesk's definers; no login
-- role has a grant on any of them):
--   services.tickets           (T) the ticket; new nullable columns, set for
--                              every helpdesk kind and never for safeguarding.
--   services.helpdesk_events   (T, append-only) the ticket's history; IDs and
--                              codes only.
--   services.helpdesk_activity (T on HQ, append-only) each person's new
--                              tickets and messages, for the per-person
--                              limits and the requester's own list.
--   sensitive.ticket_messages  (T, append-only) the description and every
--                              reply, envelopes under the ticket's own key
--                              (tickets.dek_id), so a dump reveals nothing.
--   sensitive.case_access      task 45's table: the specialists' grants.
--
-- Every read and write is a definer that writes its audit event on the HQ
-- stream (D15), with codes and IDs only, so a franchise's stream never shows
-- a complaint about it or a sensitive case. Limits: at most 10 new tickets
-- per person in 24 hours and 30 messages per person an hour across all
-- tenants (advisory key 50; counted in services.helpdesk_activity on HQ),
-- 200 messages per ticket, 4000 characters per
-- text (the contract) and a 20 KiB envelope cap here.
--
-- Pre-deploy: the new kinds, statuses, outcomes and access reasons are added
-- as wider CHECKs NOT VALID; the narrower task 45 checks are dropped and the
-- wider ones validated in 20261226200500 (post-deploy, D20).
--
-- Squawk: row versions are small bounded integers, not keys.
-- squawk-ignore-file prefer-bigint-over-int
--
-- migration-safety: allow AUDIT_SCHEMA, GRANT, SECURITY_DEFINER, OWNER_TO -- reason: definers owned by the NOLOGIN fn_services_helpdesk (D3, D15), executable only by app_api and app_worker as FUNCTION_GRANTS lists; exact grants of the RLS manifest entries; one audit insert policy limited to the HQ stream and the helpdesk actions (codes and IDs only, D12)

-- ---------------------------------------------------------------------------
-- 1. services.tickets: the helpdesk columns and the wider checks
-- ---------------------------------------------------------------------------

ALTER TABLE services.tickets
  -- The requester (a helpdesk ticket only; a safeguarding reporter is never
  -- named in the row).
  ADD COLUMN person_id uuid,
  -- Whose support agents handle a non-sensitive ticket: the franchise of
  -- the ticket's tenant, or HQ. Referrals move it.
  ADD COLUMN handling_tenant_id uuid,
  -- A sensitive case: only the routed specialist reads it (case_access).
  ADD COLUMN sensitive boolean,
  -- What the ticket is about: a code of the kind's list, never free text.
  ADD COLUMN topic text,
  -- A complaint or appeal about this franchise (handled at HQ only).
  ADD COLUMN about_tenant_id uuid,
  -- An appeal's complaint (loose: it may sit on another tenant).
  ADD COLUMN related_tenant_id uuid,
  ADD COLUMN related_ticket_id uuid,
  -- The support agent working a non-sensitive ticket.
  ADD COLUMN assigned_to uuid,
  -- Service-level timers (OPS-09), set by the guard from kind and priority.
  ADD COLUMN first_response_due_at timestamptz,
  ADD COLUMN resolution_due_at timestamptz,
  ADD COLUMN first_responded_at timestamptz;
COMMENT ON COLUMN services.tickets.person_id IS 'class=confidential';
COMMENT ON COLUMN services.tickets.handling_tenant_id IS 'class=internal';
COMMENT ON COLUMN services.tickets.sensitive IS 'class=confidential';
COMMENT ON COLUMN services.tickets.topic IS 'class=confidential';
COMMENT ON COLUMN services.tickets.about_tenant_id IS 'class=confidential';
COMMENT ON COLUMN services.tickets.related_tenant_id IS 'class=internal';
COMMENT ON COLUMN services.tickets.related_ticket_id IS 'class=internal';
COMMENT ON COLUMN services.tickets.assigned_to IS 'class=internal';
COMMENT ON COLUMN services.tickets.first_response_due_at IS 'class=internal';
COMMENT ON COLUMN services.tickets.resolution_due_at IS 'class=internal';
COMMENT ON COLUMN services.tickets.first_responded_at IS 'class=internal';
COMMENT ON TABLE services.tickets IS
  'Service tickets: safeguarding cases (task 45, fn_services_safeguarding) and the helpdesk kinds (task 55, fn_services_helpdesk); content in sensitive.';

-- The wider checks; the task 45 checks they contain go in 20261226200500.
ALTER TABLE services.tickets
  ADD CONSTRAINT tickets_kind_known_v2 CHECK (
    kind IN ('safeguarding', 'support', 'accessibility', 'complaint', 'appeal',
             'counselling_referral')) NOT VALID;
ALTER TABLE services.tickets
  ADD CONSTRAINT tickets_priority_known_v2 CHECK (
    priority IN ('critical', 'high', 'standard')
    AND (kind <> 'safeguarding' OR priority IN ('high', 'standard'))) NOT VALID;
ALTER TABLE services.tickets
  ADD CONSTRAINT tickets_status_known_v2 CHECK (
    status IN ('open', 'in_progress', 'closed')
    AND (kind <> 'safeguarding' OR status IN ('open', 'closed'))) NOT VALID;
ALTER TABLE services.tickets
  ADD CONSTRAINT tickets_outcome_known_v2 CHECK (
    outcome IS NULL
    OR (kind = 'safeguarding'
        AND outcome IN ('referred_to_authorities', 'support_provided', 'no_further_action',
                        'not_substantiated'))
    OR (kind = 'support' AND outcome IN ('resolved', 'not_resolved', 'withdrawn'))
    OR (kind IN ('complaint', 'appeal')
        AND outcome IN ('upheld', 'partly_upheld', 'not_upheld', 'withdrawn'))
    OR (kind = 'accessibility'
        AND outcome IN ('accommodation_agreed', 'accommodation_declined', 'withdrawn'))
    OR (kind = 'counselling_referral'
        AND outcome IN ('referred_to_counselling', 'referred_externally', 'support_provided',
                        'withdrawn'))) NOT VALID;
ALTER TABLE services.tickets
  ADD CONSTRAINT tickets_closed_v2 CHECK (
    (status IN ('open', 'in_progress') AND outcome IS NULL AND closed_by IS NULL
     AND closed_at IS NULL)
    OR (status = 'closed' AND outcome IS NOT NULL AND closed_by IS NOT NULL
        AND closed_at IS NOT NULL)) NOT VALID;
-- A safeguarding case has none of the helpdesk columns; a helpdesk ticket
-- has every one it needs (all task 45 rows are safeguarding rows with the
-- new columns NULL, so the validation finds nothing to refuse).
ALTER TABLE services.tickets
  ADD CONSTRAINT tickets_helpdesk_shape CHECK (
    (kind = 'safeguarding'
     AND person_id IS NULL AND handling_tenant_id IS NULL AND sensitive IS NULL
     AND topic IS NULL AND about_tenant_id IS NULL AND related_tenant_id IS NULL
     AND related_ticket_id IS NULL AND assigned_to IS NULL AND first_response_due_at IS NULL
     AND resolution_due_at IS NULL AND first_responded_at IS NULL)
    OR (kind <> 'safeguarding'
        AND person_id IS NOT NULL AND handling_tenant_id IS NOT NULL AND sensitive IS NOT NULL
        AND topic ~ '^[a-z][a-z0-9_]{0,63}$'
        AND first_response_due_at IS NOT NULL AND resolution_due_at IS NOT NULL
        AND over_limit = false
        -- Accessibility requests and counselling referrals are always
        -- sensitive (D15: accommodations and counselling).
        AND (kind NOT IN ('accessibility', 'counselling_referral') OR sensitive)
        -- A sensitive case is never on an agent's desk.
        AND (NOT sensitive OR assigned_to IS NULL)
        AND (assigned_to IS NULL OR assigned_to <> person_id)
        AND ((kind = 'appeal') = (related_ticket_id IS NOT NULL))
        AND ((related_ticket_id IS NULL) = (related_tenant_id IS NULL))
        -- Complaints about a franchise and appeals are HQ's alone (REG-06).
        AND (about_tenant_id IS NULL OR kind IN ('complaint', 'appeal'))
        AND (kind <> 'appeal' OR tenant_id = app.hq_tenant_id())
        AND (about_tenant_id IS NULL
             OR (tenant_id = app.hq_tenant_id() AND handling_tenant_id = app.hq_tenant_id())))
  ) NOT VALID;

-- The task 45 guard, unchanged for safeguarding: it now leaves the helpdesk
-- kinds to their own guard below. Kind changes stay refused both ways (a
-- safeguarding row runs the full old check; a helpdesk row becoming
-- safeguarding does too, and the helpdesk guard refuses any kind change).
CREATE OR REPLACE FUNCTION services.guard_ticket_change() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF NEW.kind <> 'safeguarding' AND (TG_OP = 'INSERT' OR OLD.kind <> 'safeguarding') THEN
    RETURN NEW;
  END IF;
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
  'A safeguarding case is born open and closes once, by the signed-in caller (task 45, D8); helpdesk kinds go to services.guard_helpdesk_ticket_change().';

-- The service-level timers of a kind and priority (OPS-09; the SRS leaves
-- the targets to the owner, so these defaults are recorded in the decision
-- log 2026-12-26): first response and resolution.
CREATE FUNCTION services.helpdesk_sla(p_kind text, p_priority text,
                                      OUT first_response interval, OUT resolution interval)
  LANGUAGE sql
  IMMUTABLE
  SET search_path = pg_catalog, pg_temp
  RETURN ROW(
    CASE p_priority WHEN 'critical' THEN interval '1 hour' WHEN 'high' THEN interval '4 hours'
                    ELSE interval '24 hours' END,
    CASE WHEN p_priority = 'critical' THEN interval '1 day'
         WHEN p_kind IN ('complaint', 'appeal') AND p_priority = 'high' THEN interval '10 days'
         WHEN p_kind IN ('complaint', 'appeal') THEN interval '20 days'
         WHEN p_priority = 'high' THEN interval '5 days'
         ELSE interval '10 days' END);
COMMENT ON FUNCTION services.helpdesk_sla(text, text) IS
  'First-response and resolution targets of a helpdesk kind and priority (task 55, OPS-09).';
REVOKE ALL ON FUNCTION services.helpdesk_sla(text, text) FROM PUBLIC;

-- The topic codes of each kind (the contract holds the same lists).
CREATE FUNCTION services.helpdesk_topic_valid(p_kind text, p_topic text)
  RETURNS boolean
  LANGUAGE sql
  IMMUTABLE
  SET search_path = pg_catalog, pg_temp
  RETURN CASE p_kind
    WHEN 'support' THEN p_topic IN ('account_access', 'application', 'fees_and_payments',
                                    'technical', 'learning', 'other')
    WHEN 'accessibility' THEN p_topic IN ('application_process', 'learning_materials',
                                          'assessment_arrangements', 'assistive_technology',
                                          'physical_access', 'other')
    WHEN 'complaint' THEN p_topic IN ('service', 'staff_conduct', 'teaching',
                                      'fees_and_refunds', 'discrimination', 'other')
    WHEN 'appeal' THEN p_topic IN ('complaint_outcome')
    WHEN 'counselling_referral' THEN p_topic IN ('wellbeing', 'academic_stress', 'personal',
                                                 'other')
    ELSE false
  END;
COMMENT ON FUNCTION services.helpdesk_topic_valid(text, text) IS
  'Whether a topic code belongs to a helpdesk kind (task 55).';
REVOKE ALL ON FUNCTION services.helpdesk_topic_valid(text, text) FROM PUBLIC;

-- The helpdesk guard (every writer): a ticket is born open with its timers
-- set by the server; afterwards only the handling steps change it, each
-- stepping the row version: open -> in_progress -> closed (once, by the
-- signed-in caller), a referral between the franchise and HQ while not
-- sensitive, sensitive only ever becoming true, an assignment only while not
-- sensitive, the first response once. What was raised never changes.
CREATE FUNCTION services.guard_helpdesk_ticket_change() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_sla record;
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.kind IS DISTINCT FROM OLD.kind THEN
    RAISE EXCEPTION 'services.ticket_transition_invalid: a ticket keeps its kind'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.kind = 'safeguarding' THEN
    RETURN NEW;
  END IF;
  IF NOT services.helpdesk_topic_valid(NEW.kind, NEW.topic) THEN
    RAISE EXCEPTION 'services.ticket_invalid: unknown topic for the kind'
      USING ERRCODE = 'check_violation';
  END IF;
  -- The handling tenant is HQ or the franchise of the ticket's tenant.
  IF NEW.handling_tenant_id IS DISTINCT FROM app.hq_tenant_id()
     AND NEW.handling_tenant_id IS DISTINCT FROM core.ticket_handling_tenant(NEW.tenant_id) THEN
    RAISE EXCEPTION 'services.ticket_invalid: the handling tenant is HQ or the ticket''s franchise'
      USING ERRCODE = 'check_violation';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'open' OR NEW.row_version <> 1 OR NEW.assigned_to IS NOT NULL
       OR NEW.first_responded_at IS NOT NULL OR NEW.outcome IS NOT NULL
       OR NEW.closed_by IS NOT NULL OR NEW.closed_at IS NOT NULL THEN
      RAISE EXCEPTION 'services.ticket_transition_invalid: a ticket starts open'
        USING ERRCODE = 'check_violation';
    END IF;
    IF app.person_id() IS NULL OR NEW.person_id IS DISTINCT FROM app.person_id() THEN
      RAISE EXCEPTION 'services.permission_denied: the requester is the signed-in caller'
        USING ERRCODE = '42501';
    END IF;
    SELECT s.first_response, s.resolution INTO v_sla
      FROM services.helpdesk_sla(NEW.kind, NEW.priority) s;
    NEW.created_at := pg_catalog.now();
    NEW.updated_at := NEW.created_at;
    NEW.first_response_due_at := NEW.created_at + v_sla.first_response;
    NEW.resolution_due_at := NEW.created_at + v_sla.resolution;
    RETURN NEW;
  END IF;
  IF OLD.status = 'closed' THEN
    RAISE EXCEPTION 'services.ticket_closed: the ticket is closed'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.priority IS DISTINCT FROM OLD.priority OR NEW.dek_id IS DISTINCT FROM OLD.dek_id
     OR NEW.person_id IS DISTINCT FROM OLD.person_id OR NEW.topic IS DISTINCT FROM OLD.topic
     OR NEW.about_tenant_id IS DISTINCT FROM OLD.about_tenant_id
     OR NEW.related_tenant_id IS DISTINCT FROM OLD.related_tenant_id
     OR NEW.related_ticket_id IS DISTINCT FROM OLD.related_ticket_id
     OR NEW.over_limit IS DISTINCT FROM OLD.over_limit
     OR NEW.created_at IS DISTINCT FROM OLD.created_at
     OR NEW.first_response_due_at IS DISTINCT FROM OLD.first_response_due_at
     OR NEW.resolution_due_at IS DISTINCT FROM OLD.resolution_due_at THEN
    RAISE EXCEPTION 'services.ticket_transition_invalid: a ticket keeps what was raised'
      USING ERRCODE = 'check_violation';
  END IF;
  IF app.person_id() IS NULL THEN
    -- Only the worker's routing of a waiting sensitive case runs without a
    -- person, and it changes nothing on the ticket.
    RAISE EXCEPTION 'services.permission_denied: a person changes a ticket'
      USING ERRCODE = '42501';
  END IF;
  IF NEW.row_version <> OLD.row_version + 1 THEN
    RAISE EXCEPTION 'services.ticket_transition_invalid: the row version steps by one'
      USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.sensitive AND NOT NEW.sensitive THEN
    RAISE EXCEPTION 'services.ticket_transition_invalid: a sensitive case stays sensitive'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.handling_tenant_id IS DISTINCT FROM OLD.handling_tenant_id AND OLD.sensitive THEN
    RAISE EXCEPTION 'services.ticket_transition_invalid: a sensitive case is not referred'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NOT (NEW.status = OLD.status
          OR (OLD.status = 'open' AND NEW.status IN ('in_progress', 'closed'))
          OR (OLD.status = 'in_progress' AND NEW.status = 'closed')) THEN
    RAISE EXCEPTION 'services.ticket_transition_invalid: open, in progress, closed'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.status = 'closed' THEN
    IF NEW.closed_by IS DISTINCT FROM app.person_id() THEN
      RAISE EXCEPTION 'services.permission_denied: the closer is the signed-in caller'
        USING ERRCODE = '42501';
    END IF;
    NEW.closed_at := pg_catalog.now();
  ELSIF NEW.closed_by IS NOT NULL OR NEW.outcome IS NOT NULL THEN
    RAISE EXCEPTION 'services.ticket_transition_invalid: only a closing sets the outcome'
      USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.first_responded_at IS NOT NULL
     AND NEW.first_responded_at IS DISTINCT FROM OLD.first_responded_at THEN
    RAISE EXCEPTION 'services.ticket_transition_invalid: the first response is recorded once'
      USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.first_responded_at IS NULL AND NEW.first_responded_at IS NOT NULL THEN
    NEW.first_responded_at := pg_catalog.now();
  END IF;
  NEW.updated_at := pg_catalog.now();
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION services.guard_helpdesk_ticket_change() IS
  'The helpdesk ticket steps (task 55, D8): born open with server timers; open, in progress, closed once; sensitive stays sensitive.';
REVOKE ALL ON FUNCTION services.guard_helpdesk_ticket_change() FROM PUBLIC;
CREATE TRIGGER guard_helpdesk_change BEFORE INSERT OR UPDATE ON services.tickets
  FOR EACH ROW EXECUTE FUNCTION services.guard_helpdesk_ticket_change();

-- The helpdesk's own policies: its kinds only, never a safeguarding case.
CREATE POLICY helpdesk_select ON services.tickets FOR SELECT TO fn_services_helpdesk
  USING (kind IN ('support', 'accessibility', 'complaint', 'appeal', 'counselling_referral'));
CREATE POLICY helpdesk_insert ON services.tickets FOR INSERT TO fn_services_helpdesk
  WITH CHECK (kind IN ('support', 'accessibility', 'complaint', 'appeal',
                       'counselling_referral'));
CREATE POLICY helpdesk_update ON services.tickets FOR UPDATE TO fn_services_helpdesk
  USING (kind IN ('support', 'accessibility', 'complaint', 'appeal', 'counselling_referral'))
  WITH CHECK (kind IN ('support', 'accessibility', 'complaint', 'appeal',
                       'counselling_referral'));

-- ---------------------------------------------------------------------------
-- 2. The ticket history (append-only)
-- ---------------------------------------------------------------------------

CREATE TABLE services.helpdesk_events (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT app.uuidv7(),
  ticket_id uuid NOT NULL,
  event text NOT NULL,
  -- `person` (named) or `system` (the automatic routing).
  actor_type text NOT NULL,
  actor_id uuid,
  -- The agent or specialist an event names (assigned, routed, handed_over,
  -- access_ended).
  person_id uuid,
  -- A code: the referral's destination, the outcome, the routing reason.
  reason_code text,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, ticket_id) REFERENCES services.tickets (tenant_id, id),
  CONSTRAINT helpdesk_events_event_known CHECK (
    event IN ('opened', 'message_added', 'assigned', 'unassigned', 'referred', 'escalated',
              'routed', 'routing_waiting', 'handed_over', 'access_ended', 'closed')),
  CONSTRAINT helpdesk_events_actor CHECK (
    (actor_type = 'system' AND actor_id IS NULL)
    OR (actor_type = 'person' AND actor_id IS NOT NULL)),
  CONSTRAINT helpdesk_events_person CHECK (
    (event IN ('assigned', 'routed', 'handed_over', 'access_ended')) = (person_id IS NOT NULL)),
  CONSTRAINT helpdesk_events_reason_code_format CHECK (reason_code ~ '^[a-z][a-z0-9_]{0,63}$')
);
COMMENT ON TABLE services.helpdesk_events IS
  'Append-only history of each helpdesk ticket (task 55, D8): IDs and codes only.';
COMMENT ON COLUMN services.helpdesk_events.tenant_id IS 'class=internal';
COMMENT ON COLUMN services.helpdesk_events.id IS 'class=internal';
COMMENT ON COLUMN services.helpdesk_events.ticket_id IS 'class=internal';
COMMENT ON COLUMN services.helpdesk_events.event IS 'class=internal';
COMMENT ON COLUMN services.helpdesk_events.actor_type IS 'class=internal';
COMMENT ON COLUMN services.helpdesk_events.actor_id IS 'class=internal';
COMMENT ON COLUMN services.helpdesk_events.person_id IS 'class=internal';
COMMENT ON COLUMN services.helpdesk_events.reason_code IS 'class=internal';
COMMENT ON COLUMN services.helpdesk_events.created_at IS 'class=internal';
CREATE INDEX helpdesk_events_ticket_idx
  ON services.helpdesk_events (tenant_id, ticket_id, created_at);
CREATE TRIGGER append_only_row BEFORE UPDATE OR DELETE ON services.helpdesk_events
  FOR EACH ROW EXECUTE FUNCTION app.refuse_append_only_change();
CREATE TRIGGER append_only_truncate BEFORE TRUNCATE ON services.helpdesk_events
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();
ALTER TABLE services.helpdesk_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE services.helpdesk_events FORCE ROW LEVEL SECURITY;
CREATE POLICY helpdesk_select ON services.helpdesk_events FOR SELECT TO fn_services_helpdesk
  USING (true);
CREATE POLICY helpdesk_insert ON services.helpdesk_events FOR INSERT TO fn_services_helpdesk
  WITH CHECK (true);

-- ---------------------------------------------------------------------------
-- 3. sensitive.ticket_messages (append-only envelopes)
-- ---------------------------------------------------------------------------

CREATE TABLE sensitive.ticket_messages (
  -- The ticket's tenant (services.tickets, loose reference: another schema).
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT app.uuidv7(),
  ticket_id uuid NOT NULL,
  author_person_id uuid NOT NULL,
  -- `requester` (the ticket's own person) or `staff` (an agent or the
  -- specialist); the requester never sees which member of staff wrote.
  author_role text NOT NULL,
  -- The text, an envelope under the ticket key (dek:<tickets.dek_id>).
  body_enc bytea NOT NULL,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (tenant_id, id),
  CONSTRAINT ticket_messages_role_known CHECK (author_role IN ('requester', 'staff')),
  -- Envelopes only (the key store's IVE1 format), with a size cap: a text is
  -- at most 4000 characters (the contract), 16 KiB of UTF-8.
  CONSTRAINT ticket_messages_body_envelope CHECK (
    pg_catalog.substr(body_enc, 1, 4) = '\x49564501'::bytea
    AND pg_catalog.length(body_enc) BETWEEN 32 AND 20480)
);
COMMENT ON TABLE sensitive.ticket_messages IS
  'Helpdesk ticket descriptions and replies (task 55, D15): envelopes under the ticket key; owned by services; reached only through its audited definers.';
COMMENT ON COLUMN sensitive.ticket_messages.tenant_id IS 'class=internal';
COMMENT ON COLUMN sensitive.ticket_messages.id IS 'class=internal';
COMMENT ON COLUMN sensitive.ticket_messages.ticket_id IS 'class=internal';
COMMENT ON COLUMN sensitive.ticket_messages.author_person_id IS 'class=internal';
COMMENT ON COLUMN sensitive.ticket_messages.author_role IS 'class=internal';
COMMENT ON COLUMN sensitive.ticket_messages.body_enc IS 'class=sensitive';
COMMENT ON COLUMN sensitive.ticket_messages.created_at IS 'class=internal';
CREATE INDEX ticket_messages_ticket_idx
  ON sensitive.ticket_messages (tenant_id, ticket_id, created_at);
CREATE TRIGGER append_only_update BEFORE UPDATE ON sensitive.ticket_messages
  FOR EACH ROW EXECUTE FUNCTION app.refuse_append_only_change();
CREATE TRIGGER append_only_truncate BEFORE TRUNCATE ON sensitive.ticket_messages
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();
ALTER TABLE sensitive.ticket_messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE sensitive.ticket_messages FORCE ROW LEVEL SECURITY;
CREATE POLICY helpdesk_select ON sensitive.ticket_messages FOR SELECT TO fn_services_helpdesk
  USING (true);
-- Only on a helpdesk ticket (the subquery runs under the helpdesk policies).
CREATE POLICY helpdesk_insert ON sensitive.ticket_messages FOR INSERT TO fn_services_helpdesk
  WITH CHECK (EXISTS (SELECT 1 FROM services.tickets t
                       WHERE t.tenant_id = ticket_messages.tenant_id
                         AND t.id = ticket_messages.ticket_id));

-- ---------------------------------------------------------------------------
-- 3b. Each person's helpdesk activity (T on HQ, append-only)
-- ---------------------------------------------------------------------------

-- One row per new-ticket attempt that passed the pre-check (so a burst of
-- parallel requests cannot make more data keys than the attempts allow),
-- per ticket a person opens and per message they write, on the HQ
-- tenant whatever the ticket's tenant: the per-person limits count it
-- across tenants, and a requester's own tickets are found through it, by an
-- index that leads with the tenant like every other (D3). IDs only.
CREATE TABLE services.helpdesk_activity (
  -- Always the HQ tenant.
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT app.uuidv7(),
  person_id uuid NOT NULL,
  activity text NOT NULL,
  -- The ticket; none on an attempt.
  ticket_tenant_id uuid,
  ticket_id uuid,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (tenant_id, id),
  CONSTRAINT helpdesk_activity_hq_only CHECK (tenant_id = app.hq_tenant_id()),
  CONSTRAINT helpdesk_activity_known CHECK (activity IN ('attempt', 'ticket', 'message')),
  CONSTRAINT helpdesk_activity_ticket CHECK (
    (activity = 'attempt') = (ticket_tenant_id IS NULL)
    AND (ticket_tenant_id IS NULL) = (ticket_id IS NULL))
);
COMMENT ON TABLE services.helpdesk_activity IS
  'Each person''s new tickets and messages on the HQ tenant (task 55): the per-person limits and the requester''s own list; IDs only; no purge yet.';
COMMENT ON COLUMN services.helpdesk_activity.tenant_id IS 'class=internal';
COMMENT ON COLUMN services.helpdesk_activity.id IS 'class=internal';
COMMENT ON COLUMN services.helpdesk_activity.person_id IS 'class=internal';
COMMENT ON COLUMN services.helpdesk_activity.activity IS 'class=internal';
COMMENT ON COLUMN services.helpdesk_activity.ticket_tenant_id IS 'class=internal';
COMMENT ON COLUMN services.helpdesk_activity.ticket_id IS 'class=internal';
COMMENT ON COLUMN services.helpdesk_activity.created_at IS 'class=internal';
-- The limits: a person's activity of one kind in a time window.
CREATE INDEX helpdesk_activity_window_idx
  ON services.helpdesk_activity (tenant_id, person_id, activity, created_at);
-- A requester's own tickets, newest first (ticket ids are UUIDv7).
CREATE UNIQUE INDEX helpdesk_activity_own_ticket
  ON services.helpdesk_activity (tenant_id, person_id, ticket_id) WHERE activity = 'ticket';
CREATE TRIGGER append_only_row BEFORE UPDATE OR DELETE ON services.helpdesk_activity
  FOR EACH ROW EXECUTE FUNCTION app.refuse_append_only_change();
CREATE TRIGGER append_only_truncate BEFORE TRUNCATE ON services.helpdesk_activity
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();
ALTER TABLE services.helpdesk_activity ENABLE ROW LEVEL SECURITY;
ALTER TABLE services.helpdesk_activity FORCE ROW LEVEL SECURITY;
CREATE POLICY helpdesk_select ON services.helpdesk_activity FOR SELECT TO fn_services_helpdesk
  USING (true);
CREATE POLICY helpdesk_insert ON services.helpdesk_activity FOR INSERT TO fn_services_helpdesk
  WITH CHECK (tenant_id = app.hq_tenant_id() AND person_id = app.person_id());

-- ---------------------------------------------------------------------------
-- 4. sensitive.case_access for the specialists (the task 45 table)
-- ---------------------------------------------------------------------------

-- Two more reasons: the helpdesk's automatic routing and a specialist's
-- hand-over. The wider checks replace task 45's in 20261226200500.
ALTER TABLE sensitive.case_access
  ADD CONSTRAINT case_access_reason_known_v2 CHECK (
    reason_code IN ('designated_officer', 'designated_alternate', 'reassigned', 'additional',
                    'specialist_routing', 'handed_over')) NOT VALID;
ALTER TABLE sensitive.case_access
  ADD CONSTRAINT case_access_reason_kind_v2 CHECK (
    (grant_kind = 'automatic')
    = (reason_code IN ('designated_officer', 'designated_alternate', 'specialist_routing')))
  NOT VALID;

-- The helpdesk sees and writes only the access rows of helpdesk tickets:
-- the subqueries run under its own policies on services.tickets, which hold
-- no safeguarding case.
CREATE POLICY helpdesk_select ON sensitive.case_access FOR SELECT TO fn_services_helpdesk
  USING (EXISTS (SELECT 1 FROM services.tickets t
                  WHERE t.tenant_id = case_access.tenant_id AND t.id = case_access.ticket_id));
CREATE POLICY helpdesk_insert ON sensitive.case_access FOR INSERT TO fn_services_helpdesk
  WITH CHECK (reason_code IN ('specialist_routing', 'handed_over')
              AND EXISTS (SELECT 1 FROM services.tickets t
                           WHERE t.tenant_id = case_access.tenant_id
                             AND t.id = case_access.ticket_id));
CREATE POLICY helpdesk_update ON sensitive.case_access FOR UPDATE TO fn_services_helpdesk
  USING (ended_at IS NULL
         AND EXISTS (SELECT 1 FROM services.tickets t
                      WHERE t.tenant_id = case_access.tenant_id
                        AND t.id = case_access.ticket_id))
  WITH CHECK (EXISTS (SELECT 1 FROM services.tickets t
                       WHERE t.tenant_id = case_access.tenant_id
                         AND t.id = case_access.ticket_id));

-- ---------------------------------------------------------------------------
-- 5. Deletion guards (the helpdesk's half; task 45's stay for safeguarding)
-- ---------------------------------------------------------------------------

-- A helpdesk ticket is never deleted while open or under a legal hold of
-- its tenant, its requester or a franchise it concerns (SEC-08). A definer, so the check runs
-- whoever deletes; one code that never names a hold.
CREATE FUNCTION services.guard_helpdesk_ticket_delete() RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF OLD.kind = 'safeguarding' THEN
    RETURN OLD;
  END IF;
  -- A hold on the ticket's tenant or requester, and on the franchise it is
  -- about, the franchise that handles it or the tenant of an appeal's
  -- complaint: complaints about a franchise sit on HQ (REG-06).
  IF OLD.status <> 'closed'
     OR privacy.ticket_on_hold(OLD.tenant_id, OLD.person_id)
     OR (OLD.about_tenant_id IS NOT NULL AND privacy.ticket_on_hold(OLD.about_tenant_id, NULL))
     OR privacy.ticket_on_hold(OLD.handling_tenant_id, NULL)
     OR (OLD.related_tenant_id IS NOT NULL
         AND privacy.ticket_on_hold(OLD.related_tenant_id, NULL)) THEN
    RAISE EXCEPTION 'services.ticket_not_deletable: the ticket cannot be deleted now'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN OLD;
END
$fn$;
COMMENT ON FUNCTION services.guard_helpdesk_ticket_delete() IS
  'Refuses deleting a helpdesk ticket while it is open or under a legal hold (task 55, SEC-08).';
REVOKE ALL ON FUNCTION services.guard_helpdesk_ticket_delete() FROM PUBLIC;
CREATE TRIGGER guard_helpdesk_delete BEFORE DELETE ON services.tickets
  FOR EACH ROW EXECUTE FUNCTION services.guard_helpdesk_ticket_delete();

-- A helpdesk ticket's messages and access rows go only after the ticket.
-- task 45's guard on case_access cannot see helpdesk tickets (its owner's
-- policies hold safeguarding cases only), so the helpdesk adds its own.
CREATE FUNCTION services.guard_helpdesk_record_delete() RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF EXISTS (SELECT 1 FROM services.tickets t
              WHERE t.tenant_id = OLD.tenant_id AND t.id = OLD.ticket_id) THEN
    RAISE EXCEPTION 'services.ticket_not_deletable: a ticket record goes only after its ticket'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN OLD;
END
$fn$;
COMMENT ON FUNCTION services.guard_helpdesk_record_delete() IS
  'Refuses deleting a helpdesk message or access row while its ticket exists (task 55, SEC-08).';
REVOKE ALL ON FUNCTION services.guard_helpdesk_record_delete() FROM PUBLIC;
CREATE TRIGGER guard_delete BEFORE DELETE ON sensitive.ticket_messages
  FOR EACH ROW EXECUTE FUNCTION services.guard_helpdesk_record_delete();
CREATE TRIGGER guard_helpdesk_delete BEFORE DELETE ON sensitive.case_access
  FOR EACH ROW EXECUTE FUNCTION services.guard_helpdesk_record_delete();

-- ---------------------------------------------------------------------------
-- 6. Owner-only helpers (no EXECUTE for anyone: the definers call them)
-- ---------------------------------------------------------------------------

-- One audit event on the HQ stream (D12, D15): codes and IDs only.
CREATE FUNCTION services.audit_helpdesk(p_category text, p_action text, p_reason text,
                                        p_severity text, p_actor uuid, p_target uuid,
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
          p_severity, CASE WHEN p_actor IS NULL THEN 'system' ELSE 'person' END, p_actor,
          CASE WHEN p_target IS NULL THEN NULL ELSE 'services.ticket' END, p_target,
          p_target_tenant, p_correlation_id);
END
$fn$;
COMMENT ON FUNCTION services.audit_helpdesk(text, text, text, text, uuid, uuid, uuid, uuid) IS
  'Writes one helpdesk audit event on the HQ stream (task 55, D12, D15); its owner only.';
REVOKE ALL ON FUNCTION services.audit_helpdesk(text, text, text, text, uuid, uuid, uuid, uuid)
  FROM PUBLIC;

-- The per-person lock (advisory key 50): new tickets and messages of one
-- person are counted and recorded one at a time, so parallel requests never
-- pass a limit. Always taken before any ticket row lock.
CREATE FUNCTION services.helpdesk_lock_person(p_person_id uuid)
  RETURNS void
  LANGUAGE plpgsql
  VOLATILE
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  PERFORM pg_catalog.pg_advisory_xact_lock(73868550, pg_catalog.hashtext(p_person_id::text));
END
$fn$;
COMMENT ON FUNCTION services.helpdesk_lock_person(uuid) IS
  'The helpdesk per-person lock, advisory key 50 (task 55); its owner only.';
REVOKE ALL ON FUNCTION services.helpdesk_lock_person(uuid) FROM PUBLIC;

-- The closer of an appeal's complaint (NULL for any other ticket): never
-- the person who handles the appeal.
CREATE FUNCTION services.helpdesk_conflicted_person(p_ticket services.tickets)
  RETURNS uuid
  LANGUAGE sql
  STABLE
  SET search_path = pg_catalog, pg_temp
  RETURN (SELECT r.closed_by FROM services.tickets r
           WHERE p_ticket.kind = 'appeal'
             AND r.tenant_id = p_ticket.related_tenant_id AND r.id = p_ticket.related_ticket_id);
COMMENT ON FUNCTION services.helpdesk_conflicted_person(services.tickets) IS
  'Who closed an appeal''s complaint, so they never handle the appeal (task 55); its owner only.';
REVOKE ALL ON FUNCTION services.helpdesk_conflicted_person(services.tickets) FROM PUBLIC;

-- Routes a sensitive case to one current specialist: never the requester,
-- the caller or the complaint's closer; the one with the fewest open cases
-- first. One automatic grant with its history, audit event and the person;
-- NULL when nobody can take it (recorded in the history with a
-- high-severity audit event when p_record_waiting, the first time), so the
-- worker routes it later and operations hear of it.
CREATE FUNCTION services.helpdesk_route(p_ticket services.tickets, p_correlation_id uuid,
                                        p_record_waiting boolean)
  RETURNS uuid
  LANGUAGE plpgsql
  VOLATILE
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_conflicted uuid := services.helpdesk_conflicted_person(p_ticket);
  v_tenants uuid[] := core.tenant_subtree(app.hq_tenant_id());
  v_pick uuid;
  v_access uuid;
BEGIN
  -- Never someone who already has a grant on the case: a grant that stopped
  -- working (its holder lost the role) stays as history, and only the
  -- newest current grant gives access (services.helpdesk_staff_ticket()).
  SELECT s.s INTO v_pick
    FROM core.current_support_specialists() AS s(s)
   WHERE s.s <> p_ticket.person_id
     AND s.s IS DISTINCT FROM app.person_id()
     AND s.s IS DISTINCT FROM v_conflicted
     AND NOT EXISTS (SELECT 1 FROM sensitive.case_access g
                      WHERE g.tenant_id = p_ticket.tenant_id AND g.ticket_id = p_ticket.id
                        AND g.person_id = s.s AND g.ended_at IS NULL)
   ORDER BY (SELECT pg_catalog.count(*)
               FROM sensitive.case_access a
               JOIN services.tickets t ON t.tenant_id = a.tenant_id AND t.id = a.ticket_id
              WHERE a.tenant_id = ANY (v_tenants) AND a.person_id = s.s
                AND a.ended_at IS NULL AND t.status <> 'closed'),
            s.s
   LIMIT 1;
  IF v_pick IS NULL THEN
    IF NOT p_record_waiting THEN
      RETURN NULL;
    END IF;
    INSERT INTO services.helpdesk_events (tenant_id, ticket_id, event, actor_type, reason_code)
    VALUES (p_ticket.tenant_id, p_ticket.id, 'routing_waiting', 'system', 'no_specialist');
    PERFORM services.audit_helpdesk(
      'admin', 'services.sensitive_case.unassigned', 'no_specialist', 'high', NULL,
      p_ticket.id, p_ticket.tenant_id, p_correlation_id);
    RETURN NULL;
  END IF;
  INSERT INTO sensitive.case_access (tenant_id, ticket_id, person_id, grant_kind, reason_code)
  VALUES (p_ticket.tenant_id, p_ticket.id, v_pick, 'automatic', 'specialist_routing')
  RETURNING id INTO v_access;
  INSERT INTO services.helpdesk_events (tenant_id, ticket_id, event, actor_type, person_id,
                                        reason_code)
  VALUES (p_ticket.tenant_id, p_ticket.id, 'routed', 'system', v_pick, 'specialist_routing');
  PERFORM services.audit_helpdesk(
    'admin', 'services.sensitive_case.access_granted', 'specialist_routing', 'medium', NULL,
    p_ticket.id, p_ticket.tenant_id, p_correlation_id);
  RETURN v_pick;
END
$fn$;
COMMENT ON FUNCTION services.helpdesk_route(services.tickets, uuid, boolean) IS
  'Routes a sensitive helpdesk case to one current specialist, or records that it waits (task 55, CMS-SVC-02); its owner only.';
REVOKE ALL ON FUNCTION services.helpdesk_route(services.tickets, uuid, boolean) FROM PUBLIC;

-- Whether a person holds a sensitive case: their grant is current and the
-- newest current grant of the case. A grant whose holder lost the role is
-- never ended by the worker (task 45's guard ends grants only for a signed-
-- in person), so once the case is routed to someone else it gives no access,
-- even if the role comes back (task 55 security review). Its owner only.
CREATE FUNCTION services.helpdesk_holds_case(p_ticket services.tickets, p_person_id uuid)
  RETURNS boolean
  LANGUAGE sql
  STABLE
  SET search_path = pg_catalog, pg_temp
  RETURN EXISTS (SELECT 1 FROM sensitive.case_access a
                  WHERE a.tenant_id = p_ticket.tenant_id AND a.ticket_id = p_ticket.id
                    AND a.person_id = p_person_id AND a.ended_at IS NULL
                    AND NOT EXISTS (SELECT 1 FROM sensitive.case_access n
                                     WHERE n.tenant_id = a.tenant_id
                                       AND n.ticket_id = a.ticket_id
                                       AND n.ended_at IS NULL
                                       AND (n.valid_from, n.id) > (a.valid_from, a.id)));
COMMENT ON FUNCTION services.helpdesk_holds_case(services.tickets, uuid) IS
  'Whether a person holds a sensitive helpdesk case: the newest current grant is theirs (task 55); its owner only.';
REVOKE ALL ON FUNCTION services.helpdesk_holds_case(services.tickets, uuid) FROM PUBLIC;

-- The ticket a member of staff may work, locked when asked: for an agent
-- (p_tenant_id, the path's tenant in the caller's scope) a non-sensitive
-- ticket of that tenant's queue; for a specialist (p_tenant_id NULL) a
-- sensitive case with a current grant of theirs. Never the caller's own
-- ticket, never an appeal of a complaint they closed. Anything else is not
-- found, so a franchise cannot tell a complaint about itself from no ticket.
CREATE FUNCTION services.helpdesk_staff_ticket(p_tenant_id uuid, p_ticket_id uuid,
                                               p_lock boolean)
  RETURNS services.tickets
  LANGUAGE plpgsql
  VOLATILE
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_me uuid := app.person_id();
  v_ticket services.tickets;
  -- Every tenant a ticket of this seat can sit on, so the lookup by id uses
  -- the primary key (D3: indexes lead with the tenant).
  v_tenants uuid[] := core.tenant_subtree(COALESCE(p_tenant_id, app.hq_tenant_id()));
BEGIN
  IF v_me IS NULL
     OR NOT (COALESCE(p_tenant_id, app.hq_tenant_id()) = ANY ((SELECT app.tenant_ids())::uuid[]))
     OR NOT (CASE WHEN p_tenant_id IS NULL
                  THEN core.caller_holds_ticket_permission(app.hq_tenant_id(),
                                                           'services.sensitive_case.handle')
                  ELSE core.caller_holds_ticket_permission(p_tenant_id, 'services.ticket.manage')
             END) THEN
    RAISE EXCEPTION 'services.permission_denied: the caller may not do this'
      USING ERRCODE = '42501';
  END IF;
  IF p_lock THEN
    SELECT t.* INTO v_ticket FROM services.tickets t
     WHERE t.tenant_id = ANY (v_tenants) AND t.id = p_ticket_id FOR UPDATE;
  ELSE
    SELECT t.* INTO v_ticket FROM services.tickets t
     WHERE t.tenant_id = ANY (v_tenants) AND t.id = p_ticket_id;
  END IF;
  IF NOT FOUND
     OR v_ticket.person_id = v_me
     OR v_me IS NOT DISTINCT FROM services.helpdesk_conflicted_person(v_ticket)
     OR (p_tenant_id IS NULL
         AND NOT (v_ticket.sensitive AND services.helpdesk_holds_case(v_ticket, v_me)))
     OR (p_tenant_id IS NOT NULL
         AND (v_ticket.sensitive OR v_ticket.handling_tenant_id <> p_tenant_id)) THEN
    RAISE EXCEPTION 'services.ticket_not_found: no such ticket'
      USING ERRCODE = 'no_data_found';
  END IF;
  RETURN v_ticket;
END
$fn$;
COMMENT ON FUNCTION services.helpdesk_staff_ticket(uuid, uuid, boolean) IS
  'A ticket the calling agent or specialist may work, or not found (task 55, need to know); its owner only.';
REVOKE ALL ON FUNCTION services.helpdesk_staff_ticket(uuid, uuid, boolean) FROM PUBLIC;

-- The caller's own ticket, locked when asked; anyone else's is not found.
CREATE FUNCTION services.helpdesk_own_ticket(p_ticket_id uuid, p_lock boolean)
  RETURNS services.tickets
  LANGUAGE plpgsql
  VOLATILE
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_ticket services.tickets;
BEGIN
  IF app.person_id() IS NULL THEN
    RAISE EXCEPTION 'services.permission_denied: sign in first'
      USING ERRCODE = '42501';
  END IF;
  IF p_lock THEN
    SELECT t.* INTO v_ticket
      FROM services.helpdesk_activity a
      JOIN services.tickets t ON t.tenant_id = a.ticket_tenant_id AND t.id = a.ticket_id
     WHERE a.tenant_id = app.hq_tenant_id() AND a.person_id = app.person_id()
       AND a.activity = 'ticket' AND a.ticket_id = p_ticket_id AND t.person_id = app.person_id()
       FOR UPDATE OF t;
  ELSE
    SELECT t.* INTO v_ticket
      FROM services.helpdesk_activity a
      JOIN services.tickets t ON t.tenant_id = a.ticket_tenant_id AND t.id = a.ticket_id
     WHERE a.tenant_id = app.hq_tenant_id() AND a.person_id = app.person_id()
       AND a.activity = 'ticket' AND a.ticket_id = p_ticket_id AND t.person_id = app.person_id();
  END IF;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'services.ticket_not_found: no such ticket'
      USING ERRCODE = 'no_data_found';
  END IF;
  RETURN v_ticket;
END
$fn$;
COMMENT ON FUNCTION services.helpdesk_own_ticket(uuid, boolean) IS
  'The signed-in requester''s own helpdesk ticket, or not found (task 55); its owner only.';
REVOKE ALL ON FUNCTION services.helpdesk_own_ticket(uuid, boolean) FROM PUBLIC;

-- One message on an open ticket, under the author's lock and within the
-- limits: 30 messages per person an hour, 200 per ticket.
CREATE FUNCTION services.helpdesk_add_message(p_ticket services.tickets, p_role text,
                                              p_body_enc bytea, p_correlation_id uuid)
  RETURNS uuid
  LANGUAGE plpgsql
  VOLATILE
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_message uuid;
BEGIN
  IF p_ticket.status = 'closed' THEN
    RAISE EXCEPTION 'services.ticket_closed: the ticket is closed'
      USING ERRCODE = 'check_violation';
  END IF;
  IF (SELECT pg_catalog.count(*) FROM services.helpdesk_activity a
       WHERE a.tenant_id = app.hq_tenant_id() AND a.person_id = app.person_id()
         AND a.activity = 'message'
         AND a.created_at > pg_catalog.now() - interval '1 hour') >= 30 THEN
    RAISE EXCEPTION 'services.message_rate_limit: too many messages this hour'
      USING ERRCODE = 'check_violation';
  END IF;
  IF (SELECT pg_catalog.count(*) FROM sensitive.ticket_messages m
       WHERE m.tenant_id = p_ticket.tenant_id AND m.ticket_id = p_ticket.id) >= 200 THEN
    RAISE EXCEPTION 'services.message_limit: the ticket has the most messages it can hold'
      USING ERRCODE = 'check_violation';
  END IF;
  INSERT INTO sensitive.ticket_messages (tenant_id, ticket_id, author_person_id, author_role,
                                         body_enc)
  VALUES (p_ticket.tenant_id, p_ticket.id, app.person_id(), p_role, p_body_enc)
  RETURNING id INTO v_message;
  INSERT INTO services.helpdesk_activity (tenant_id, person_id, activity, ticket_tenant_id,
                                          ticket_id)
  VALUES (app.hq_tenant_id(), app.person_id(), 'message', p_ticket.tenant_id, p_ticket.id);
  INSERT INTO services.helpdesk_events (tenant_id, ticket_id, event, actor_type, actor_id,
                                        reason_code)
  VALUES (p_ticket.tenant_id, p_ticket.id, 'message_added', 'person', app.person_id(), p_role);
  PERFORM services.audit_helpdesk(
    'admin', 'services.ticket.message_added', p_role, 'info', app.person_id(), p_ticket.id,
    p_ticket.tenant_id, p_correlation_id);
  RETURN v_message;
END
$fn$;
COMMENT ON FUNCTION services.helpdesk_add_message(services.tickets, text, bytea, uuid) IS
  'One helpdesk message within the per-person and per-ticket limits (task 55); its owner only.';
REVOKE ALL ON FUNCTION services.helpdesk_add_message(services.tickets, text, bytea, uuid)
  FROM PUBLIC;

-- The tenant a signed-in applicant's ticket goes to: the handling franchise
-- of their latest live application, or HQ without one (an applicant asks
-- for help, or for an accessible way to apply, before applying; NFR-06);
-- NULL unless the catalog's applicant role holds services.ticket.create.
CREATE FUNCTION services.applicant_ticket_tenant()
  RETURNS uuid
  LANGUAGE sql
  STABLE
  SET search_path = pg_catalog, pg_temp
  RETURN CASE WHEN app.person_id() IS NOT NULL AND core.applicant_may_open_ticket() THEN
    COALESCE(
      (SELECT a.handling_tenant_id FROM admissions.applications a
        WHERE a.person_id = app.person_id() AND a.handling_tenant_id IS NOT NULL
          AND a.status IN ('submitted', 'under_review', 'waitlisted', 'offer_made', 'accepted')
        ORDER BY a.submitted_at DESC NULLS LAST, a.id DESC
        LIMIT 1),
      app.hq_tenant_id())
  END;
COMMENT ON FUNCTION services.applicant_ticket_tenant() IS
  'The tenant of a signed-in applicant''s new ticket: their live application''s franchise, or HQ (task 55); its owner only.';
REVOKE ALL ON FUNCTION services.applicant_ticket_tenant() FROM PUBLIC;

-- ---------------------------------------------------------------------------
-- 7. The requester (definers)
-- ---------------------------------------------------------------------------

-- The applicant route's tenant for the API, in self scope: never a client value.
CREATE FUNCTION services.my_ticket_tenant()
  RETURNS uuid
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  RETURN services.applicant_ticket_tenant();
COMMENT ON FUNCTION services.my_ticket_tenant() IS
  'The tenant a signed-in applicant''s new ticket goes to (task 55).';

-- An applicant's retry keeps the tenant of its first try (the task 45
-- pattern): the tenant of the caller's own unexpired key of this route.
CREATE FUNCTION services.my_ticket_key_tenant(p_key text)
  RETURNS uuid
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  RETURN (SELECT k.tenant_id FROM services.idempotency_keys k
           WHERE app.person_id() IS NOT NULL AND k.principal_id = app.person_id()
             AND k.key = p_key AND k.route = 'POST /v1/me/tickets'
             AND k.expires_at > pg_catalog.now()
           ORDER BY k.tenant_id
           LIMIT 1);
COMMENT ON FUNCTION services.my_ticket_key_tenant(text) IS
  'The tenant of the caller''s own unexpired new-ticket key, for an applicant''s retry (task 55).';

-- Where a new ticket goes, after every check of the caller and the input,
-- under the person lock (advisory key 50) and within the limit of 10 new
-- tickets in 24 hours across all tenants. p_self: the applicant route (the
-- tenant is services.applicant_ticket_tenant()); otherwise franchise staff
-- on a tenant where they hold services.ticket.create. A complaint about the
-- requester's own franchise (asked for, or about staff conduct or
-- discrimination, so the complainant is never left visible to the people
-- complained about) and every appeal are raised on HQ; a critical ticket
-- goes to HQ's queue (OPS-09). Its owner only.
CREATE FUNCTION services.helpdesk_open_plan(p_tenant_id uuid, p_self boolean, p_kind text,
                                            p_topic text, p_priority text,
                                            p_sensitive boolean, p_about_franchise boolean,
                                            p_related_ticket_id uuid,
                                            OUT tenant_out uuid, OUT handling_out uuid,
                                            OUT about_out uuid, OUT sensitive_out boolean,
                                            OUT related_tenant_out uuid,
                                            OUT related_ticket_out uuid)
  LANGUAGE plpgsql
  VOLATILE
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_me uuid := app.person_id();
  v_franchise uuid;
  v_tenant uuid;
  v_handling uuid;
  v_about uuid;
  v_sensitive boolean;
  v_related services.tickets;
BEGIN
  IF v_me IS NULL OR p_tenant_id IS NULL
     OR NOT (p_tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]))
     OR NOT (CASE WHEN p_self THEN p_tenant_id IS NOT DISTINCT FROM services.applicant_ticket_tenant()
                  ELSE core.caller_holds_ticket_permission(p_tenant_id, 'services.ticket.create')
             END) THEN
    RAISE EXCEPTION 'services.permission_denied: the caller may not do this'
      USING ERRCODE = '42501';
  END IF;
  IF p_kind IS NULL OR p_kind NOT IN ('support', 'accessibility', 'complaint', 'appeal',
                                      'counselling_referral')
     OR NOT services.helpdesk_topic_valid(p_kind, p_topic)
     OR p_priority IS NULL OR p_priority NOT IN ('critical', 'high', 'standard')
     OR (p_about_franchise AND p_kind <> 'complaint')
     OR ((p_kind = 'appeal') <> (p_related_ticket_id IS NOT NULL)) THEN
    RAISE EXCEPTION 'services.ticket_invalid: the request does not fit the kind'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  -- Counted and recorded one at a time per person (advisory key 50): at
  -- most 10 new tickets in 24 hours across all tenants.
  PERFORM services.helpdesk_lock_person(v_me);
  IF (SELECT pg_catalog.count(*) FROM services.helpdesk_activity a
       WHERE a.tenant_id = app.hq_tenant_id() AND a.person_id = v_me AND a.activity = 'ticket'
         AND a.created_at > pg_catalog.now() - interval '24 hours') >= 10 THEN
    RAISE EXCEPTION 'services.ticket_limit: too many new tickets today'
      USING ERRCODE = 'check_violation';
  END IF;
  v_franchise := core.ticket_handling_tenant(p_tenant_id);
  v_sensitive := p_kind IN ('accessibility', 'counselling_referral') OR COALESCE(p_sensitive, false);
  IF p_kind = 'appeal' THEN
    -- The requester's own closed complaint, decided within 30 days, not
    -- withdrawn and not appealed yet (checked under the person lock).
    SELECT t.* INTO v_related
      FROM services.helpdesk_activity a
      JOIN services.tickets t ON t.tenant_id = a.ticket_tenant_id AND t.id = a.ticket_id
     WHERE a.tenant_id = app.hq_tenant_id() AND a.person_id = v_me AND a.activity = 'ticket'
       AND a.ticket_id = p_related_ticket_id AND t.person_id = v_me AND t.kind = 'complaint'
       AND t.status = 'closed' AND t.outcome <> 'withdrawn'
       AND t.closed_at > pg_catalog.now() - interval '30 days';
    -- Appeals are raised on HQ only, so the second look stays on one tenant.
    IF NOT FOUND OR EXISTS (SELECT 1 FROM services.tickets a
                             WHERE a.tenant_id = app.hq_tenant_id() AND a.kind = 'appeal'
                               AND a.person_id = v_me
                               AND a.related_ticket_id = p_related_ticket_id) THEN
      RAISE EXCEPTION 'services.appeal_invalid: no complaint to appeal'
        USING ERRCODE = 'invalid_parameter_value';
    END IF;
    v_tenant := app.hq_tenant_id();
    v_handling := app.hq_tenant_id();
    v_about := COALESCE(v_related.about_tenant_id,
                        NULLIF(v_related.handling_tenant_id, app.hq_tenant_id()));
    v_sensitive := v_sensitive OR v_related.sensitive;
  ELSIF p_about_franchise
        OR (p_kind = 'complaint' AND p_topic IN ('staff_conduct', 'discrimination')
            AND v_franchise <> app.hq_tenant_id()) THEN
    -- About the franchise the requester belongs to: HQ's alone (REG-06).
    IF v_franchise = app.hq_tenant_id() THEN
      RAISE EXCEPTION 'services.ticket_invalid: no franchise to complain about'
        USING ERRCODE = 'invalid_parameter_value';
    END IF;
    v_tenant := app.hq_tenant_id();
    v_handling := app.hq_tenant_id();
    v_about := v_franchise;
  ELSE
    v_tenant := p_tenant_id;
    v_handling := CASE WHEN p_priority = 'critical' THEN app.hq_tenant_id() ELSE v_franchise END;
    v_about := NULL;
  END IF;
  tenant_out := v_tenant;
  handling_out := v_handling;
  about_out := v_about;
  sensitive_out := v_sensitive;
  related_tenant_out := v_related.tenant_id;
  related_ticket_out := v_related.id;
END
$fn$;
COMMENT ON FUNCTION services.helpdesk_open_plan(uuid, boolean, text, text, text, boolean, boolean,
                                                uuid) IS
  'Every check of a new helpdesk ticket and where it goes (task 55); its owner only.';
REVOKE ALL ON FUNCTION services.helpdesk_open_plan(uuid, boolean, text, text, text, boolean,
                                                   boolean, uuid) FROM PUBLIC;

-- The pre-check of a new ticket in its own transaction, before the API
-- makes the ticket's data key (the task 45 pattern: a refused request, a
-- flood past the limit included, never costs a key). open_ticket() checks
-- everything again.
CREATE FUNCTION services.check_open_ticket(p_tenant_id uuid, p_self boolean, p_kind text,
                                           p_topic text, p_priority text, p_sensitive boolean,
                                           p_about_franchise boolean, p_related_ticket_id uuid)
  RETURNS void
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  PERFORM services.helpdesk_open_plan(p_tenant_id, p_self, p_kind, p_topic, p_priority,
                                      p_sensitive, p_about_franchise, p_related_ticket_id);
  -- Still under the person lock the plan took: at most 20 passed attempts
  -- in 24 hours, so even parallel requests below the ticket limit make at
  -- most 20 data keys a day (task 55 security review).
  IF (SELECT pg_catalog.count(*) FROM services.helpdesk_activity a
       WHERE a.tenant_id = app.hq_tenant_id() AND a.person_id = app.person_id()
         AND a.activity = 'attempt'
         AND a.created_at > pg_catalog.now() - interval '24 hours') >= 20 THEN
    RAISE EXCEPTION 'services.ticket_limit: too many new tickets today'
      USING ERRCODE = 'check_violation';
  END IF;
  INSERT INTO services.helpdesk_activity (tenant_id, person_id, activity)
  VALUES (app.hq_tenant_id(), app.person_id(), 'attempt');
END
$fn$;
COMMENT ON FUNCTION services.check_open_ticket(uuid, boolean, text, text, text, boolean, boolean,
                                               uuid) IS
  'The checks of a new helpdesk ticket, before its data key is made (task 55).';

-- A new ticket with its description (an envelope under its new key),
-- placed by services.helpdesk_open_plan(); a sensitive case is routed to a
-- specialist at once.
CREATE FUNCTION services.open_ticket(p_tenant_id uuid, p_self boolean, p_kind text,
                                     p_topic text, p_priority text, p_sensitive boolean,
                                     p_about_franchise boolean, p_related_ticket_id uuid,
                                     p_dek_id uuid, p_body_enc bytea, p_correlation_id uuid)
  RETURNS TABLE (ticket_id_out uuid, tenant_id_out uuid, sensitive_out boolean,
                 routed_out boolean)
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_me uuid := app.person_id();
  v_plan record;
  v_ticket services.tickets;
  v_routed uuid;
BEGIN
  SELECT * INTO v_plan
    FROM services.helpdesk_open_plan(p_tenant_id, p_self, p_kind, p_topic, p_priority,
                                     p_sensitive, p_about_franchise, p_related_ticket_id);
  INSERT INTO services.tickets (tenant_id, kind, priority, dek_id, person_id, handling_tenant_id,
                                sensitive, topic, about_tenant_id, related_tenant_id,
                                related_ticket_id)
  VALUES (v_plan.tenant_out, p_kind, p_priority, p_dek_id, v_me, v_plan.handling_out,
          v_plan.sensitive_out, p_topic, v_plan.about_out, v_plan.related_tenant_out,
          v_plan.related_ticket_out)
  RETURNING * INTO v_ticket;
  INSERT INTO services.helpdesk_activity (tenant_id, person_id, activity, ticket_tenant_id,
                                          ticket_id)
  VALUES (app.hq_tenant_id(), v_me, 'ticket', v_ticket.tenant_id, v_ticket.id);
  INSERT INTO services.helpdesk_events (tenant_id, ticket_id, event, actor_type, actor_id,
                                        reason_code)
  VALUES (v_ticket.tenant_id, v_ticket.id, 'opened', 'person', v_me, p_kind);
  INSERT INTO sensitive.ticket_messages (tenant_id, ticket_id, author_person_id, author_role,
                                         body_enc)
  VALUES (v_ticket.tenant_id, v_ticket.id, v_me, 'requester', p_body_enc);
  -- A sensitive case's kind never sits next to its requester in a clear
  -- audit column (D15, SEC-07): audit readers are not on the need-to-know
  -- list of a counselling referral or an accessibility request.
  PERFORM services.audit_helpdesk(
    'admin', 'services.ticket.opened',
    CASE WHEN v_ticket.sensitive THEN 'sensitive' ELSE p_kind END, 'info', v_me, v_ticket.id,
    v_ticket.tenant_id, p_correlation_id);
  IF v_ticket.sensitive THEN
    v_routed := services.helpdesk_route(v_ticket, p_correlation_id, true);
  END IF;
  RETURN QUERY SELECT v_ticket.id, v_ticket.tenant_id, v_ticket.sensitive, v_routed IS NOT NULL;
END
$fn$;
COMMENT ON FUNCTION services.open_ticket(uuid, boolean, text, text, text, boolean, boolean, uuid,
                                         uuid, bytea, uuid) IS
  'A requester opens a helpdesk ticket, accessibility request, complaint, appeal or counselling referral (task 55); audited.';

-- The caller's own tickets, newest first (codes and IDs only); audited.
CREATE FUNCTION services.my_tickets(p_limit integer, p_before_id uuid, p_correlation_id uuid)
  RETURNS SETOF services.tickets
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF app.person_id() IS NULL THEN
    RAISE EXCEPTION 'services.permission_denied: sign in first'
      USING ERRCODE = '42501';
  END IF;
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 101 THEN
    RAISE EXCEPTION 'services.page_invalid: the page size is 1 to 101'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  PERFORM services.audit_helpdesk(
    'data_access', 'services.ticket.listed', 'requester', 'info', app.person_id(), NULL, NULL,
    p_correlation_id);
  RETURN QUERY
    SELECT t.*
      FROM services.helpdesk_activity a
      JOIN services.tickets t ON t.tenant_id = a.ticket_tenant_id AND t.id = a.ticket_id
     WHERE a.tenant_id = app.hq_tenant_id() AND a.person_id = app.person_id()
       AND a.activity = 'ticket' AND t.person_id = app.person_id()
       AND (p_before_id IS NULL OR a.ticket_id < p_before_id)
     ORDER BY a.ticket_id DESC
     LIMIT p_limit;
END
$fn$;
COMMENT ON FUNCTION services.my_tickets(integer, uuid, uuid) IS
  'The signed-in requester''s own helpdesk tickets, newest first (task 55); audited.';

-- One own ticket with its messages (envelopes; staff authors not named):
-- one row per message, the ticket's columns repeated. Audited.
CREATE FUNCTION services.my_ticket(p_ticket_id uuid, p_correlation_id uuid)
  RETURNS TABLE (ticket services.tickets, message_id_out uuid, author_role_out text,
                 body_enc_out bytea, message_created_at_out timestamptz)
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_ticket services.tickets;
BEGIN
  v_ticket := services.helpdesk_own_ticket(p_ticket_id, false);
  PERFORM services.audit_helpdesk(
    'data_access', 'services.ticket.read', 'requester', 'info', app.person_id(), v_ticket.id,
    v_ticket.tenant_id, p_correlation_id);
  RETURN QUERY
    SELECT v_ticket, m.id, m.author_role, m.body_enc, m.created_at
      FROM sensitive.ticket_messages m
     WHERE m.tenant_id = v_ticket.tenant_id AND m.ticket_id = v_ticket.id
     ORDER BY m.created_at, m.id
     LIMIT 200;
END
$fn$;
COMMENT ON FUNCTION services.my_ticket(uuid, uuid) IS
  'The signed-in requester''s own ticket with its messages as envelopes (task 55); audited.';

-- The data key of a ticket the caller may write a message on: their own
-- (p_role `requester`), or one they work (`agent` on p_tenant_id,
-- `specialist`). NULL otherwise.
CREATE FUNCTION services.helpdesk_ticket_key(p_ticket_id uuid, p_tenant_id uuid, p_role text)
  RETURNS uuid
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_ticket services.tickets;
BEGIN
  IF p_role = 'requester' THEN
    v_ticket := services.helpdesk_own_ticket(p_ticket_id, false);
  ELSIF p_role = 'agent' AND p_tenant_id IS NOT NULL THEN
    v_ticket := services.helpdesk_staff_ticket(p_tenant_id, p_ticket_id, false);
  ELSIF p_role = 'specialist' THEN
    v_ticket := services.helpdesk_staff_ticket(NULL, p_ticket_id, false);
  ELSE
    RAISE EXCEPTION 'services.permission_denied: unknown role'
      USING ERRCODE = '42501';
  END IF;
  RETURN v_ticket.dek_id;
END
$fn$;
COMMENT ON FUNCTION services.helpdesk_ticket_key(uuid, uuid, text) IS
  'The data key of a ticket the caller may write on (task 55).';

-- The requester's message on their own open ticket.
CREATE FUNCTION services.add_my_ticket_message(p_ticket_id uuid, p_body_enc bytea,
                                               p_correlation_id uuid)
  RETURNS uuid
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_ticket services.tickets;
BEGIN
  PERFORM services.helpdesk_lock_person(app.person_id());
  v_ticket := services.helpdesk_own_ticket(p_ticket_id, true);
  RETURN services.helpdesk_add_message(v_ticket, 'requester', p_body_enc, p_correlation_id);
END
$fn$;
COMMENT ON FUNCTION services.add_my_ticket_message(uuid, bytea, uuid) IS
  'A requester adds a message to their own open ticket (task 55); audited.';

-- The requester withdraws their own open ticket (outcome `withdrawn`).
CREATE FUNCTION services.withdraw_my_ticket(p_ticket_id uuid, p_row_version integer,
                                            p_correlation_id uuid)
  RETURNS void
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_ticket services.tickets;
BEGIN
  v_ticket := services.helpdesk_own_ticket(p_ticket_id, true);
  IF v_ticket.status = 'closed' THEN
    RAISE EXCEPTION 'services.ticket_closed: the ticket is closed'
      USING ERRCODE = 'check_violation';
  END IF;
  IF v_ticket.row_version <> p_row_version THEN
    RAISE EXCEPTION 'services.version_conflict: the ticket changed since it was read'
      USING ERRCODE = 'check_violation';
  END IF;
  UPDATE services.tickets t
     SET status = 'closed', outcome = 'withdrawn', closed_by = app.person_id(),
         assigned_to = NULL, row_version = t.row_version + 1
   WHERE t.tenant_id = v_ticket.tenant_id AND t.id = v_ticket.id;
  INSERT INTO services.helpdesk_events (tenant_id, ticket_id, event, actor_type, actor_id,
                                        reason_code)
  VALUES (v_ticket.tenant_id, v_ticket.id, 'closed', 'person', app.person_id(), 'withdrawn');
  PERFORM services.audit_helpdesk(
    'admin', 'services.ticket.closed', 'withdrawn', 'info', app.person_id(), v_ticket.id,
    v_ticket.tenant_id, p_correlation_id);
END
$fn$;
COMMENT ON FUNCTION services.withdraw_my_ticket(uuid, integer, uuid) IS
  'A requester withdraws their own open ticket (task 55); audited.';

-- ---------------------------------------------------------------------------
-- 8. Agents and specialists (definers)
-- ---------------------------------------------------------------------------

-- An agent's queue (p_tenant_id; the franchise's or HQ's non-sensitive
-- tickets, never the caller's own) or a specialist's cases (p_tenant_id
-- NULL; their current grants), newest first. Audited.
CREATE FUNCTION services.staff_tickets(p_tenant_id uuid, p_limit integer, p_before_id uuid,
                                       p_correlation_id uuid)
  RETURNS SETOF services.tickets
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_me uuid := app.person_id();
  v_tenants uuid[] := core.tenant_subtree(COALESCE(p_tenant_id, app.hq_tenant_id()));
BEGIN
  IF v_me IS NULL
     OR NOT (COALESCE(p_tenant_id, app.hq_tenant_id()) = ANY ((SELECT app.tenant_ids())::uuid[]))
     OR NOT (CASE WHEN p_tenant_id IS NULL
                  THEN core.caller_holds_ticket_permission(app.hq_tenant_id(),
                                                           'services.sensitive_case.handle')
                  ELSE core.caller_holds_ticket_permission(p_tenant_id, 'services.ticket.manage')
             END) THEN
    RAISE EXCEPTION 'services.permission_denied: the caller may not do this'
      USING ERRCODE = '42501';
  END IF;
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 101 THEN
    RAISE EXCEPTION 'services.page_invalid: the page size is 1 to 101'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  PERFORM services.audit_helpdesk(
    'data_access',
    CASE WHEN p_tenant_id IS NULL THEN 'services.sensitive_case.listed'
         ELSE 'services.ticket.queue_listed' END,
    CASE WHEN p_tenant_id IS NULL THEN 'specialist' ELSE 'agent' END, 'info', v_me, NULL,
    p_tenant_id, p_correlation_id);
  IF p_tenant_id IS NULL THEN
    -- From the caller's own current grants (case_access_person_idx).
    RETURN QUERY
      SELECT t.*
        FROM sensitive.case_access a
        JOIN services.tickets t ON t.tenant_id = a.tenant_id AND t.id = a.ticket_id
       WHERE a.tenant_id = ANY (v_tenants) AND a.person_id = v_me AND a.ended_at IS NULL
         AND t.sensitive AND t.person_id <> v_me
         AND services.helpdesk_holds_case(t, v_me)
         AND (p_before_id IS NULL OR t.id < p_before_id)
       ORDER BY t.id DESC
       LIMIT p_limit;
  ELSE
    -- tickets_handling_idx: the queue's tenants, then its handling tenant.
    RETURN QUERY
      SELECT t.* FROM services.tickets t
       WHERE t.tenant_id = ANY (v_tenants)
         AND t.handling_tenant_id = p_tenant_id AND NOT t.sensitive
         AND t.person_id <> v_me
         AND v_me IS DISTINCT FROM services.helpdesk_conflicted_person(t)
         AND (p_before_id IS NULL OR t.id < p_before_id)
       ORDER BY t.id DESC
       LIMIT p_limit;
  END IF;
END
$fn$;
COMMENT ON FUNCTION services.staff_tickets(uuid, integer, uuid, uuid) IS
  'An agent''s queue or a specialist''s cases, newest first (task 55, need to know); audited.';

-- One ticket the caller works, with its messages and history (one row per
-- message or event; the ticket's columns repeated). Audited before it
-- returns (D15).
CREATE FUNCTION services.staff_ticket(p_tenant_id uuid, p_ticket_id uuid, p_correlation_id uuid)
  RETURNS TABLE (ticket services.tickets, row_kind_out text, row_id_out uuid,
                 person_id_out uuid, code_out text, extra_person_id_out uuid,
                 reason_out text, body_enc_out bytea, row_created_at_out timestamptz)
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_ticket services.tickets;
BEGIN
  v_ticket := services.helpdesk_staff_ticket(p_tenant_id, p_ticket_id, false);
  PERFORM services.audit_helpdesk(
    'data_access',
    CASE WHEN p_tenant_id IS NULL THEN 'services.sensitive_case.read'
         ELSE 'services.ticket.read' END,
    CASE WHEN p_tenant_id IS NULL THEN 'specialist' ELSE 'agent' END,
    CASE WHEN v_ticket.sensitive THEN 'medium' ELSE 'info' END, app.person_id(), v_ticket.id,
    v_ticket.tenant_id, p_correlation_id);
  RETURN QUERY
    (SELECT v_ticket, 'message'::text, m.id, m.author_person_id, m.author_role, NULL::uuid,
            NULL::text, m.body_enc, m.created_at
       FROM sensitive.ticket_messages m
      WHERE m.tenant_id = v_ticket.tenant_id AND m.ticket_id = v_ticket.id
      ORDER BY m.created_at, m.id
      LIMIT 200)
    UNION ALL
    (SELECT v_ticket, 'event'::text, e.id, e.actor_id, e.event, e.person_id, e.reason_code,
            NULL::bytea, e.created_at
       FROM services.helpdesk_events e
      WHERE e.tenant_id = v_ticket.tenant_id AND e.ticket_id = v_ticket.id
      ORDER BY e.created_at, e.id
      LIMIT 1000);
END
$fn$;
COMMENT ON FUNCTION services.staff_ticket(uuid, uuid, uuid) IS
  'One ticket the calling agent or specialist works, with messages (envelopes) and history (task 55, D15); audited.';

-- A staff reply: the first one records the first response (OPS-09 timer)
-- and moves an open ticket to in progress.
CREATE FUNCTION services.add_staff_message(p_tenant_id uuid, p_ticket_id uuid, p_body_enc bytea,
                                           p_correlation_id uuid)
  RETURNS uuid
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_ticket services.tickets;
  v_message uuid;
BEGIN
  PERFORM services.helpdesk_lock_person(app.person_id());
  v_ticket := services.helpdesk_staff_ticket(p_tenant_id, p_ticket_id, true);
  v_message := services.helpdesk_add_message(v_ticket, 'staff', p_body_enc, p_correlation_id);
  IF v_ticket.first_responded_at IS NULL OR v_ticket.status = 'open' THEN
    UPDATE services.tickets t
       SET first_responded_at = COALESCE(t.first_responded_at, pg_catalog.now()),
           status = 'in_progress', row_version = t.row_version + 1
     WHERE t.tenant_id = v_ticket.tenant_id AND t.id = v_ticket.id;
  END IF;
  RETURN v_message;
END
$fn$;
COMMENT ON FUNCTION services.add_staff_message(uuid, uuid, bytea, uuid) IS
  'An agent or specialist replies on a ticket they work (task 55, OPS-09 first-response timer); audited.';

-- An agent gives a non-sensitive ticket of their queue to an agent of the
-- same queue (themself included), or takes it off everyone's desk (NULL).
CREATE FUNCTION services.assign_ticket(p_tenant_id uuid, p_ticket_id uuid, p_assignee uuid,
                                       p_row_version integer, p_correlation_id uuid)
  RETURNS void
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_ticket services.tickets;
BEGIN
  IF p_tenant_id IS NULL THEN
    RAISE EXCEPTION 'services.permission_denied: agents assign tickets'
      USING ERRCODE = '42501';
  END IF;
  v_ticket := services.helpdesk_staff_ticket(p_tenant_id, p_ticket_id, true);
  IF v_ticket.status = 'closed' THEN
    RAISE EXCEPTION 'services.ticket_closed: the ticket is closed'
      USING ERRCODE = 'check_violation';
  END IF;
  IF v_ticket.row_version <> p_row_version THEN
    RAISE EXCEPTION 'services.version_conflict: the ticket changed since it was read'
      USING ERRCODE = 'check_violation';
  END IF;
  IF p_assignee IS NOT NULL
     AND (p_assignee = v_ticket.person_id
          OR p_assignee IS NOT DISTINCT FROM services.helpdesk_conflicted_person(v_ticket)
          OR NOT core.person_holds_ticket_manage(p_assignee, p_tenant_id)) THEN
    RAISE EXCEPTION 'services.assignee_invalid: the assignee cannot take this ticket'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  UPDATE services.tickets t
     SET assigned_to = p_assignee, row_version = t.row_version + 1,
         status = CASE WHEN p_assignee IS NULL THEN t.status ELSE 'in_progress' END
   WHERE t.tenant_id = v_ticket.tenant_id AND t.id = v_ticket.id;
  INSERT INTO services.helpdesk_events (tenant_id, ticket_id, event, actor_type, actor_id,
                                        person_id)
  VALUES (v_ticket.tenant_id, v_ticket.id,
          CASE WHEN p_assignee IS NULL THEN 'unassigned' ELSE 'assigned' END, 'person',
          app.person_id(), p_assignee);
  PERFORM services.audit_helpdesk(
    'admin', 'services.ticket.assigned',
    CASE WHEN p_assignee IS NULL THEN 'unassigned' ELSE 'assigned' END, 'info',
    app.person_id(), v_ticket.id, v_ticket.tenant_id, p_correlation_id);
END
$fn$;
COMMENT ON FUNCTION services.assign_ticket(uuid, uuid, uuid, integer, uuid) IS
  'An agent assigns a non-sensitive ticket within their queue (task 55); audited.';

-- An agent refers a ticket: from the franchise to HQ (`hq`), from HQ back
-- to the ticket's franchise (`franchise`; never a complaint about it, an
-- appeal or a ticket raised on HQ), or to a specialist (`specialist`: it
-- becomes a sensitive case, for good, and is routed at once).
CREATE FUNCTION services.refer_ticket(p_tenant_id uuid, p_ticket_id uuid, p_to text,
                                      p_row_version integer, p_correlation_id uuid)
  RETURNS TABLE (routed_out boolean)
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_ticket services.tickets;
  v_franchise uuid;
  v_routed uuid;
BEGIN
  IF p_tenant_id IS NULL THEN
    RAISE EXCEPTION 'services.permission_denied: agents refer tickets'
      USING ERRCODE = '42501';
  END IF;
  v_ticket := services.helpdesk_staff_ticket(p_tenant_id, p_ticket_id, true);
  IF v_ticket.status = 'closed' THEN
    RAISE EXCEPTION 'services.ticket_closed: the ticket is closed'
      USING ERRCODE = 'check_violation';
  END IF;
  IF v_ticket.row_version <> p_row_version THEN
    RAISE EXCEPTION 'services.version_conflict: the ticket changed since it was read'
      USING ERRCODE = 'check_violation';
  END IF;
  v_franchise := core.ticket_handling_tenant(v_ticket.tenant_id);
  IF p_to = 'hq' AND v_ticket.handling_tenant_id <> app.hq_tenant_id() THEN
    UPDATE services.tickets t
       SET handling_tenant_id = app.hq_tenant_id(), assigned_to = NULL,
           row_version = t.row_version + 1
     WHERE t.tenant_id = v_ticket.tenant_id AND t.id = v_ticket.id;
  ELSIF p_to = 'franchise' AND v_ticket.handling_tenant_id = app.hq_tenant_id()
        AND v_franchise <> app.hq_tenant_id() AND v_ticket.about_tenant_id IS NULL
        AND v_ticket.kind <> 'appeal' AND v_ticket.tenant_id <> app.hq_tenant_id() THEN
    UPDATE services.tickets t
       SET handling_tenant_id = v_franchise, assigned_to = NULL,
           row_version = t.row_version + 1
     WHERE t.tenant_id = v_ticket.tenant_id AND t.id = v_ticket.id;
  ELSIF p_to = 'specialist' THEN
    UPDATE services.tickets t
       SET sensitive = true, assigned_to = NULL, row_version = t.row_version + 1
     WHERE t.tenant_id = v_ticket.tenant_id AND t.id = v_ticket.id
    RETURNING * INTO v_ticket;
  ELSE
    RAISE EXCEPTION 'services.referral_invalid: the ticket cannot go there'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  INSERT INTO services.helpdesk_events (tenant_id, ticket_id, event, actor_type, actor_id,
                                        reason_code)
  VALUES (v_ticket.tenant_id, v_ticket.id,
          CASE WHEN p_to = 'specialist' THEN 'escalated' ELSE 'referred' END, 'person',
          app.person_id(), 'to_' || p_to);
  PERFORM services.audit_helpdesk(
    'admin', 'services.ticket.referred', 'to_' || p_to, 'info', app.person_id(), v_ticket.id,
    v_ticket.tenant_id, p_correlation_id);
  IF p_to = 'specialist' THEN
    v_routed := services.helpdesk_route(v_ticket, p_correlation_id, true);
  END IF;
  RETURN QUERY SELECT v_routed IS NOT NULL;
END
$fn$;
COMMENT ON FUNCTION services.refer_ticket(uuid, uuid, text, integer, uuid) IS
  'An agent refers a ticket between the franchise and HQ, or to a specialist (task 55, OPS-09); audited.';

-- The specialist who holds a case hands it to another current specialist
-- (never themself, the requester or the complaint's closer): their own grant
-- ends and the new one names them as the granter (the task 45 rules).
CREATE FUNCTION services.hand_over_case(p_ticket_id uuid, p_person_id uuid,
                                        p_correlation_id uuid)
  RETURNS void
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_ticket services.tickets;
  v_ended uuid;
BEGIN
  v_ticket := services.helpdesk_staff_ticket(NULL, p_ticket_id, true);
  IF v_ticket.status = 'closed' THEN
    RAISE EXCEPTION 'services.ticket_closed: the ticket is closed'
      USING ERRCODE = 'check_violation';
  END IF;
  IF p_person_id IS NULL OR p_person_id = app.person_id() OR p_person_id = v_ticket.person_id
     OR p_person_id IS NOT DISTINCT FROM services.helpdesk_conflicted_person(v_ticket)
     OR NOT core.person_holds_sensitive_case_handle(p_person_id)
     OR EXISTS (SELECT 1 FROM sensitive.case_access a
                 WHERE a.tenant_id = v_ticket.tenant_id AND a.ticket_id = v_ticket.id
                   AND a.person_id = p_person_id AND a.ended_at IS NULL) THEN
    RAISE EXCEPTION 'services.assignee_invalid: the specialist cannot take this case'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  UPDATE sensitive.case_access a
     SET ended_at = pg_catalog.now(), ended_by = app.person_id(), end_reason = 'reassigned'
   WHERE a.tenant_id = v_ticket.tenant_id AND a.ticket_id = v_ticket.id
     AND a.person_id = app.person_id() AND a.ended_at IS NULL
  RETURNING a.id INTO v_ended;
  INSERT INTO sensitive.case_access (tenant_id, ticket_id, person_id, grant_kind, granted_by,
                                     reason_code)
  VALUES (v_ticket.tenant_id, v_ticket.id, p_person_id, 'assigned', app.person_id(),
          'handed_over');
  INSERT INTO services.helpdesk_events (tenant_id, ticket_id, event, actor_type, actor_id,
                                        person_id, reason_code)
  VALUES (v_ticket.tenant_id, v_ticket.id, 'access_ended', 'person', app.person_id(),
          app.person_id(), 'reassigned'),
         (v_ticket.tenant_id, v_ticket.id, 'handed_over', 'person', app.person_id(),
          p_person_id, 'handed_over');
  PERFORM services.audit_helpdesk(
    'admin', 'services.sensitive_case.handed_over', 'handed_over', 'medium', app.person_id(),
    v_ticket.id, v_ticket.tenant_id, p_correlation_id);
END
$fn$;
COMMENT ON FUNCTION services.hand_over_case(uuid, uuid, uuid) IS
  'A specialist hands a sensitive case to another current specialist (task 55, CMS-SVC-02); audited.';

-- An agent or specialist closes a ticket they work with an outcome code of
-- its kind (a human decision; `withdrawn` is the requester's alone).
CREATE FUNCTION services.close_ticket(p_tenant_id uuid, p_ticket_id uuid, p_outcome text,
                                      p_row_version integer, p_correlation_id uuid)
  RETURNS void
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_ticket services.tickets;
BEGIN
  v_ticket := services.helpdesk_staff_ticket(p_tenant_id, p_ticket_id, true);
  IF v_ticket.status = 'closed' THEN
    RAISE EXCEPTION 'services.ticket_closed: the ticket is closed'
      USING ERRCODE = 'check_violation';
  END IF;
  IF v_ticket.row_version <> p_row_version THEN
    RAISE EXCEPTION 'services.version_conflict: the ticket changed since it was read'
      USING ERRCODE = 'check_violation';
  END IF;
  IF p_outcome IS NULL OR p_outcome = 'withdrawn'
     -- Parenthesised: PL/pgSQL reads an IF condition up to the first THEN.
     OR NOT (CASE v_ticket.kind
               WHEN 'support' THEN p_outcome IN ('resolved', 'not_resolved')
               WHEN 'complaint' THEN p_outcome IN ('upheld', 'partly_upheld', 'not_upheld')
               WHEN 'appeal' THEN p_outcome IN ('upheld', 'partly_upheld', 'not_upheld')
               WHEN 'accessibility' THEN p_outcome IN ('accommodation_agreed',
                                                       'accommodation_declined')
               WHEN 'counselling_referral' THEN p_outcome IN ('referred_to_counselling',
                                                              'referred_externally',
                                                              'support_provided')
               ELSE false
             END) THEN
    RAISE EXCEPTION 'services.outcome_invalid: the outcome does not fit the kind'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  UPDATE services.tickets t
     SET status = 'closed', outcome = p_outcome, closed_by = app.person_id(),
         row_version = t.row_version + 1
   WHERE t.tenant_id = v_ticket.tenant_id AND t.id = v_ticket.id;
  INSERT INTO services.helpdesk_events (tenant_id, ticket_id, event, actor_type, actor_id,
                                        reason_code)
  VALUES (v_ticket.tenant_id, v_ticket.id, 'closed', 'person', app.person_id(), p_outcome);
  -- A sensitive case's outcome names its kind, so it stays in the history
  -- (read only by the people who work the case), never in the audit (D15).
  PERFORM services.audit_helpdesk(
    'admin', 'services.ticket.closed',
    CASE WHEN v_ticket.sensitive THEN 'sensitive' ELSE p_outcome END,
    CASE WHEN v_ticket.sensitive THEN 'medium' ELSE 'info' END, app.person_id(), v_ticket.id,
    v_ticket.tenant_id, p_correlation_id);
END
$fn$;
COMMENT ON FUNCTION services.close_ticket(uuid, uuid, text, integer, uuid) IS
  'An agent or specialist closes a ticket with an outcome code of its kind (task 55); audited.';

-- ---------------------------------------------------------------------------
-- 9. The worker: route the sensitive cases that wait for a specialist
-- ---------------------------------------------------------------------------

-- Open sensitive cases with no current grant (nobody could take them when
-- they were raised, or their specialist lost the role), oldest first, at
-- most p_limit. Routes each it can; returns how many it routed and how many
-- still wait. Runs as app_worker without a person (no self-grant possible).
CREATE FUNCTION services.route_waiting_sensitive_cases(p_limit integer)
  RETURNS TABLE (routed_out integer, waiting_out integer)
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_ticket services.tickets;
  v_routed integer := 0;
  v_waiting integer := 0;
BEGIN
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 1000 THEN
    RAISE EXCEPTION 'services.page_invalid: the batch size is 1 to 1000'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  FOR v_ticket IN
    -- tickets_waiting_idx: the open sensitive cases of every tenant.
    SELECT t.* FROM services.tickets t
     WHERE t.tenant_id = ANY (core.tenant_subtree(app.hq_tenant_id()))
       AND t.sensitive AND t.status <> 'closed'
       -- Waiting: the newest current grant, if any, is held by someone who
       -- no longer handles sensitive cases.
       AND NOT EXISTS (SELECT 1 FROM sensitive.case_access a
                        WHERE a.tenant_id = t.tenant_id AND a.ticket_id = t.id
                          AND a.ended_at IS NULL
                          AND services.helpdesk_holds_case(t, a.person_id)
                          AND core.person_holds_sensitive_case_handle(a.person_id))
     ORDER BY t.id
     LIMIT p_limit
     FOR UPDATE SKIP LOCKED
  LOOP
    -- A grant whose holder lost the role gives no access (the staff check
    -- asks for the role and the newest grant); it stays as history, and the
    -- newer grant routed here takes over for good.
    IF services.helpdesk_route(v_ticket, NULL, false) IS NULL THEN
      v_waiting := v_waiting + 1;
    ELSE
      v_routed := v_routed + 1;
    END IF;
  END LOOP;
  RETURN QUERY SELECT v_routed, v_waiting;
END
$fn$;
COMMENT ON FUNCTION services.route_waiting_sensitive_cases(integer) IS
  'Routes open sensitive helpdesk cases without a current specialist (task 55, worker); audited per routing.';

-- ---------------------------------------------------------------------------
-- 10. Grants (they must match apps/api/src/platform/db/checks/rls-manifest.ts)
-- ---------------------------------------------------------------------------

GRANT USAGE ON SCHEMA services, sensitive, app, audit TO fn_services_helpdesk;
GRANT EXECUTE ON FUNCTION app.person_id(), app.tenant_ids(), app.hq_tenant_id(), app.uuidv7()
  TO fn_services_helpdesk;
GRANT SELECT ON services.tickets, services.helpdesk_events, services.helpdesk_activity,
  sensitive.ticket_messages, sensitive.case_access
  TO fn_services_helpdesk;
GRANT INSERT (tenant_id, person_id, activity, ticket_tenant_id, ticket_id)
  ON services.helpdesk_activity TO fn_services_helpdesk;
GRANT INSERT (tenant_id, kind, priority, dek_id, person_id, handling_tenant_id, sensitive, topic,
              about_tenant_id, related_tenant_id, related_ticket_id)
  ON services.tickets TO fn_services_helpdesk;
GRANT UPDATE (status, outcome, closed_by, row_version, handling_tenant_id, sensitive,
              assigned_to, first_responded_at)
  ON services.tickets TO fn_services_helpdesk;
GRANT INSERT (tenant_id, ticket_id, event, actor_type, actor_id, person_id, reason_code)
  ON services.helpdesk_events TO fn_services_helpdesk;
GRANT INSERT (tenant_id, ticket_id, author_person_id, author_role, body_enc)
  ON sensitive.ticket_messages TO fn_services_helpdesk;
GRANT INSERT (tenant_id, ticket_id, person_id, grant_kind, granted_by, reason_code)
  ON sensitive.case_access TO fn_services_helpdesk;
GRANT UPDATE (ended_at, ended_by, end_reason) ON sensitive.case_access
  TO fn_services_helpdesk;
-- An applicant's retry: the tenant of their own unexpired key.
GRANT SELECT (tenant_id, principal_id, key, route, expires_at) ON services.idempotency_keys
  TO fn_services_helpdesk;
CREATE POLICY helpdesk_own_key_select ON services.idempotency_keys FOR SELECT
  TO fn_services_helpdesk
  USING (principal_id = app.person_id());
-- The applicant route's tenant: the caller's own live applications only.
GRANT USAGE ON SCHEMA admissions TO fn_services_helpdesk;
GRANT SELECT (id, person_id, handling_tenant_id, status, submitted_at)
  ON admissions.applications TO fn_services_helpdesk;
CREATE POLICY helpdesk_applicant_select ON admissions.applications FOR SELECT
  TO fn_services_helpdesk
  USING (person_id = app.person_id());

-- Its audit events, on the HQ stream only (codes and IDs, D12).
GRANT INSERT (tenant_id, occurred_at, schema_version, category, action, outcome, reason_code,
              severity, actor_type, actor_id, actor_session_id, auth_method, mfa_level,
              role_grant_id, on_behalf_of_actor_id, agent_config_version_id, agent_run_id,
              target_type, target_id, target_tenant_id, acting_scope_tenant_id, request_id,
              correlation_id, route, context_key_id, src_ip_enc, user_agent_enc,
              subject_person_id, details_dek_id, details)
  ON audit.events TO fn_services_helpdesk;
CREATE POLICY events_insert_helpdesk ON audit.events FOR INSERT TO fn_services_helpdesk
  WITH CHECK (tenant_id = app.hq_tenant_id()
              AND ((category = 'admin'
                    AND action IN ('services.ticket.opened',
                                   'services.ticket.message_added',
                                   'services.ticket.assigned',
                                   'services.ticket.referred',
                                   'services.ticket.closed',
                                   'services.sensitive_case.access_granted',
                                   'services.sensitive_case.handed_over',
                                   'services.sensitive_case.unassigned'))
                   OR (category = 'data_access'
                       AND action IN ('services.ticket.listed',
                                      'services.ticket.read',
                                      'services.ticket.queue_listed',
                                      'services.sensitive_case.listed',
                                      'services.sensitive_case.read'))));

-- Privileges first: the ACL moves with the ownership.
REVOKE ALL ON FUNCTION services.my_ticket_tenant(), services.my_ticket_key_tenant(text),
  services.open_ticket(uuid, boolean, text, text, text, boolean, boolean, uuid, uuid, bytea,
                       uuid),
  services.check_open_ticket(uuid, boolean, text, text, text, boolean, boolean, uuid),
  services.my_tickets(integer, uuid, uuid), services.my_ticket(uuid, uuid),
  services.helpdesk_ticket_key(uuid, uuid, text),
  services.add_my_ticket_message(uuid, bytea, uuid),
  services.withdraw_my_ticket(uuid, integer, uuid),
  services.staff_tickets(uuid, integer, uuid, uuid), services.staff_ticket(uuid, uuid, uuid),
  services.add_staff_message(uuid, uuid, bytea, uuid),
  services.assign_ticket(uuid, uuid, uuid, integer, uuid),
  services.refer_ticket(uuid, uuid, text, integer, uuid),
  services.hand_over_case(uuid, uuid, uuid),
  services.close_ticket(uuid, uuid, text, integer, uuid),
  services.route_waiting_sensitive_cases(integer)
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION services.my_ticket_tenant(), services.my_ticket_key_tenant(text),
  services.open_ticket(uuid, boolean, text, text, text, boolean, boolean, uuid, uuid, bytea,
                       uuid),
  services.check_open_ticket(uuid, boolean, text, text, text, boolean, boolean, uuid),
  services.my_tickets(integer, uuid, uuid), services.my_ticket(uuid, uuid),
  services.helpdesk_ticket_key(uuid, uuid, text),
  services.add_my_ticket_message(uuid, bytea, uuid),
  services.withdraw_my_ticket(uuid, integer, uuid),
  services.staff_tickets(uuid, integer, uuid, uuid), services.staff_ticket(uuid, uuid, uuid),
  services.add_staff_message(uuid, uuid, bytea, uuid),
  services.assign_ticket(uuid, uuid, uuid, integer, uuid),
  services.refer_ticket(uuid, uuid, text, integer, uuid),
  services.hand_over_case(uuid, uuid, uuid),
  services.close_ticket(uuid, uuid, text, integer, uuid)
  TO app_api;
GRANT EXECUTE ON FUNCTION services.route_waiting_sensitive_cases(integer) TO app_worker;

-- ALTER ... OWNER TO needs CREATE on the schema for the new owner; granted
-- only for the hand-over and revoked right after.
GRANT CREATE ON SCHEMA services TO fn_services_helpdesk;
ALTER FUNCTION services.helpdesk_sla(text, text) OWNER TO fn_services_helpdesk;
ALTER FUNCTION services.helpdesk_topic_valid(text, text) OWNER TO fn_services_helpdesk;
ALTER FUNCTION services.guard_helpdesk_ticket_delete() OWNER TO fn_services_helpdesk;
ALTER FUNCTION services.guard_helpdesk_record_delete() OWNER TO fn_services_helpdesk;
ALTER FUNCTION services.audit_helpdesk(text, text, text, text, uuid, uuid, uuid, uuid)
  OWNER TO fn_services_helpdesk;
ALTER FUNCTION services.helpdesk_lock_person(uuid) OWNER TO fn_services_helpdesk;
ALTER FUNCTION services.helpdesk_conflicted_person(services.tickets)
  OWNER TO fn_services_helpdesk;
ALTER FUNCTION services.helpdesk_route(services.tickets, uuid, boolean)
  OWNER TO fn_services_helpdesk;
ALTER FUNCTION services.helpdesk_holds_case(services.tickets, uuid)
  OWNER TO fn_services_helpdesk;
ALTER FUNCTION services.helpdesk_staff_ticket(uuid, uuid, boolean) OWNER TO fn_services_helpdesk;
ALTER FUNCTION services.helpdesk_own_ticket(uuid, boolean) OWNER TO fn_services_helpdesk;
ALTER FUNCTION services.helpdesk_add_message(services.tickets, text, bytea, uuid)
  OWNER TO fn_services_helpdesk;
ALTER FUNCTION services.applicant_ticket_tenant() OWNER TO fn_services_helpdesk;
ALTER FUNCTION services.my_ticket_tenant() OWNER TO fn_services_helpdesk;
ALTER FUNCTION services.my_ticket_key_tenant(text) OWNER TO fn_services_helpdesk;
ALTER FUNCTION services.open_ticket(uuid, boolean, text, text, text, boolean, boolean, uuid,
                                    uuid, bytea, uuid) OWNER TO fn_services_helpdesk;
ALTER FUNCTION services.helpdesk_open_plan(uuid, boolean, text, text, text, boolean, boolean,
                                           uuid) OWNER TO fn_services_helpdesk;
ALTER FUNCTION services.check_open_ticket(uuid, boolean, text, text, text, boolean, boolean,
                                          uuid) OWNER TO fn_services_helpdesk;
ALTER FUNCTION services.my_tickets(integer, uuid, uuid) OWNER TO fn_services_helpdesk;
ALTER FUNCTION services.my_ticket(uuid, uuid) OWNER TO fn_services_helpdesk;
ALTER FUNCTION services.helpdesk_ticket_key(uuid, uuid, text) OWNER TO fn_services_helpdesk;
ALTER FUNCTION services.add_my_ticket_message(uuid, bytea, uuid) OWNER TO fn_services_helpdesk;
ALTER FUNCTION services.withdraw_my_ticket(uuid, integer, uuid) OWNER TO fn_services_helpdesk;
ALTER FUNCTION services.staff_tickets(uuid, integer, uuid, uuid) OWNER TO fn_services_helpdesk;
ALTER FUNCTION services.staff_ticket(uuid, uuid, uuid) OWNER TO fn_services_helpdesk;
ALTER FUNCTION services.add_staff_message(uuid, uuid, bytea, uuid)
  OWNER TO fn_services_helpdesk;
ALTER FUNCTION services.assign_ticket(uuid, uuid, uuid, integer, uuid)
  OWNER TO fn_services_helpdesk;
ALTER FUNCTION services.refer_ticket(uuid, uuid, text, integer, uuid)
  OWNER TO fn_services_helpdesk;
ALTER FUNCTION services.hand_over_case(uuid, uuid, uuid) OWNER TO fn_services_helpdesk;
ALTER FUNCTION services.close_ticket(uuid, uuid, text, integer, uuid)
  OWNER TO fn_services_helpdesk;
ALTER FUNCTION services.route_waiting_sensitive_cases(integer) OWNER TO fn_services_helpdesk;
REVOKE CREATE ON SCHEMA services FROM fn_services_helpdesk;
