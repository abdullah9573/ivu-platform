-- HQ emergency access review and bulk-export limits (Milestone 1 task 57;
-- SRS TEN-05: "Require purpose-bound, least-privilege HQ access; log
-- sensitive access, use time-limited break-glass approval and restrict bulk
-- exports. Emergency access expires and generates independent review
-- alert."; threat model TOP-6, Q-6; data model 2.2 `data_exports`, 4.4;
-- decision log 2026-12-17 Q-6 and 2026-12-23).
--
-- Break-glass review. A break-glass grant already needs a purpose, two
-- approvers other than the requester and an end at most 24 hours after its
-- start (core.role_grants `break_glass_rules`, core.role_grants_guard()), and
-- every permission check stops counting it at valid_to (core.has_permission(),
-- loadCallerAccess(), the OpenFGA `break_glass_active` condition). What was
-- missing is the review afterwards:
--
-- 1. core.open_break_glass_reviews() (worker, every few minutes): each
--    break-glass grant that was active (second approval given) and has ended
--    (valid_to reached, or revoked) gets exactly one review row (UNIQUE on
--    the grant), one audit event and one alert row and outbox event per
--    current security_auditor holder who may review it, so the alert fires
--    once (TEN-05 acceptance). The worker raises an operational alert when
--    nobody could be told.
-- 2. core.record_break_glass_review(): a holder of `core.break_glass.review`
--    on HQ (security_auditor, task 65) records the outcome. The reviewer is
--    never the grantee, the requester or either approver of the grant
--    (independent review; a CHECK repeats it for every writer).
--
-- Bulk-export limits. Every export through core.data_exports needs a second
-- person's approval (data model 2.2 CHECK; tasks 52 and 66 build their
-- exports on it):
--
-- 3. core.request_data_export(): the requester holds the kind's permission
--    (`finance.report.export` for `finance_report`, `core.tenant.offboard`
--    for `tenant_offboarding`) on the data's tenant through a grant that is
--    not break-glass; states a purpose code and the size (people, tenants,
--    rows); size caps (CHECK) and a rate limit per requester (10 requests and
--    3 bulk requests per rolling 24 hours, at most one open bulk request).
--    A bulk export (more than 500 people or more than one tenant, Q-6) is
--    audited with severity high and alerts every security auditor except
--    the requester; it is refused when no such auditor exists.
-- 4. core.decide_data_export(): a holder of `core.data_export.approve` on HQ
--    (privacy_officer or security_auditor) through a grant that is not
--    break-glass, never the requester, approves or rejects within 72 hours.
-- 5. core.release_data_export(): the requester's module records that the
--    approved export was produced, within 24 hours of the approval and
--    never larger than approved. An export without the second approval is
--    refused here (`core.export_not_approved`).
-- 6. core.expire_data_exports() (worker): requests past their end expire.
--
-- Every row is HQ-operational (kind G: IDs, codes and counts only, no
-- personal data); access only through the definer functions below, owned
-- by the NOLOGIN fn_core_identity, with SET search_path and schema-qualified
-- names. Messages start with a fixed code and never echo a value; audit
-- events carry codes and IDs only (AUD-5). Requests of one requester take
-- the keyed advisory lock (73868531, hashtext(requester)) so the rate limit
-- cannot race (platform/db/advisory-locks.ts, key 31).
--
-- migration-safety: allow GRANT, SECURITY_DEFINER, OWNER_TO -- reason: definer functions owned by the NOLOGIN fn_core_identity (D3), executable only by app_api, app_worker or fn_core_identity as FUNCTION_GRANTS lists, and the owner's grants on the three new tables
-- migration-safety: allow AUDIT_SCHEMA -- reason: one insert policy on audit.events for fn_core_identity limited to the HQ stream and the break-glass review and data-export actions (codes and IDs only, D12); no other statement touches the audit schema

-- ---------------------------------------------------------------------------
-- Break-glass reviews (kind G: HQ-operational, IDs and codes only)
-- ---------------------------------------------------------------------------

CREATE TABLE core.break_glass_reviews (
  id uuid PRIMARY KEY DEFAULT app.uuidv7(),
  -- The ended break-glass grant; the people around it are copied when the
  -- review opens, so the independence CHECK below holds for every writer.
  grant_tenant_id uuid NOT NULL,
  grant_id uuid NOT NULL,
  grantee_person_id uuid NOT NULL REFERENCES core.persons (id),
  requested_by uuid NOT NULL REFERENCES core.persons (id),
  approved_by uuid NOT NULL REFERENCES core.persons (id),
  second_approver_id uuid NOT NULL REFERENCES core.persons (id),
  -- When the grant stopped working: its end, or its revocation if earlier.
  ended_at timestamptz NOT NULL,
  end_reason text NOT NULL
    CONSTRAINT break_glass_reviews_end_reason_known CHECK (end_reason IN ('expired', 'revoked')),
  status text NOT NULL DEFAULT 'pending'
    CONSTRAINT break_glass_reviews_status_known CHECK (status IN ('pending', 'reviewed')),
  -- `justified`: the use matched the stated purpose; `not_justified` needs a
  -- finding code (for example `purpose_exceeded`), the only case with one,
  -- and is audited as high.
  outcome text
    CONSTRAINT break_glass_reviews_outcome_known CHECK (outcome IN ('justified', 'not_justified')),
  finding_code text
    CONSTRAINT break_glass_reviews_finding_format CHECK (finding_code ~ '^[a-z][a-z0-9_]{0,63}$'),
  reviewed_by uuid REFERENCES core.persons (id),
  reviewed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  -- One review per grant: the alert fires once (TEN-05 acceptance).
  CONSTRAINT break_glass_reviews_once UNIQUE (grant_tenant_id, grant_id),
  CONSTRAINT break_glass_reviews_grant_fk FOREIGN KEY (grant_tenant_id, grant_id)
    REFERENCES core.role_grants (tenant_id, id),
  CONSTRAINT break_glass_reviews_recorded CHECK (
    (status = 'reviewed') = (reviewed_by IS NOT NULL)
    AND (reviewed_by IS NULL) = (reviewed_at IS NULL)
    AND (reviewed_by IS NULL) = (outcome IS NULL)
    AND (outcome IS DISTINCT FROM 'not_justified' OR finding_code IS NOT NULL)
    AND (outcome = 'not_justified' OR finding_code IS NULL)),
  -- Independent review: never the grantee, the requester or an approver.
  CONSTRAINT break_glass_reviews_independent CHECK (
    reviewed_by IS NULL
    OR (reviewed_by <> grantee_person_id AND reviewed_by <> requested_by
        AND reviewed_by <> approved_by AND reviewed_by <> second_approver_id))
);
COMMENT ON TABLE core.break_glass_reviews IS
  'Independent review of each ended break-glass grant (Milestone 1 task 57, TEN-05): written only by fn_core_identity functions.';
COMMENT ON COLUMN core.break_glass_reviews.id IS 'class=internal';
COMMENT ON COLUMN core.break_glass_reviews.grant_tenant_id IS 'class=internal';
COMMENT ON COLUMN core.break_glass_reviews.grant_id IS 'class=internal';
COMMENT ON COLUMN core.break_glass_reviews.grantee_person_id IS 'class=internal';
COMMENT ON COLUMN core.break_glass_reviews.requested_by IS 'class=internal';
COMMENT ON COLUMN core.break_glass_reviews.approved_by IS 'class=internal';
COMMENT ON COLUMN core.break_glass_reviews.second_approver_id IS 'class=internal';
COMMENT ON COLUMN core.break_glass_reviews.ended_at IS 'class=internal';
COMMENT ON COLUMN core.break_glass_reviews.end_reason IS 'class=internal';
COMMENT ON COLUMN core.break_glass_reviews.status IS 'class=internal';
COMMENT ON COLUMN core.break_glass_reviews.outcome IS 'class=internal';
COMMENT ON COLUMN core.break_glass_reviews.finding_code IS 'class=internal';
COMMENT ON COLUMN core.break_glass_reviews.reviewed_by IS 'class=internal';
COMMENT ON COLUMN core.break_glass_reviews.reviewed_at IS 'class=internal';
COMMENT ON COLUMN core.break_glass_reviews.created_at IS 'class=internal';
CREATE INDEX break_glass_reviews_pending_idx ON core.break_glass_reviews (created_at)
  WHERE status = 'pending';
CREATE INDEX break_glass_reviews_grantee_idx ON core.break_glass_reviews (grantee_person_id);
CREATE INDEX break_glass_reviews_requester_idx ON core.break_glass_reviews (requested_by);
CREATE INDEX break_glass_reviews_approver_idx ON core.break_glass_reviews (approved_by);
CREATE INDEX break_glass_reviews_second_approver_idx
  ON core.break_glass_reviews (second_approver_id);
CREATE INDEX break_glass_reviews_reviewer_idx ON core.break_glass_reviews (reviewed_by);

-- ---------------------------------------------------------------------------
-- Data exports (kind G: HQ-operational, IDs, codes and counts only)
-- ---------------------------------------------------------------------------

CREATE TABLE core.data_exports (
  id uuid PRIMARY KEY DEFAULT app.uuidv7(),
  -- Whose data: one tenant, or HQ for an export across several tenants.
  tenant_id uuid NOT NULL REFERENCES core.tenants (id),
  -- What kind of export, which decides the requester's permission.
  kind text NOT NULL
    CONSTRAINT data_exports_kind_known CHECK (kind IN ('finance_report', 'tenant_offboarding')),
  -- Purpose-bound (TEN-05): a code such as `annual_report`, never free text.
  purpose_code text NOT NULL
    CONSTRAINT data_exports_purpose_format CHECK (purpose_code ~ '^[a-z][a-z0-9_]{0,63}$'),
  requested_by uuid NOT NULL REFERENCES core.persons (id),
  requested_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  -- The size the requester states, capped (size limits, TEN-05): people
  -- whose data is in it, tenants it spans, rows.
  subject_count bigint NOT NULL
    CONSTRAINT data_exports_subject_count_range CHECK (subject_count BETWEEN 0 AND 50000),
  tenant_count bigint NOT NULL
    CONSTRAINT data_exports_tenant_count_range CHECK (tenant_count BETWEEN 1 AND 500),
  row_count bigint NOT NULL
    CONSTRAINT data_exports_row_count_range CHECK (row_count BETWEEN 0 AND 500000),
  contains_personal_data boolean NOT NULL,
  -- Bulk (threat model Q-6): more than 500 people or more than one tenant.
  is_bulk boolean GENERATED ALWAYS AS (subject_count > 500 OR tenant_count > 1) STORED,
  -- `requested` -> `approved` | `rejected` | `expired`; `approved` -> `ready`
  -- | `expired`. A row past expires_at in `requested` or `approved` reads as
  -- expired until the worker marks it.
  status text NOT NULL DEFAULT 'requested'
    CONSTRAINT data_exports_status_known
    CHECK (status IN ('requested', 'approved', 'rejected', 'expired', 'ready')),
  -- The decision deadline while requested (72 hours), then the production
  -- deadline once approved (24 hours).
  expires_at timestamptz NOT NULL,
  decided_by uuid REFERENCES core.persons (id),
  decided_at timestamptz,
  -- What the requester's module actually produced, never more than approved.
  released_at timestamptz,
  released_subject_count bigint,
  released_tenant_count bigint,
  released_row_count bigint,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  -- Four-eyes (data model 2.2): an approved or rejected export names a
  -- decider who is not the requester.
  CONSTRAINT data_exports_second_person CHECK (decided_by IS NULL OR decided_by <> requested_by),
  CONSTRAINT data_exports_decided CHECK (
    (decided_by IS NULL) = (decided_at IS NULL)
    AND (status NOT IN ('approved', 'rejected', 'ready') OR decided_by IS NOT NULL)
    AND (status <> 'requested' OR decided_by IS NULL)),
  CONSTRAINT data_exports_released CHECK (
    (status = 'ready') = (released_at IS NOT NULL)
    AND (released_at IS NULL) = (released_subject_count IS NULL)
    AND (released_at IS NULL) = (released_tenant_count IS NULL)
    AND (released_at IS NULL) = (released_row_count IS NULL)
    AND (released_at IS NULL
         OR (released_subject_count BETWEEN 0 AND subject_count
             AND released_tenant_count BETWEEN 1 AND tenant_count
             AND released_row_count BETWEEN 0 AND row_count)))
);
COMMENT ON TABLE core.data_exports IS
  'Restricted exports with a second approver (Milestone 1 task 57; TEN-05, CMS-FIN-06): written only by fn_core_identity functions.';
COMMENT ON COLUMN core.data_exports.id IS 'class=internal';
COMMENT ON COLUMN core.data_exports.tenant_id IS 'class=internal';
COMMENT ON COLUMN core.data_exports.kind IS 'class=internal';
COMMENT ON COLUMN core.data_exports.purpose_code IS 'class=internal';
COMMENT ON COLUMN core.data_exports.requested_by IS 'class=internal';
COMMENT ON COLUMN core.data_exports.requested_at IS 'class=internal';
COMMENT ON COLUMN core.data_exports.subject_count IS 'class=internal';
COMMENT ON COLUMN core.data_exports.tenant_count IS 'class=internal';
COMMENT ON COLUMN core.data_exports.row_count IS 'class=internal';
COMMENT ON COLUMN core.data_exports.contains_personal_data IS 'class=internal';
COMMENT ON COLUMN core.data_exports.is_bulk IS 'class=internal';
COMMENT ON COLUMN core.data_exports.status IS 'class=internal';
COMMENT ON COLUMN core.data_exports.expires_at IS 'class=internal';
COMMENT ON COLUMN core.data_exports.decided_by IS 'class=internal';
COMMENT ON COLUMN core.data_exports.decided_at IS 'class=internal';
COMMENT ON COLUMN core.data_exports.released_at IS 'class=internal';
COMMENT ON COLUMN core.data_exports.released_subject_count IS 'class=internal';
COMMENT ON COLUMN core.data_exports.released_tenant_count IS 'class=internal';
COMMENT ON COLUMN core.data_exports.released_row_count IS 'class=internal';
COMMENT ON COLUMN core.data_exports.created_at IS 'class=internal';
-- The rate limit reads one requester's recent requests.
CREATE INDEX data_exports_requester_idx ON core.data_exports (requested_by, requested_at);
CREATE INDEX data_exports_tenant_idx ON core.data_exports (tenant_id);
CREATE INDEX data_exports_decider_idx ON core.data_exports (decided_by);
-- The worker's expiry sweep reads open exports by their end.
CREATE INDEX data_exports_open_end_idx ON core.data_exports (expires_at)
  WHERE status IN ('requested', 'approved');

-- ---------------------------------------------------------------------------
-- Alerts (kind G): one row per security auditor told about a review that
-- opened or a bulk export that was requested; the source of the email job.
-- ---------------------------------------------------------------------------

CREATE TABLE core.hq_access_alerts (
  id uuid PRIMARY KEY DEFAULT app.uuidv7(),
  kind text NOT NULL
    CONSTRAINT hq_access_alerts_kind_known CHECK (kind IN ('break_glass_review', 'bulk_export')),
  review_id uuid REFERENCES core.break_glass_reviews (id),
  export_id uuid REFERENCES core.data_exports (id),
  recipient_person_id uuid NOT NULL REFERENCES core.persons (id),
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  CONSTRAINT hq_access_alerts_subject CHECK (
    (kind = 'break_glass_review') = (review_id IS NOT NULL)
    AND (kind = 'bulk_export') = (export_id IS NOT NULL)),
  CONSTRAINT hq_access_alerts_review_once UNIQUE (review_id, recipient_person_id),
  CONSTRAINT hq_access_alerts_export_once UNIQUE (export_id, recipient_person_id)
);
COMMENT ON TABLE core.hq_access_alerts IS
  'One alert per security auditor and break-glass review or bulk export (Milestone 1 task 57); written only by fn_core_identity.';
COMMENT ON COLUMN core.hq_access_alerts.id IS 'class=internal';
COMMENT ON COLUMN core.hq_access_alerts.kind IS 'class=internal';
COMMENT ON COLUMN core.hq_access_alerts.review_id IS 'class=internal';
COMMENT ON COLUMN core.hq_access_alerts.export_id IS 'class=internal';
COMMENT ON COLUMN core.hq_access_alerts.recipient_person_id IS 'class=internal';
COMMENT ON COLUMN core.hq_access_alerts.created_at IS 'class=internal';
CREATE INDEX hq_access_alerts_recipient_idx ON core.hq_access_alerts (recipient_person_id);

GRANT SELECT, INSERT ON core.break_glass_reviews, core.data_exports, core.hq_access_alerts
  TO fn_core_identity;
GRANT UPDATE (status, outcome, finding_code, reviewed_by, reviewed_at)
  ON core.break_glass_reviews TO fn_core_identity;
GRANT UPDATE (status, expires_at, decided_by, decided_at, released_at, released_subject_count,
              released_tenant_count, released_row_count)
  ON core.data_exports TO fn_core_identity;

-- The audit events of this file, as the owner, on the HQ tenant (the HQ
-- security stream; the target tenant is in target_tenant_id).
CREATE POLICY events_insert_hq_access ON audit.events FOR INSERT TO fn_core_identity
  WITH CHECK (tenant_id = app.hq_tenant_id()
              AND ((category = 'authorization'
                    AND action IN ('core.break_glass.review_opened',
                                   'core.break_glass.reviewed'))
                   OR (category = 'data_access'
                       AND action IN ('core.data_export.requested',
                                      'core.data_export.approved',
                                      'core.data_export.rejected',
                                      'core.data_export.released',
                                      'core.data_export.expired'))));
CREATE POLICY outbox_insert_hq_access ON core.outbox FOR INSERT TO fn_core_identity
  WITH CHECK (tenant_id = app.hq_tenant_id()
              AND aggregate_type = 'core.hq_access_alert'
              AND event_type IN ('core.break_glass.review_due',
                                 'core.data_export.bulk_requested'));

-- ---------------------------------------------------------------------------
-- Shared checks (invoker rights: they run as the calling owner role)
-- ---------------------------------------------------------------------------

-- core.has_permission() without break-glass grants: a current, approved,
-- unscoped grant that is not break-glass, on an active membership and an
-- active role holding the code, on the tenant or an ancestor for an
-- inheriting role, and not suspended by a pending suspected-takeover
-- removal. Emergency access never reviews, approves or requests an export
-- (TEN-05: break-glass is for the incident, not for oversight or bulk data).
CREATE FUNCTION core.holds_standard_permission(p_person_id uuid, p_tenant_id uuid,
                                               p_permission_code text)
  RETURNS boolean
  LANGUAGE sql
  STABLE
  SET search_path = pg_catalog, pg_temp
  RETURN p_person_id IS NOT NULL AND EXISTS (
    SELECT 1
      FROM core.role_grants g
      JOIN core.memberships m ON m.tenant_id = g.tenant_id AND m.id = g.membership_id
      JOIN core.roles r ON r.id = g.role_id
      JOIN core.role_permissions rp
        ON rp.role_id = g.role_id AND rp.permission_code = p_permission_code
     WHERE m.person_id = p_person_id
       AND m.status = 'active'
       AND m.valid_from <= pg_catalog.now()
       AND (m.valid_to IS NULL OR m.valid_to > pg_catalog.now())
       AND g.status = 'approved'
       AND g.kind <> 'break_glass'
       AND g.revoked_at IS NULL
       AND g.valid_from <= pg_catalog.now()
       AND (g.valid_to IS NULL OR g.valid_to > pg_catalog.now())
       AND g.scope_object_id IS NULL
       AND r.status = 'active'
       AND NOT (r.scope_level <> 'self' AND core.privileged_grants_suspended(p_person_id))
       AND (g.tenant_id = p_tenant_id
            OR (r.inherits_down AND EXISTS (
                  SELECT 1 FROM core.tenant_closure c
                   WHERE c.ancestor_id = g.tenant_id AND c.descendant_id = p_tenant_id))));
COMMENT ON FUNCTION core.holds_standard_permission(uuid, uuid, text) IS
  'core.has_permission() without break-glass grants (Milestone 1 task 57, TEN-05).';

-- The current security auditors on HQ (a standard grant valid now), the
-- recipients of the alerts of this file.
CREATE FUNCTION core.current_security_auditors() RETURNS SETOF uuid
  LANGUAGE plpgsql
  STABLE
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  RETURN QUERY
  SELECT DISTINCT m.person_id
    FROM core.role_grants g
    JOIN core.memberships m ON m.tenant_id = g.tenant_id AND m.id = g.membership_id
    JOIN core.roles r ON r.id = g.role_id
   WHERE g.tenant_id = app.hq_tenant_id()
     AND r.code = 'security_auditor'
     AND r.status = 'active'
     AND m.status = 'active'
     AND m.valid_from <= pg_catalog.now()
     AND (m.valid_to IS NULL OR m.valid_to > pg_catalog.now())
     AND g.status = 'approved'
     AND g.kind <> 'break_glass'
     AND g.revoked_at IS NULL
     AND g.valid_from <= pg_catalog.now()
     AND (g.valid_to IS NULL OR g.valid_to > pg_catalog.now())
     AND g.scope_object_id IS NULL
     AND NOT core.privileged_grants_suspended(m.person_id);
END
$fn$;
COMMENT ON FUNCTION core.current_security_auditors() IS
  'Current security_auditor holders on HQ, the HQ access alert recipients (Milestone 1 task 57).';

-- ---------------------------------------------------------------------------
-- Break-glass review (owner fn_core_identity)
-- ---------------------------------------------------------------------------

-- Opens one review for each break-glass grant that was active and has
-- ended, at most p_limit per call, oldest end first, each with its audit
-- event and one alert row and outbox event per current security auditor who
-- may review it (never the grantee, the requester or an approver). Returns
-- the opened reviews with their number of alerts, so the worker can raise an
-- operational alert when nobody was told. The UNIQUE key makes a second
-- call, or a second worker, skip a grant already opened: the alert fires
-- once. A cross-tenant system job on HQ-operational rows; it takes no scope
-- from its caller.
CREATE FUNCTION core.open_break_glass_reviews(p_limit integer)
  RETURNS TABLE (review_id_out uuid, alerts_out integer)
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_hq uuid := app.hq_tenant_id();
  v_row record;
  v_alert uuid;
  v_alerts integer;
BEGIN
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 1000 THEN
    RAISE EXCEPTION 'core.review_limit: the batch size is 1 to 1000'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  FOR v_row IN
    INSERT INTO core.break_glass_reviews (grant_tenant_id, grant_id, grantee_person_id,
                                          requested_by, approved_by, second_approver_id,
                                          ended_at, end_reason)
    SELECT e.tenant_id, e.id, e.person_id, e.requested_by, e.approved_by, e.second_approver_id,
           e.ended_at, e.end_reason
      FROM (SELECT g.tenant_id, g.id, m.person_id, g.requested_by, g.approved_by,
                   g.second_approver_id,
                   CASE WHEN g.revoked_at IS NOT NULL AND g.revoked_at < g.valid_to
                        THEN g.revoked_at ELSE g.valid_to END AS ended_at,
                   CASE WHEN g.revoked_at IS NOT NULL AND g.revoked_at < g.valid_to
                        THEN 'revoked' ELSE 'expired' END AS end_reason
              FROM core.role_grants g
              JOIN core.memberships m ON m.tenant_id = g.tenant_id AND m.id = g.membership_id
             WHERE g.kind = 'break_glass'
               -- Active once: both approvals given (break_glass_rules).
               AND g.status IN ('approved', 'revoked')
               AND g.second_approver_id IS NOT NULL
               AND (g.valid_to <= pg_catalog.now()
                    OR (g.revoked_at IS NOT NULL AND g.revoked_at <= pg_catalog.now()))
               AND NOT EXISTS (SELECT 1 FROM core.break_glass_reviews b
                                WHERE b.grant_tenant_id = g.tenant_id AND b.grant_id = g.id)
             ORDER BY ended_at
             LIMIT p_limit) e
    ON CONFLICT ON CONSTRAINT break_glass_reviews_once DO NOTHING
    RETURNING id, grant_tenant_id, grant_id, grantee_person_id, requested_by, approved_by,
              second_approver_id, end_reason
  LOOP
    INSERT INTO audit.events (tenant_id, occurred_at, schema_version, category, action, outcome,
                              reason_code, severity, actor_type, actor_id, target_type,
                              target_id, target_tenant_id, subject_person_id)
    VALUES (v_hq, pg_catalog.now(), 1, 'authorization', 'core.break_glass.review_opened',
            'success', v_row.end_reason, 'high', 'system', NULL, 'core.role_grant',
            v_row.grant_id, v_row.grant_tenant_id, v_row.grantee_person_id);
    v_alerts := 0;
    FOR v_alert IN
      INSERT INTO core.hq_access_alerts (kind, review_id, recipient_person_id)
      SELECT 'break_glass_review', v_row.id, a.person_id
        FROM core.current_security_auditors() AS a (person_id)
       WHERE a.person_id NOT IN (v_row.grantee_person_id, v_row.requested_by, v_row.approved_by,
                                 v_row.second_approver_id)
      RETURNING id
    LOOP
      INSERT INTO core.outbox (tenant_id, actor_type, actor_id, event_type, schema_version,
                               aggregate_type, aggregate_id, payload)
      VALUES (v_hq, 'system', NULL, 'core.break_glass.review_due', 1, 'core.hq_access_alert',
              v_alert, pg_catalog.jsonb_build_object('alert_id', v_alert, 'review_id', v_row.id));
      v_alerts := v_alerts + 1;
    END LOOP;
    review_id_out := v_row.id;
    alerts_out := v_alerts;
    RETURN NEXT;
  END LOOP;
END
$fn$;
COMMENT ON FUNCTION core.open_break_glass_reviews(integer) IS
  'Worker: one review and one alert per security auditor for each ended break-glass grant (Milestone 1 task 57, TEN-05).';

-- Why the person may not review the break-glass review, or NULL when they
-- may: a standard grant holding `core.break_glass.review` on HQ, and never
-- the grantee, the requester or an approver of the grant.
CREATE FUNCTION core.break_glass_review_refusal(p_person_id uuid, p_review_id uuid)
  RETURNS text
  LANGUAGE plpgsql
  STABLE
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_review record;
BEGIN
  IF NOT core.holds_standard_permission(p_person_id, app.hq_tenant_id(),
                                        'core.break_glass.review') THEN
    RETURN 'core.permission_denied';
  END IF;
  SELECT b.grantee_person_id, b.requested_by, b.approved_by, b.second_approver_id
    INTO v_review
    FROM core.break_glass_reviews b WHERE b.id = p_review_id;
  IF NOT FOUND THEN
    RETURN 'core.review_not_found';
  END IF;
  IF p_person_id = v_review.grantee_person_id THEN
    RETURN 'core.review_by_grantee';
  END IF;
  IF p_person_id IN (v_review.requested_by, v_review.approved_by, v_review.second_approver_id) THEN
    RETURN 'core.review_by_approver';
  END IF;
  RETURN NULL;
END
$fn$;
COMMENT ON FUNCTION core.break_glass_review_refusal(uuid, uuid) IS
  'Why a person may not review a break-glass grant, or NULL (Milestone 1 task 57).';

-- Records the review as the caller (app.person_id()). Returns the review.
CREATE FUNCTION core.record_break_glass_review(p_review_id uuid, p_outcome text,
                                               p_finding_code text)
  RETURNS uuid
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_me uuid := app.person_id();
  v_refusal text;
  v_review record;
BEGIN
  IF v_me IS NULL THEN
    RAISE EXCEPTION 'core.sign_in_required: sign in first' USING ERRCODE = '42501';
  END IF;
  IF p_outcome IS NULL OR p_outcome NOT IN ('justified', 'not_justified') THEN
    RAISE EXCEPTION 'core.review_outcome_invalid: the outcome is justified or not_justified'
      USING ERRCODE = '22023';
  END IF;
  IF p_finding_code IS NOT NULL AND p_finding_code !~ '^[a-z][a-z0-9_]{0,63}$' THEN
    RAISE EXCEPTION 'core.reason_invalid: the finding is a code' USING ERRCODE = '22023';
  END IF;
  IF p_outcome = 'not_justified' AND p_finding_code IS NULL THEN
    RAISE EXCEPTION 'core.review_finding_required: a use that was not justified needs a finding'
      USING ERRCODE = '22023';
  END IF;
  -- A finding is only for a use that was not justified, so the audit
  -- event's reason code always tells the outcome.
  IF p_outcome = 'justified' AND p_finding_code IS NOT NULL THEN
    RAISE EXCEPTION 'core.review_finding_unexpected: a justified use has no finding'
      USING ERRCODE = '22023';
  END IF;
  -- The row lock first: two reviewers cannot both record.
  SELECT b.id, b.status, b.grant_id, b.grant_tenant_id, b.grantee_person_id INTO v_review
    FROM core.break_glass_reviews b WHERE b.id = p_review_id FOR UPDATE;
  v_refusal := core.break_glass_review_refusal(v_me, p_review_id);
  IF v_refusal = 'core.permission_denied' THEN
    RAISE EXCEPTION 'core.permission_denied: the caller may not review break-glass access'
      USING ERRCODE = '42501';
  ELSIF v_refusal = 'core.review_not_found' THEN
    RAISE EXCEPTION 'core.review_not_found: no such review' USING ERRCODE = '42704';
  ELSIF v_refusal = 'core.review_by_grantee' THEN
    RAISE EXCEPTION 'core.review_by_grantee: the grantee never reviews their own access'
      USING ERRCODE = '42501';
  ELSIF v_refusal = 'core.review_by_approver' THEN
    RAISE EXCEPTION 'core.review_by_approver: the requester and approvers never review the grant'
      USING ERRCODE = '42501';
  END IF;
  IF v_review.status <> 'pending' THEN
    RAISE EXCEPTION 'core.review_not_pending: the review is already recorded'
      USING ERRCODE = '55000';
  END IF;
  UPDATE core.break_glass_reviews
     SET status = 'reviewed', outcome = p_outcome, finding_code = p_finding_code,
         reviewed_by = v_me, reviewed_at = pg_catalog.now()
   WHERE id = p_review_id;
  INSERT INTO audit.events (tenant_id, occurred_at, schema_version, category, action, outcome,
                            reason_code, severity, actor_type, actor_id, target_type, target_id,
                            target_tenant_id, subject_person_id)
  VALUES (app.hq_tenant_id(), pg_catalog.now(), 1, 'authorization', 'core.break_glass.reviewed',
          'success', coalesce(p_finding_code, p_outcome),
          CASE WHEN p_outcome = 'not_justified' THEN 'high' ELSE 'info' END, 'person', v_me,
          'core.role_grant', v_review.grant_id, v_review.grant_tenant_id,
          v_review.grantee_person_id);
  RETURN p_review_id;
END
$fn$;
COMMENT ON FUNCTION core.record_break_glass_review(uuid, text, text) IS
  'Records the independent review of an ended break-glass grant (Milestone 1 task 57, TEN-05).';

-- Break-glass reviews for the staff routes: one by id, or a keyset page
-- after p_after_id (oldest first, at most 101 rows), optionally of one
-- status. Only for holders of `core.break_glass.review` on HQ. Carries the
-- grant's role, purpose and window, so the reviewer can judge the use
-- against its purpose.
CREATE FUNCTION core.break_glass_reviews_view(p_review_id uuid, p_after_id uuid, p_status text,
                                              p_limit integer)
  RETURNS TABLE (id_out uuid, grant_tenant_id_out uuid, grant_id_out uuid, role_code_out text,
                 purpose_out text, grantee_person_id_out uuid, requested_by_out uuid,
                 approved_by_out uuid, second_approver_id_out uuid, valid_from_out timestamptz,
                 valid_to_out timestamptz, ended_at_out timestamptz, end_reason_out text,
                 status_out text, outcome_out text, finding_code_out text,
                 reviewed_by_out uuid, reviewed_at_out timestamptz, created_at_out timestamptz)
  LANGUAGE plpgsql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_me uuid := app.person_id();
BEGIN
  IF NOT core.holds_standard_permission(v_me, app.hq_tenant_id(), 'core.break_glass.review') THEN
    RAISE EXCEPTION 'core.permission_denied: the caller may not read break-glass reviews'
      USING ERRCODE = '42501';
  END IF;
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 101 THEN
    RAISE EXCEPTION 'core.page_limit: the page size is 1 to 101' USING ERRCODE = '22023';
  END IF;
  RETURN QUERY
    SELECT b.id, b.grant_tenant_id, b.grant_id, r.code, g.purpose, b.grantee_person_id,
           b.requested_by, b.approved_by, b.second_approver_id, g.valid_from, g.valid_to,
           b.ended_at, b.end_reason, b.status, b.outcome, b.finding_code, b.reviewed_by,
           b.reviewed_at, b.created_at
      FROM core.break_glass_reviews b
      JOIN core.role_grants g ON g.tenant_id = b.grant_tenant_id AND g.id = b.grant_id
      JOIN core.roles r ON r.id = g.role_id
     WHERE (p_review_id IS NULL OR b.id = p_review_id)
       AND (p_after_id IS NULL OR b.id > p_after_id)
       AND (p_status IS NULL OR b.status = p_status)
     ORDER BY b.id
     LIMIT p_limit;
END
$fn$;
COMMENT ON FUNCTION core.break_glass_reviews_view(uuid, uuid, text, integer) IS
  'Break-glass reviews for holders of core.break_glass.review on HQ (Milestone 1 task 57).';

-- ---------------------------------------------------------------------------
-- Data exports (owner fn_core_identity)
-- ---------------------------------------------------------------------------

-- The permission a requester needs for each export kind, on the data's
-- tenant. NULL for an unknown kind.
CREATE FUNCTION core.data_export_permission(p_kind text) RETURNS text
  LANGUAGE sql
  IMMUTABLE
  SET search_path = pg_catalog, pg_temp
  RETURN CASE p_kind
           WHEN 'finance_report' THEN 'finance.report.export'
           WHEN 'tenant_offboarding' THEN 'core.tenant.offboard'
         END;
COMMENT ON FUNCTION core.data_export_permission(text) IS
  'The requester permission of each data-export kind (Milestone 1 task 57).';

-- Asks for an export as the caller (app.person_id()). Returns its id.
CREATE FUNCTION core.request_data_export(p_tenant_id uuid, p_kind text, p_purpose_code text,
                                         p_subject_count bigint, p_tenant_count bigint,
                                         p_row_count bigint, p_contains_personal_data boolean)
  RETURNS uuid
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_me uuid := app.person_id();
  v_hq uuid := app.hq_tenant_id();
  v_permission text := core.data_export_permission(p_kind);
  v_id uuid;
  v_bulk boolean;
  v_alert uuid;
  v_alerts integer := 0;
BEGIN
  IF v_me IS NULL THEN
    RAISE EXCEPTION 'core.sign_in_required: sign in first' USING ERRCODE = '42501';
  END IF;
  IF v_permission IS NULL THEN
    RAISE EXCEPTION 'core.export_kind_unknown: no such export kind' USING ERRCODE = '22023';
  END IF;
  IF p_purpose_code IS NULL OR p_purpose_code !~ '^[a-z][a-z0-9_]{0,63}$' THEN
    RAISE EXCEPTION 'core.reason_invalid: a purpose code is required' USING ERRCODE = '22023';
  END IF;
  IF p_contains_personal_data IS NULL OR p_subject_count IS NULL OR p_tenant_count IS NULL
     OR p_row_count IS NULL OR p_subject_count < 0 OR p_tenant_count < 1 OR p_row_count < 0 THEN
    RAISE EXCEPTION 'core.export_size_invalid: state the people, tenants and rows'
      USING ERRCODE = '22023';
  END IF;
  -- Size limits (TEN-05); the CHECKs repeat them for every writer.
  IF p_subject_count > 50000 OR p_tenant_count > 500 OR p_row_count > 500000 THEN
    RAISE EXCEPTION 'core.export_too_large: an export holds at most 50000 people, 500 tenants and 500000 rows'
      USING ERRCODE = '22023';
  END IF;
  -- An export across tenants is HQ's, kept on the HQ tenant.
  IF p_tenant_count > 1 AND p_tenant_id IS DISTINCT FROM v_hq THEN
    RAISE EXCEPTION 'core.export_scope_invalid: an export across tenants is requested on HQ'
      USING ERRCODE = '22023';
  END IF;
  IF p_tenant_id IS NULL OR NOT core.holds_standard_permission(v_me, p_tenant_id, v_permission) THEN
    RAISE EXCEPTION 'core.permission_denied: the caller may not request this export'
      USING ERRCODE = '42501';
  END IF;
  -- One requester's requests run one at a time, so the rate limit below
  -- cannot race. Keyed two-key form, class 73868531 (key 31,
  -- platform/db/advisory-locks.ts).
  PERFORM pg_catalog.pg_advisory_xact_lock(73868531, pg_catalog.hashtext(v_me::text));
  v_bulk := p_subject_count > 500 OR p_tenant_count > 1;
  -- Rate limits per requester over a rolling 24 hours (TEN-05).
  IF (SELECT count(*) FROM core.data_exports d
       WHERE d.requested_by = v_me
         AND d.requested_at > pg_catalog.now() - interval '24 hours') >= 10 THEN
    RAISE EXCEPTION 'core.export_rate_limited: at most 10 export requests per 24 hours'
      USING ERRCODE = '55000';
  END IF;
  IF v_bulk AND (SELECT count(*) FROM core.data_exports d
                  WHERE d.requested_by = v_me AND d.is_bulk
                    AND d.requested_at > pg_catalog.now() - interval '24 hours') >= 3 THEN
    RAISE EXCEPTION 'core.export_rate_limited: at most 3 bulk export requests per 24 hours'
      USING ERRCODE = '55000';
  END IF;
  IF v_bulk AND EXISTS (SELECT 1 FROM core.data_exports d
                         WHERE d.requested_by = v_me AND d.is_bulk
                           AND d.status IN ('requested', 'approved')
                           AND d.expires_at > pg_catalog.now()) THEN
    RAISE EXCEPTION 'core.export_bulk_open: finish or let expire the open bulk export first'
      USING ERRCODE = '55000';
  END IF;
  INSERT INTO core.data_exports (tenant_id, kind, purpose_code, requested_by, subject_count,
                                 tenant_count, row_count, contains_personal_data, expires_at)
  VALUES (p_tenant_id, p_kind, p_purpose_code, v_me, p_subject_count, p_tenant_count,
          p_row_count, p_contains_personal_data, pg_catalog.now() + interval '72 hours')
  RETURNING id INTO v_id;
  INSERT INTO audit.events (tenant_id, occurred_at, schema_version, category, action, outcome,
                            reason_code, severity, actor_type, actor_id, target_type, target_id,
                            target_tenant_id)
  VALUES (v_hq, pg_catalog.now(), 1, 'data_access', 'core.data_export.requested', 'success',
          p_purpose_code, CASE WHEN v_bulk THEN 'high' ELSE 'info' END, 'person', v_me,
          'core.data_export', v_id, p_tenant_id);
  -- A bulk export alerts every security auditor (threat model Q-6), never
  -- the requester.
  IF v_bulk THEN
    FOR v_alert IN
      INSERT INTO core.hq_access_alerts (kind, export_id, recipient_person_id)
      SELECT 'bulk_export', v_id, a.person_id
        FROM core.current_security_auditors() AS a (person_id)
       WHERE a.person_id <> v_me
      RETURNING id
    LOOP
      INSERT INTO core.outbox (tenant_id, actor_type, actor_id, event_type, schema_version,
                               aggregate_type, aggregate_id, payload)
      VALUES (v_hq, 'person', v_me, 'core.data_export.bulk_requested', 1, 'core.hq_access_alert',
              v_alert, pg_catalog.jsonb_build_object('alert_id', v_alert, 'export_id', v_id));
      v_alerts := v_alerts + 1;
    END LOOP;
    -- Fail closed: a bulk export nobody independent is told about is never
    -- requested (Q-6; security review of task 57). The whole request rolls
    -- back.
    IF v_alerts = 0 THEN
      RAISE EXCEPTION 'core.export_no_auditor: no independent security auditor can be told of this bulk export'
        USING ERRCODE = '55000';
    END IF;
  END IF;
  RETURN v_id;
END
$fn$;
COMMENT ON FUNCTION core.request_data_export(uuid, text, text, bigint, bigint, bigint, boolean) IS
  'Asks for a restricted export, size- and rate-limited; bulk exports alert security auditors (Milestone 1 task 57, TEN-05).';

-- Approves (p_approve) or rejects an export as the caller: a holder of
-- `core.data_export.approve` on HQ through a standard grant, never the
-- requester, before the 72-hour end by the clock at the write. An approval
-- gives the requester 24 hours to produce the export. Returns the export.
CREATE FUNCTION core.decide_data_export(p_export_id uuid, p_approve boolean)
  RETURNS uuid
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_me uuid := app.person_id();
  v_export record;
BEGIN
  IF v_me IS NULL THEN
    RAISE EXCEPTION 'core.sign_in_required: sign in first' USING ERRCODE = '42501';
  END IF;
  IF p_approve IS NULL THEN
    RAISE EXCEPTION 'core.export_decision_invalid: approve or reject' USING ERRCODE = '22023';
  END IF;
  IF NOT core.holds_standard_permission(v_me, app.hq_tenant_id(), 'core.data_export.approve') THEN
    RAISE EXCEPTION 'core.permission_denied: the caller may not decide exports'
      USING ERRCODE = '42501';
  END IF;
  SELECT d.id, d.status, d.requested_by, d.expires_at, d.tenant_id, d.is_bulk INTO v_export
    FROM core.data_exports d WHERE d.id = p_export_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'core.export_not_found: no such export' USING ERRCODE = '42704';
  END IF;
  IF v_export.requested_by = v_me THEN
    RAISE EXCEPTION 'core.export_approver_is_requester: the requester never decides their own export'
      USING ERRCODE = '42501';
  END IF;
  IF v_export.status <> 'requested' THEN
    RAISE EXCEPTION 'core.export_not_pending: the export is already decided'
      USING ERRCODE = '55000';
  END IF;
  -- The clock at the write, after the row lock (as 20261222000100).
  IF v_export.expires_at <= pg_catalog.clock_timestamp() THEN
    RAISE EXCEPTION 'core.export_expired: the request has expired' USING ERRCODE = '55000';
  END IF;
  UPDATE core.data_exports
     SET status = CASE WHEN p_approve THEN 'approved' ELSE 'rejected' END,
         decided_by = v_me, decided_at = pg_catalog.now(),
         expires_at = CASE WHEN p_approve THEN pg_catalog.now() + interval '24 hours'
                           ELSE expires_at END
   WHERE id = p_export_id;
  INSERT INTO audit.events (tenant_id, occurred_at, schema_version, category, action, outcome,
                            reason_code, severity, actor_type, actor_id, target_type, target_id,
                            target_tenant_id)
  VALUES (app.hq_tenant_id(), pg_catalog.now(), 1, 'data_access',
          CASE WHEN p_approve THEN 'core.data_export.approved' ELSE 'core.data_export.rejected' END,
          'success', CASE WHEN v_export.is_bulk THEN 'bulk' ELSE 'standard' END,
          CASE WHEN v_export.is_bulk THEN 'high' ELSE 'info' END, 'person', v_me,
          'core.data_export', p_export_id, v_export.tenant_id);
  RETURN p_export_id;
END
$fn$;
COMMENT ON FUNCTION core.decide_data_export(uuid, boolean) IS
  'Second-person approval or rejection of a restricted export (Milestone 1 task 57, TEN-05).';

-- Records, as the requester, that the approved export was produced: never
-- without the second approval, never after the 24-hour production end, and
-- never larger than approved (people, tenants, rows). The requesting
-- module calls it in the transaction that stores the package. Returns the
-- export.
CREATE FUNCTION core.release_data_export(p_export_id uuid, p_subject_count bigint,
                                         p_tenant_count bigint, p_row_count bigint)
  RETURNS uuid
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_me uuid := app.person_id();
  v_export record;
BEGIN
  IF v_me IS NULL THEN
    RAISE EXCEPTION 'core.sign_in_required: sign in first' USING ERRCODE = '42501';
  END IF;
  SELECT d.id, d.status, d.requested_by, d.expires_at, d.tenant_id, d.kind, d.subject_count,
         d.tenant_count, d.row_count
    INTO v_export
    FROM core.data_exports d WHERE d.id = p_export_id FOR UPDATE;
  -- Someone else's export is not found: nobody learns it exists.
  IF NOT FOUND OR v_export.requested_by <> v_me THEN
    RAISE EXCEPTION 'core.export_not_found: no such export' USING ERRCODE = '42704';
  END IF;
  -- The requester must still hold the kind's permission.
  IF NOT core.holds_standard_permission(v_me, v_export.tenant_id,
                                        core.data_export_permission(v_export.kind)) THEN
    RAISE EXCEPTION 'core.permission_denied: the caller may no longer export'
      USING ERRCODE = '42501';
  END IF;
  IF v_export.status <> 'approved' THEN
    RAISE EXCEPTION 'core.export_not_approved: an export needs a second person''s approval first'
      USING ERRCODE = '55000';
  END IF;
  IF v_export.expires_at <= pg_catalog.clock_timestamp() THEN
    RAISE EXCEPTION 'core.export_expired: the approval has expired' USING ERRCODE = '55000';
  END IF;
  IF p_subject_count IS NULL OR p_tenant_count IS NULL OR p_row_count IS NULL
     OR p_subject_count < 0 OR p_tenant_count < 1 OR p_row_count < 0 THEN
    RAISE EXCEPTION 'core.export_size_invalid: state the people, tenants and rows'
      USING ERRCODE = '22023';
  END IF;
  IF p_subject_count > v_export.subject_count OR p_tenant_count > v_export.tenant_count
     OR p_row_count > v_export.row_count THEN
    RAISE EXCEPTION 'core.export_larger_than_approved: the export is larger than approved'
      USING ERRCODE = '22023';
  END IF;
  UPDATE core.data_exports
     SET status = 'ready', released_at = pg_catalog.now(),
         released_subject_count = p_subject_count, released_tenant_count = p_tenant_count,
         released_row_count = p_row_count
   WHERE id = p_export_id;
  INSERT INTO audit.events (tenant_id, occurred_at, schema_version, category, action, outcome,
                            reason_code, actor_type, actor_id, target_type, target_id,
                            target_tenant_id)
  VALUES (app.hq_tenant_id(), pg_catalog.now(), 1, 'data_access', 'core.data_export.released',
          'success', v_export.kind, 'person', v_me, 'core.data_export', p_export_id,
          v_export.tenant_id);
  RETURN p_export_id;
END
$fn$;
COMMENT ON FUNCTION core.release_data_export(uuid, bigint, bigint, bigint) IS
  'The requester records an approved export as produced, within its approval and size (Milestone 1 task 57, TEN-05).';

-- Exports for the staff routes: one by id, or a keyset page after
-- p_after_id (oldest first, at most 101 rows), optionally of one status. A
-- holder of `core.data_export.approve` on HQ sees every export; anyone else
-- only the exports they requested. An open export past its end reads as
-- expired.
CREATE FUNCTION core.data_exports_view(p_export_id uuid, p_after_id uuid, p_status text,
                                       p_limit integer)
  RETURNS TABLE (id_out uuid, tenant_id_out uuid, kind_out text, purpose_code_out text,
                 requested_by_out uuid, requested_at_out timestamptz, subject_count_out bigint,
                 tenant_count_out bigint, row_count_out bigint,
                 contains_personal_data_out boolean, is_bulk_out boolean, status_out text,
                 expires_at_out timestamptz, decided_by_out uuid, decided_at_out timestamptz,
                 released_at_out timestamptz, released_subject_count_out bigint,
                 released_tenant_count_out bigint, released_row_count_out bigint)
  LANGUAGE plpgsql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_me uuid := app.person_id();
  v_all boolean;
BEGIN
  IF v_me IS NULL THEN
    RAISE EXCEPTION 'core.permission_denied: sign in first' USING ERRCODE = '42501';
  END IF;
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 101 THEN
    RAISE EXCEPTION 'core.page_limit: the page size is 1 to 101' USING ERRCODE = '22023';
  END IF;
  v_all := core.holds_standard_permission(v_me, app.hq_tenant_id(), 'core.data_export.approve');
  RETURN QUERY
    SELECT d.id, d.tenant_id, d.kind, d.purpose_code, d.requested_by, d.requested_at,
           d.subject_count, d.tenant_count, d.row_count, d.contains_personal_data, d.is_bulk,
           CASE WHEN d.status IN ('requested', 'approved') AND d.expires_at <= pg_catalog.now()
                THEN 'expired' ELSE d.status END,
           d.expires_at, d.decided_by, d.decided_at, d.released_at, d.released_subject_count,
           d.released_tenant_count, d.released_row_count
      FROM core.data_exports d
     WHERE (v_all OR d.requested_by = v_me)
       AND (p_export_id IS NULL OR d.id = p_export_id)
       AND (p_after_id IS NULL OR d.id > p_after_id)
       AND (p_status IS NULL
            OR (CASE WHEN d.status IN ('requested', 'approved')
                          AND d.expires_at <= pg_catalog.now()
                     THEN 'expired' ELSE d.status END) = p_status)
     ORDER BY d.id
     LIMIT p_limit;
END
$fn$;
COMMENT ON FUNCTION core.data_exports_view(uuid, uuid, text, integer) IS
  'Restricted exports: all for approvers, their own for requesters (Milestone 1 task 57).';

-- Marks at most p_limit open exports past their end expired, oldest first,
-- each with its audit event (actor `system`), and returns how many.
CREATE FUNCTION core.expire_data_exports(p_limit integer)
  RETURNS integer
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_hq uuid := app.hq_tenant_id();
  v_row record;
  v_count integer := 0;
BEGIN
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 1000 THEN
    RAISE EXCEPTION 'core.expiry_limit: the batch size is 1 to 1000'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  FOR v_row IN
    UPDATE core.data_exports d
       SET status = 'expired'
     WHERE d.id IN (SELECT e.id FROM core.data_exports e
                     WHERE e.status IN ('requested', 'approved')
                       AND e.expires_at <= pg_catalog.now()
                     ORDER BY e.expires_at
                     LIMIT p_limit
                     FOR UPDATE SKIP LOCKED)
    RETURNING d.id, d.tenant_id, d.decided_by
  LOOP
    INSERT INTO audit.events (tenant_id, occurred_at, schema_version, category, action, outcome,
                              reason_code, actor_type, actor_id, target_type, target_id,
                              target_tenant_id)
    VALUES (v_hq, pg_catalog.now(), 1, 'data_access', 'core.data_export.expired', 'success',
            CASE WHEN v_row.decided_by IS NULL THEN 'expired_unanswered'
                 ELSE 'expired_unreleased' END,
            'system', NULL, 'core.data_export', v_row.id, v_row.tenant_id);
    v_count := v_count + 1;
  END LOOP;
  RETURN v_count;
END
$fn$;
COMMENT ON FUNCTION core.expire_data_exports(integer) IS
  'Worker expiry sweep of exports past their decision or production end, audited (Milestone 1 task 57).';

-- ---------------------------------------------------------------------------
-- Alert reads for the email job (owner fn_core_identity, app_worker)
-- ---------------------------------------------------------------------------

-- The alert's kind, review or export, recipient, whether the recipient still
-- holds security_auditor on HQ, and for an export its size. No row for an
-- unknown alert.
CREATE FUNCTION core.hq_access_alert(p_alert_id uuid)
  RETURNS TABLE (kind_out text, review_id_out uuid, export_id_out uuid,
                 recipient_person_id_out uuid, recipient_current_out boolean,
                 subject_count_out bigint, tenant_count_out bigint)
  LANGUAGE plpgsql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  RETURN QUERY
    SELECT a.kind, a.review_id, a.export_id, a.recipient_person_id,
           EXISTS (SELECT 1 FROM core.current_security_auditors() AS s (person_id)
                    WHERE s.person_id = a.recipient_person_id),
           d.subject_count, d.tenant_count
      FROM core.hq_access_alerts a
      LEFT JOIN core.data_exports d ON d.id = a.export_id
     WHERE a.id = p_alert_id;
END
$fn$;
COMMENT ON FUNCTION core.hq_access_alert(uuid) IS
  'Source of an HQ access alert email: kind, subject, recipient and whether they still audit (Milestone 1 task 57).';

-- The encrypted email of an alert's recipient, for the email job at send
-- time, only while they still hold security_auditor on HQ (bootstrap
-- holders have no staff link, as in core.privileged_removal_alert_address()).
CREATE FUNCTION core.hq_access_alert_address(p_alert_id uuid)
  RETURNS TABLE (dek_id_out uuid, email_enc_out bytea)
  LANGUAGE plpgsql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  RETURN QUERY
    SELECT p.dek_id, p.email_enc
      FROM core.hq_access_alert(p_alert_id) a
      JOIN core.person_pii p ON p.person_id = a.recipient_person_id_out
     WHERE a.recipient_current_out;
END
$fn$;
COMMENT ON FUNCTION core.hq_access_alert_address(uuid) IS
  'Encrypted email of a current HQ access alert recipient, for the email job (Milestone 1 task 57).';

-- ---------------------------------------------------------------------------
-- Execute rights (FUNCTION_GRANTS) and ownership. Privileges first: the ACL
-- moves with the ownership.
-- ---------------------------------------------------------------------------

REVOKE ALL ON FUNCTION
  core.holds_standard_permission(uuid, uuid, text),
  core.current_security_auditors(),
  core.open_break_glass_reviews(integer),
  core.break_glass_review_refusal(uuid, uuid),
  core.record_break_glass_review(uuid, text, text),
  core.break_glass_reviews_view(uuid, uuid, text, integer),
  core.data_export_permission(text),
  core.request_data_export(uuid, text, text, bigint, bigint, bigint, boolean),
  core.decide_data_export(uuid, boolean),
  core.release_data_export(uuid, bigint, bigint, bigint),
  core.data_exports_view(uuid, uuid, text, integer),
  core.expire_data_exports(integer),
  core.hq_access_alert(uuid),
  core.hq_access_alert_address(uuid)
  FROM PUBLIC;
-- The shared checks run only inside the fn_core_identity functions.
GRANT EXECUTE ON FUNCTION
  core.holds_standard_permission(uuid, uuid, text),
  core.current_security_auditors(),
  core.break_glass_review_refusal(uuid, uuid),
  core.data_export_permission(text)
  TO fn_core_identity;
GRANT EXECUTE ON FUNCTION
  core.record_break_glass_review(uuid, text, text),
  core.break_glass_reviews_view(uuid, uuid, text, integer),
  core.request_data_export(uuid, text, text, bigint, bigint, bigint, boolean),
  core.decide_data_export(uuid, boolean),
  core.release_data_export(uuid, bigint, bigint, bigint),
  core.data_exports_view(uuid, uuid, text, integer)
  TO app_api;
GRANT EXECUTE ON FUNCTION
  core.open_break_glass_reviews(integer),
  core.expire_data_exports(integer),
  core.hq_access_alert(uuid),
  core.hq_access_alert_address(uuid)
  TO app_worker;

-- ALTER ... OWNER TO needs CREATE on the schema for the new owner; granted
-- only for the hand-over and revoked right after.
GRANT CREATE ON SCHEMA core TO fn_core_identity;
ALTER FUNCTION core.open_break_glass_reviews(integer) OWNER TO fn_core_identity;
ALTER FUNCTION core.record_break_glass_review(uuid, text, text) OWNER TO fn_core_identity;
ALTER FUNCTION core.break_glass_reviews_view(uuid, uuid, text, integer) OWNER TO fn_core_identity;
ALTER FUNCTION core.request_data_export(uuid, text, text, bigint, bigint, bigint, boolean)
  OWNER TO fn_core_identity;
ALTER FUNCTION core.decide_data_export(uuid, boolean) OWNER TO fn_core_identity;
ALTER FUNCTION core.release_data_export(uuid, bigint, bigint, bigint) OWNER TO fn_core_identity;
ALTER FUNCTION core.data_exports_view(uuid, uuid, text, integer) OWNER TO fn_core_identity;
ALTER FUNCTION core.expire_data_exports(integer) OWNER TO fn_core_identity;
ALTER FUNCTION core.hq_access_alert(uuid) OWNER TO fn_core_identity;
ALTER FUNCTION core.hq_access_alert_address(uuid) OWNER TO fn_core_identity;
REVOKE CREATE ON SCHEMA core FROM fn_core_identity;
