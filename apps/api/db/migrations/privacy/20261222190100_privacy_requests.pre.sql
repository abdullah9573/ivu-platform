-- Data-subject requests, retention rules, legal holds and export packages
-- (Milestone 1 task 46, go-live gate (c); SRS SEC-08, TEN-06; database
-- design D3, D8, D9, D14; data model 2.3; milestone Decisions 38 and Q-33;
-- decision log 2026-12-22).
--
-- privacy.retention_rules     kind R: retention per data category, versioned,
--                             from apps/api/refdata/privacy.json. Every pilot
--                             row is marked `legal_review = 'pending'` until
--                             legal confirms it per country.
-- privacy.dsr_requests        kind T on the HQ tenant: access (export),
--                             rectification and erasure requests with their
--                             deadline, identity check, second approver and
--                             outcome. Made by the signed-in person; a
--                             privacy officer may record one for someone
--                             else, which a second officer must accept.
-- privacy.dsr_tasks           kind T: the erasure plan, one row per target
--                             (module or outside system): erased, shredded
--                             or kept under a lawful retention exception
--                             (the retention rule it follows). The tasks
--                             are the deletion evidence.
-- privacy.dsr_exports         kind T: the export package of an access
--                             request, encrypted under the subject's person
--                             key, with its redaction record (category,
--                             field, legal exemption, count; never a value).
-- privacy.dsr_export_links    kind T: short-lived, single-use download links,
--                             each for the subject's own account only.
-- privacy.legal_holds         kind T on the HQ tenant: a hold on a person or
--                             a tenant stops erasure and retention purges;
--                             its release needs a second officer.
-- privacy.status_history      kind T, append-only: the timeline of requests
--                             and holds (D8), written only by a definer
--                             trigger.
-- privacy.idempotency_keys    the module's own keys (D9, D13).
--
-- Only a privacy officer (`privacy.dsr.manage`, `privacy.legal_hold.manage`)
-- decides; an export is approved by a second person holding
-- `core.data_export.approve` (privacy officer or security auditor). The
-- guards below hold every step and every four-eyes rule for every writer
-- (requester, preparer, approver and subject are different people). Holds,
-- erasure approval, key destruction and retention purges serialise on the
-- privacy holds lock (advisory key 24), so a hold placed while one of them
-- runs is either seen or waits.
--
-- Squawk: version numbers, months, sizes and row versions are small bounded
-- integers, and an HTTP status is not a key.
-- squawk-ignore-file prefer-bigint-over-int, prefer-bigint-over-smallint
--
-- migration-safety: allow AUDIT_SCHEMA -- reason: nothing here names the audit schema; the text gate reads the trigger clauses (BEFORE UPDATE OR DELETE, TRUNCATE) and the functions' assignments as unqualified DML in a file whose functions set search_path; every table is schema-qualified
-- migration-safety: allow GRANT, SECURITY_DEFINER, OWNER_TO -- reason: exact grants of the RLS manifest entries (app_api writes the declared columns under per-command and self policies; app_refdata_sync writes the retention rules; the NOLOGIN fn_privacy_requests writes the timeline and answers core's erasure and export checks; the NOLOGIN fn_privacy_retention purges expired keys and export packages); the definers are handed to those owners after their triggers exist

-- ---------------------------------------------------------------------------
-- Retention rules (kind R)
-- ---------------------------------------------------------------------------

CREATE TABLE privacy.retention_rules (
  id uuid PRIMARY KEY,
  data_category text NOT NULL
    CONSTRAINT retention_rules_category_format CHECK (data_category ~ '^[a-z][a-z0-9_]{0,63}$'),
  -- NULL: the default for every country; a country row wins (TEN-06).
  country_code text CONSTRAINT retention_rules_country_format CHECK (country_code ~ '^[A-Z]{2}$'),
  version_no integer NOT NULL CONSTRAINT retention_rules_version_positive CHECK (version_no >= 1),
  legal_basis text NOT NULL CONSTRAINT retention_rules_legal_basis_known CHECK (legal_basis IN (
    'consent', 'contract', 'legal_obligation', 'legitimate_interest', 'vital_interest',
    'public_task')),
  -- How long after the trigger event the data is kept; NULL: permanently.
  keep_for_months integer
    CONSTRAINT retention_rules_keep_for_range CHECK (keep_for_months BETWEEN 1 AND 1200),
  trigger_event text NOT NULL CONSTRAINT retention_rules_trigger_known CHECK (trigger_event IN (
    'created', 'course_end', 'graduation', 'withdrawal', 'last_activity', 'contract_end',
    'conversion', 'closed')),
  action text NOT NULL
    CONSTRAINT retention_rules_action_known
    CHECK (action IN ('delete', 'anonymise', 'shred', 'archive', 'keep')),
  -- Pilot defaults stay `pending` until legal confirms them per country
  -- (Decisions 38); a confirmed period is a new version.
  legal_review text NOT NULL
    CONSTRAINT retention_rules_legal_review_known CHECK (legal_review IN ('pending', 'confirmed')),
  valid_from date NOT NULL,
  status text NOT NULL CONSTRAINT retention_rules_status_known CHECK (status IN ('published', 'retired')),
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  CONSTRAINT retention_rules_version_unique
    UNIQUE NULLS NOT DISTINCT (data_category, country_code, version_no),
  -- Permanent data is kept; data with a period leaves by an action.
  CONSTRAINT retention_rules_permanent_keep CHECK ((keep_for_months IS NULL) = (action = 'keep'))
);
COMMENT ON TABLE privacy.retention_rules IS
  'Retention per data category, versioned (SEC-08, TEN-06; data model 2.3); pilot defaults pending legal review.';
COMMENT ON COLUMN privacy.retention_rules.id IS 'class=public';
COMMENT ON COLUMN privacy.retention_rules.data_category IS 'class=public';
COMMENT ON COLUMN privacy.retention_rules.country_code IS 'class=public';
COMMENT ON COLUMN privacy.retention_rules.version_no IS 'class=public';
COMMENT ON COLUMN privacy.retention_rules.legal_basis IS 'class=public';
COMMENT ON COLUMN privacy.retention_rules.keep_for_months IS 'class=public';
COMMENT ON COLUMN privacy.retention_rules.trigger_event IS 'class=public';
COMMENT ON COLUMN privacy.retention_rules.action IS 'class=public';
COMMENT ON COLUMN privacy.retention_rules.legal_review IS 'class=public';
COMMENT ON COLUMN privacy.retention_rules.valid_from IS 'class=public';
COMMENT ON COLUMN privacy.retention_rules.status IS 'class=public';
COMMENT ON COLUMN privacy.retention_rules.created_at IS 'class=internal';

-- A published rule never changes; a correction is a new version.
CREATE TRIGGER refdata_immutable BEFORE UPDATE OR DELETE ON privacy.retention_rules
  FOR EACH ROW EXECUTE FUNCTION app.refuse_refdata_change('status:retire');
CREATE TRIGGER refdata_no_truncate BEFORE TRUNCATE ON privacy.retention_rules
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_refdata_change();

-- ---------------------------------------------------------------------------
-- Data-subject requests
-- ---------------------------------------------------------------------------

CREATE TABLE privacy.dsr_requests (
  -- Always the HQ tenant: HQ answers every request (the controller of the
  -- global identity, D14); the subject reads their own rows by self policy.
  tenant_id uuid NOT NULL CONSTRAINT dsr_requests_hq_tenant CHECK (tenant_id = app.hq_tenant_id()),
  id uuid NOT NULL DEFAULT app.uuidv7(),
  -- The person the request is about (core.persons, loose, D9).
  subject_person_id uuid NOT NULL,
  -- The signed-in person who made it (set by the guard): the subject, or a
  -- privacy officer recording a request received another way.
  requested_by uuid NOT NULL,
  kind text NOT NULL CONSTRAINT dsr_requests_kind_known CHECK (kind IN ('access', 'rectify', 'erase')),
  -- What a rectification is about: field codes only, never the values.
  rectify_fields text[],
  received_via text NOT NULL
    CONSTRAINT dsr_requests_received_via_known
    CHECK (received_via IN ('self_service', 'email', 'post', 'phone', 'in_person')),
  received_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  -- The answer deadline (one month; extended once, at most three months in
  -- all; per-country periods pending legal review). Set by the guard.
  due_at timestamptz NOT NULL,
  extended_at timestamptz,
  extension_reason_code text
    CONSTRAINT dsr_requests_extension_reason_format
    CHECK (extension_reason_code ~ '^[a-z][a-z0-9_]{0,63}$'),
  -- The second officer who accepted a request recorded for someone else.
  intake_approved_by uuid,
  intake_approved_at timestamptz,
  identity_verified_at timestamptz,
  verified_by uuid,
  verification_method text
    CONSTRAINT dsr_requests_verification_method_known
    CHECK (verification_method IN ('signed_in_account', 'document_check', 'video_call', 'in_person')),
  status text NOT NULL DEFAULT 'received'
    CONSTRAINT dsr_requests_status_known CHECK (status IN (
      'received', 'in_progress', 'awaiting_approval', 'approved', 'completed', 'rejected')),
  -- The officer who verified, prepared the export or planned the erasure.
  handled_by uuid,
  -- The second person: export approver (core.data_export.approve) or
  -- erasure approver (privacy.dsr.manage).
  approved_by uuid,
  approved_at timestamptz,
  outcome text CONSTRAINT dsr_requests_outcome_known
    CHECK (outcome IN ('exported', 'rectified', 'erased', 'erased_with_exceptions')),
  refusal_basis text CONSTRAINT dsr_requests_refusal_format CHECK (refusal_basis ~ '^[a-z][a-z0-9_]{0,63}$'),
  completed_at timestamptz,
  -- Squawk: row_version is the D8 optimistic-lock counter, not a key.
  row_version integer NOT NULL DEFAULT 1 CONSTRAINT dsr_requests_row_version_positive CHECK (row_version > 0),
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (tenant_id, id),
  -- A request made by its subject comes through self-service; one made by
  -- someone else never does.
  CONSTRAINT dsr_requests_on_behalf
    CHECK ((requested_by = subject_person_id) = (received_via = 'self_service')),
  CONSTRAINT dsr_requests_rectify_fields CHECK (
    (kind = 'rectify') = (rectify_fields IS NOT NULL)
    AND (rectify_fields IS NULL OR (
      pg_catalog.cardinality(rectify_fields) BETWEEN 1 AND 10
      AND rectify_fields <@ ARRAY['given_name', 'family_name', 'preferred_name', 'date_of_birth',
                                  'email', 'phone', 'address', 'nationality', 'other']::text[]))),
  CONSTRAINT dsr_requests_deadline
    CHECK (due_at > received_at AND due_at <= received_at + interval '90 days'),
  CONSTRAINT dsr_requests_extension_pair
    CHECK ((extended_at IS NULL) = (extension_reason_code IS NULL)),
  -- Four eyes on the intake of a request recorded for someone else.
  CONSTRAINT dsr_requests_intake CHECK (
    (intake_approved_by IS NULL) = (intake_approved_at IS NULL)
    AND (intake_approved_by IS NULL
         OR (intake_approved_by <> requested_by AND intake_approved_by <> subject_person_id))),
  CONSTRAINT dsr_requests_verified CHECK (
    (identity_verified_at IS NULL) = (verified_by IS NULL)
    AND (identity_verified_at IS NULL) = (verification_method IS NULL)),
  -- Nobody handles or approves a request about themself.
  CONSTRAINT dsr_requests_handler_not_subject CHECK (handled_by <> subject_person_id),
  -- Four eyes on approval: approver, preparer, requester and subject differ.
  CONSTRAINT dsr_requests_approval CHECK (
    (approved_by IS NULL) = (approved_at IS NULL)
    AND (approved_by IS NULL OR (
      approved_by <> subject_person_id AND approved_by <> requested_by
      AND approved_by IS DISTINCT FROM handled_by))),
  CONSTRAINT dsr_requests_rejected CHECK ((status = 'rejected') = (refusal_basis IS NOT NULL)),
  CONSTRAINT dsr_requests_closed CHECK (
    (status IN ('completed', 'rejected')) = (completed_at IS NOT NULL)
    AND (status = 'completed') = (outcome IS NOT NULL))
);
COMMENT ON TABLE privacy.dsr_requests IS
  'Data-subject requests (access, rectification, erasure) with deadline, identity check, second approver and outcome (SEC-08, data model 2.3).';
COMMENT ON COLUMN privacy.dsr_requests.tenant_id IS 'class=internal';
COMMENT ON COLUMN privacy.dsr_requests.id IS 'class=internal';
COMMENT ON COLUMN privacy.dsr_requests.subject_person_id IS 'class=internal';
COMMENT ON COLUMN privacy.dsr_requests.requested_by IS 'class=internal';
COMMENT ON COLUMN privacy.dsr_requests.kind IS 'class=internal';
COMMENT ON COLUMN privacy.dsr_requests.rectify_fields IS 'class=internal';
COMMENT ON COLUMN privacy.dsr_requests.received_via IS 'class=internal';
COMMENT ON COLUMN privacy.dsr_requests.received_at IS 'class=internal';
COMMENT ON COLUMN privacy.dsr_requests.due_at IS 'class=internal';
COMMENT ON COLUMN privacy.dsr_requests.extended_at IS 'class=internal';
COMMENT ON COLUMN privacy.dsr_requests.extension_reason_code IS 'class=internal';
COMMENT ON COLUMN privacy.dsr_requests.intake_approved_by IS 'class=internal';
COMMENT ON COLUMN privacy.dsr_requests.intake_approved_at IS 'class=internal';
COMMENT ON COLUMN privacy.dsr_requests.identity_verified_at IS 'class=internal';
COMMENT ON COLUMN privacy.dsr_requests.verified_by IS 'class=internal';
COMMENT ON COLUMN privacy.dsr_requests.verification_method IS 'class=internal';
COMMENT ON COLUMN privacy.dsr_requests.status IS 'class=internal';
COMMENT ON COLUMN privacy.dsr_requests.handled_by IS 'class=internal';
COMMENT ON COLUMN privacy.dsr_requests.approved_by IS 'class=internal';
COMMENT ON COLUMN privacy.dsr_requests.approved_at IS 'class=internal';
COMMENT ON COLUMN privacy.dsr_requests.outcome IS 'class=internal';
COMMENT ON COLUMN privacy.dsr_requests.refusal_basis IS 'class=internal';
COMMENT ON COLUMN privacy.dsr_requests.completed_at IS 'class=internal';
COMMENT ON COLUMN privacy.dsr_requests.row_version IS 'class=internal';
COMMENT ON COLUMN privacy.dsr_requests.created_at IS 'class=internal';
COMMENT ON COLUMN privacy.dsr_requests.updated_at IS 'class=internal';
-- One open request per subject and kind (a repeat is the same request).
CREATE UNIQUE INDEX dsr_requests_one_open
  ON privacy.dsr_requests (tenant_id, subject_person_id, kind)
  WHERE status NOT IN ('completed', 'rejected');
CREATE INDEX dsr_requests_queue_idx ON privacy.dsr_requests (tenant_id, status, id);
CREATE INDEX dsr_requests_subject_idx ON privacy.dsr_requests (tenant_id, subject_person_id, id);

CREATE TABLE privacy.dsr_tasks (
  tenant_id uuid NOT NULL,
  request_id uuid NOT NULL,
  -- A module or an outside system that holds the person's data (data model
  -- 2.3): what the pilot holds today.
  target text NOT NULL CONSTRAINT dsr_tasks_target_known CHECK (target IN (
    'core_identity', 'key_store', 'keycloak', 'franchise_application', 'files', 'invitations',
    'finance', 'audit', 'academic_record')),
  action text NOT NULL CONSTRAINT dsr_tasks_action_known CHECK (action IN ('erase', 'shred', 'keep')),
  -- The retention rule that keeps the data (a lawful retention exception).
  retention_rule_id uuid REFERENCES privacy.retention_rules (id),
  exemption_code text CONSTRAINT dsr_tasks_exemption_format CHECK (exemption_code ~ '^[a-z][a-z0-9_]{0,63}$'),
  status text NOT NULL DEFAULT 'pending'
    CONSTRAINT dsr_tasks_status_known CHECK (status IN ('pending', 'done', 'kept')),
  -- A step a person does outside IVU's code (the identity provider account
  -- until an identity job does it) and confirms.
  manual boolean NOT NULL DEFAULT false,
  completed_by uuid,
  completed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (tenant_id, request_id, target),
  FOREIGN KEY (tenant_id, request_id) REFERENCES privacy.dsr_requests (tenant_id, id),
  CONSTRAINT dsr_tasks_keep_exemption CHECK (
    (action = 'keep') = (exemption_code IS NOT NULL)
    AND (action = 'keep') = (retention_rule_id IS NOT NULL)
    AND (action = 'keep') = (status = 'kept')),
  CONSTRAINT dsr_tasks_completed CHECK (
    (status = 'pending') = (completed_at IS NULL) AND (completed_at IS NULL) = (completed_by IS NULL))
);
COMMENT ON TABLE privacy.dsr_tasks IS
  'The erasure plan and its evidence: one row per target, erased, shredded or kept under a retention rule (SEC-08).';
COMMENT ON COLUMN privacy.dsr_tasks.tenant_id IS 'class=internal';
COMMENT ON COLUMN privacy.dsr_tasks.request_id IS 'class=internal';
COMMENT ON COLUMN privacy.dsr_tasks.target IS 'class=internal';
COMMENT ON COLUMN privacy.dsr_tasks.action IS 'class=internal';
COMMENT ON COLUMN privacy.dsr_tasks.retention_rule_id IS 'class=internal';
COMMENT ON COLUMN privacy.dsr_tasks.exemption_code IS 'class=internal';
COMMENT ON COLUMN privacy.dsr_tasks.status IS 'class=internal';
COMMENT ON COLUMN privacy.dsr_tasks.manual IS 'class=internal';
COMMENT ON COLUMN privacy.dsr_tasks.completed_by IS 'class=internal';
COMMENT ON COLUMN privacy.dsr_tasks.completed_at IS 'class=internal';
COMMENT ON COLUMN privacy.dsr_tasks.created_at IS 'class=internal';

CREATE TABLE privacy.dsr_exports (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT app.uuidv7(),
  request_id uuid NOT NULL,
  subject_person_id uuid NOT NULL,
  -- The subject's person key (core.person_pii.dek_id): the package is
  -- encrypted under it, so erasure shreds it too (D14).
  dek_id uuid NOT NULL,
  -- The JSON package as a ciphertext envelope; NULL once purged.
  package_enc bytea CONSTRAINT dsr_exports_package_envelope CHECK (
    pg_catalog.substr(package_enc, 1, 4) = '\x49564501'::bytea
    AND pg_catalog.length(package_enc) BETWEEN 32 AND 1100000),
  package_sha256 bytea NOT NULL CONSTRAINT dsr_exports_sha_size CHECK (pg_catalog.length(package_sha256) = 32),
  size_bytes integer NOT NULL CONSTRAINT dsr_exports_size_range CHECK (size_bytes BETWEEN 1 AND 1048576),
  -- Counts per category only, for the approver's review (no values).
  sections jsonb NOT NULL CONSTRAINT dsr_exports_sections_array CHECK (pg_catalog.jsonb_typeof(sections) = 'array'),
  -- What was withheld: category, field, legal exemption and count, never a
  -- value or a name (a safeguarding reporter is never revealed).
  redactions jsonb NOT NULL CONSTRAINT dsr_exports_redactions_array CHECK (pg_catalog.jsonb_typeof(redactions) = 'array'),
  prepared_by uuid NOT NULL,
  -- Set with the second person's approval: only then may the subject
  -- download it.
  released_at timestamptz,
  purged_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, request_id) REFERENCES privacy.dsr_requests (tenant_id, id),
  CONSTRAINT dsr_exports_one_per_request UNIQUE (tenant_id, request_id),
  CONSTRAINT dsr_exports_purged CHECK ((purged_at IS NULL) = (package_enc IS NOT NULL))
);
COMMENT ON TABLE privacy.dsr_exports IS
  'Export packages of access requests, encrypted under the subject key, with their redaction record (SEC-08).';
COMMENT ON COLUMN privacy.dsr_exports.tenant_id IS 'class=internal';
COMMENT ON COLUMN privacy.dsr_exports.id IS 'class=internal';
COMMENT ON COLUMN privacy.dsr_exports.request_id IS 'class=internal';
COMMENT ON COLUMN privacy.dsr_exports.subject_person_id IS 'class=internal';
COMMENT ON COLUMN privacy.dsr_exports.dek_id IS 'class=internal';
COMMENT ON COLUMN privacy.dsr_exports.package_enc IS 'class=confidential';
COMMENT ON COLUMN privacy.dsr_exports.package_sha256 IS 'class=internal';
COMMENT ON COLUMN privacy.dsr_exports.size_bytes IS 'class=internal';
COMMENT ON COLUMN privacy.dsr_exports.sections IS 'class=internal';
COMMENT ON COLUMN privacy.dsr_exports.redactions IS 'class=internal';
COMMENT ON COLUMN privacy.dsr_exports.prepared_by IS 'class=internal';
COMMENT ON COLUMN privacy.dsr_exports.released_at IS 'class=internal';
COMMENT ON COLUMN privacy.dsr_exports.purged_at IS 'class=internal';
COMMENT ON COLUMN privacy.dsr_exports.created_at IS 'class=internal';
CREATE INDEX dsr_exports_purge_idx ON privacy.dsr_exports (tenant_id, created_at)
  WHERE purged_at IS NULL;

CREATE TABLE privacy.dsr_export_links (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT app.uuidv7(),
  export_id uuid NOT NULL,
  -- The account the link was made for: the subject, set by the guard.
  person_id uuid NOT NULL,
  -- SHA-256 of the random link token; the token itself is never stored.
  token_sha256 bytea NOT NULL CONSTRAINT dsr_export_links_token_size CHECK (pg_catalog.length(token_sha256) = 32),
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, export_id) REFERENCES privacy.dsr_exports (tenant_id, id),
  CONSTRAINT dsr_export_links_token_unique UNIQUE (tenant_id, token_sha256),
  CONSTRAINT dsr_export_links_short_lived
    CHECK (expires_at > created_at AND expires_at <= created_at + interval '10 minutes')
);
COMMENT ON TABLE privacy.dsr_export_links IS
  'Short-lived, single-use export download links for the subject''s own account (SEC-08).';
COMMENT ON COLUMN privacy.dsr_export_links.tenant_id IS 'class=internal';
COMMENT ON COLUMN privacy.dsr_export_links.id IS 'class=internal';
COMMENT ON COLUMN privacy.dsr_export_links.export_id IS 'class=internal';
COMMENT ON COLUMN privacy.dsr_export_links.person_id IS 'class=internal';
COMMENT ON COLUMN privacy.dsr_export_links.token_sha256 IS 'class=internal';
COMMENT ON COLUMN privacy.dsr_export_links.expires_at IS 'class=internal';
COMMENT ON COLUMN privacy.dsr_export_links.used_at IS 'class=internal';
COMMENT ON COLUMN privacy.dsr_export_links.created_at IS 'class=internal';
CREATE INDEX dsr_export_links_export_idx ON privacy.dsr_export_links (tenant_id, export_id, created_at);

-- ---------------------------------------------------------------------------
-- Legal holds
-- ---------------------------------------------------------------------------

CREATE TABLE privacy.legal_holds (
  tenant_id uuid NOT NULL CONSTRAINT legal_holds_hq_tenant CHECK (tenant_id = app.hq_tenant_id()),
  id uuid NOT NULL DEFAULT app.uuidv7(),
  -- A person (every erasure and purge of their data stops) or a tenant
  -- (every retention purge of its rows stops). Loose references (D9).
  scope_type text NOT NULL CONSTRAINT legal_holds_scope_known CHECK (scope_type IN ('person', 'tenant')),
  scope_id uuid NOT NULL,
  reason_code text NOT NULL CONSTRAINT legal_holds_reason_format CHECK (reason_code ~ '^[a-z][a-z0-9_]{0,63}$'),
  -- The legal matter's own reference, a code (never a name).
  case_reference text NOT NULL
    CONSTRAINT legal_holds_case_reference_format CHECK (case_reference ~ '^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,63}$'),
  placed_by uuid NOT NULL,
  placed_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  release_requested_by uuid,
  release_requested_at timestamptz,
  release_reason_code text
    CONSTRAINT legal_holds_release_reason_format CHECK (release_reason_code ~ '^[a-z][a-z0-9_]{0,63}$'),
  released_by uuid,
  released_at timestamptz,
  -- Squawk: row_version is the D8 optimistic-lock counter, not a key.
  row_version integer NOT NULL DEFAULT 1 CONSTRAINT legal_holds_row_version_positive CHECK (row_version > 0),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (tenant_id, id),
  CONSTRAINT legal_holds_release_request CHECK (
    (release_requested_by IS NULL) = (release_requested_at IS NULL)
    AND (release_requested_by IS NULL) = (release_reason_code IS NULL)),
  -- Release needs a second person: approver, requester and subject differ.
  CONSTRAINT legal_holds_release CHECK (
    (released_by IS NULL) = (released_at IS NULL)
    AND (released_by IS NULL OR (release_requested_by IS NOT NULL
                                 AND released_by <> release_requested_by))
    AND (scope_type <> 'person' OR (released_by IS DISTINCT FROM scope_id
                                    AND release_requested_by IS DISTINCT FROM scope_id)))
);
COMMENT ON TABLE privacy.legal_holds IS
  'Legal holds on a person or a tenant: no erasure or retention purge while active; release by a second officer (SEC-08).';
COMMENT ON COLUMN privacy.legal_holds.tenant_id IS 'class=internal';
COMMENT ON COLUMN privacy.legal_holds.id IS 'class=internal';
COMMENT ON COLUMN privacy.legal_holds.scope_type IS 'class=internal';
COMMENT ON COLUMN privacy.legal_holds.scope_id IS 'class=internal';
COMMENT ON COLUMN privacy.legal_holds.reason_code IS 'class=internal';
COMMENT ON COLUMN privacy.legal_holds.case_reference IS 'class=internal';
COMMENT ON COLUMN privacy.legal_holds.placed_by IS 'class=internal';
COMMENT ON COLUMN privacy.legal_holds.placed_at IS 'class=internal';
COMMENT ON COLUMN privacy.legal_holds.release_requested_by IS 'class=internal';
COMMENT ON COLUMN privacy.legal_holds.release_requested_at IS 'class=internal';
COMMENT ON COLUMN privacy.legal_holds.release_reason_code IS 'class=internal';
COMMENT ON COLUMN privacy.legal_holds.released_by IS 'class=internal';
COMMENT ON COLUMN privacy.legal_holds.released_at IS 'class=internal';
COMMENT ON COLUMN privacy.legal_holds.row_version IS 'class=internal';
COMMENT ON COLUMN privacy.legal_holds.updated_at IS 'class=internal';
CREATE INDEX legal_holds_active_idx ON privacy.legal_holds (tenant_id, scope_type, scope_id)
  WHERE released_at IS NULL;
CREATE INDEX legal_holds_list_idx ON privacy.legal_holds (tenant_id, id);

-- ---------------------------------------------------------------------------
-- status_history (append-only) and idempotency keys
-- ---------------------------------------------------------------------------

CREATE TABLE privacy.status_history (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT app.uuidv7(),
  entity_type text NOT NULL,
  entity_id uuid NOT NULL,
  from_status text,
  to_status text NOT NULL,
  effective_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  reason_code text,
  actor_type text NOT NULL,
  actor_id uuid,
  correlation_id uuid,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (tenant_id, id),
  CONSTRAINT status_history_entity_type_known
    CHECK (entity_type IN ('privacy.dsr_request', 'privacy.legal_hold')),
  CONSTRAINT status_history_from_status_format CHECK (from_status ~ '^[a-z][a-z0-9_]{0,63}$'),
  CONSTRAINT status_history_to_status_format CHECK (to_status ~ '^[a-z][a-z0-9_]{0,63}$'),
  CONSTRAINT status_history_status_changes CHECK (from_status IS DISTINCT FROM to_status),
  CONSTRAINT status_history_effective_at_range CHECK (
    pg_catalog.isfinite(effective_at)
    AND effective_at BETWEEN '2000-01-01T00:00:00Z' AND '2200-01-01T00:00:00Z'),
  CONSTRAINT status_history_reason_code_format CHECK (reason_code ~ '^[a-z0-9][a-z0-9_.:-]{0,63}$'),
  CONSTRAINT status_history_actor_type_known
    CHECK (actor_type IN ('person', 'service', 'agent', 'system')),
  CONSTRAINT status_history_actor_id_present CHECK (actor_type = 'system' OR actor_id IS NOT NULL)
);
COMMENT ON TABLE privacy.status_history IS
  'Append-only timeline of data-subject requests and legal holds (D8); security events go to the audit log.';
COMMENT ON COLUMN privacy.status_history.tenant_id IS 'class=internal';
COMMENT ON COLUMN privacy.status_history.id IS 'class=internal';
COMMENT ON COLUMN privacy.status_history.entity_type IS 'class=internal';
COMMENT ON COLUMN privacy.status_history.entity_id IS 'class=internal';
COMMENT ON COLUMN privacy.status_history.from_status IS 'class=internal';
COMMENT ON COLUMN privacy.status_history.to_status IS 'class=internal';
COMMENT ON COLUMN privacy.status_history.effective_at IS 'class=internal';
COMMENT ON COLUMN privacy.status_history.reason_code IS 'class=internal';
COMMENT ON COLUMN privacy.status_history.actor_type IS 'class=internal';
COMMENT ON COLUMN privacy.status_history.actor_id IS 'class=internal';
COMMENT ON COLUMN privacy.status_history.correlation_id IS 'class=internal';
COMMENT ON COLUMN privacy.status_history.created_at IS 'class=internal';
CREATE INDEX status_history_entity_idx
  ON privacy.status_history (tenant_id, entity_type, entity_id, effective_at);

CREATE TABLE privacy.idempotency_keys (
  tenant_id uuid NOT NULL,
  principal_id uuid NOT NULL,
  key text NOT NULL,
  route text NOT NULL,
  request_hash bytea NOT NULL,
  status_code smallint NOT NULL,
  resource_type text,
  resource_id uuid,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  -- The retention period (threat model OBX-6): set only by this default.
  expires_at timestamptz NOT NULL DEFAULT pg_catalog.now() + interval '24 hours',
  PRIMARY KEY (tenant_id, principal_id, key),
  CONSTRAINT idempotency_keys_key_format CHECK (key ~ '^[A-Za-z0-9_.:-]{8,128}$'),
  CONSTRAINT idempotency_keys_route_format
    CHECK (route ~ '^(POST|PUT|PATCH|DELETE) /[A-Za-z0-9_/:{}.-]{0,199}$'),
  CONSTRAINT idempotency_keys_hash_size CHECK (pg_catalog.length(request_hash) = 32),
  CONSTRAINT idempotency_keys_status_success CHECK (status_code BETWEEN 200 AND 299),
  CONSTRAINT idempotency_keys_resource_type_format
    CHECK (resource_type ~ '^[a-z][a-z0-9_.]{0,63}$'),
  CONSTRAINT idempotency_keys_resource_pair CHECK ((resource_type IS NULL) = (resource_id IS NULL)),
  CONSTRAINT idempotency_keys_retention
    CHECK (expires_at > created_at AND expires_at <= created_at + interval '7 days')
);
COMMENT ON TABLE privacy.idempotency_keys IS
  'Idempotency keys of privacy routes, scoped by (tenant, principal, key), with the request hash and result; no response body (D13, SRS §19).';
COMMENT ON COLUMN privacy.idempotency_keys.tenant_id IS 'class=internal';
COMMENT ON COLUMN privacy.idempotency_keys.principal_id IS 'class=internal';
COMMENT ON COLUMN privacy.idempotency_keys.key IS 'class=internal';
COMMENT ON COLUMN privacy.idempotency_keys.route IS 'class=internal';
COMMENT ON COLUMN privacy.idempotency_keys.request_hash IS 'class=internal';
COMMENT ON COLUMN privacy.idempotency_keys.status_code IS 'class=internal';
COMMENT ON COLUMN privacy.idempotency_keys.resource_type IS 'class=internal';
COMMENT ON COLUMN privacy.idempotency_keys.resource_id IS 'class=internal';
COMMENT ON COLUMN privacy.idempotency_keys.created_at IS 'class=internal';
COMMENT ON COLUMN privacy.idempotency_keys.expires_at IS 'class=internal';
CREATE INDEX idempotency_keys_expiry_idx ON privacy.idempotency_keys (tenant_id, expires_at);

-- ---------------------------------------------------------------------------
-- Guards (they run with the writer's rights)
-- ---------------------------------------------------------------------------

-- The request status machine and its four-eyes rules (SEC-08). The writer
-- names only what a step needs (status, method, reason, new deadline); who
-- acted and when come from the context. Every other column keeps its value.
CREATE FUNCTION privacy.guard_dsr_request_change() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_me uuid := app.person_id();
  v_in privacy.dsr_requests;
BEGIN
  IF v_me IS NULL THEN
    RAISE EXCEPTION 'privacy.request_needs_person: a privacy request is changed by a signed-in person'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'received' OR NEW.intake_approved_by IS NOT NULL OR NEW.verified_by IS NOT NULL
       OR NEW.handled_by IS NOT NULL OR NEW.approved_by IS NOT NULL OR NEW.outcome IS NOT NULL
       OR NEW.refusal_basis IS NOT NULL OR NEW.extended_at IS NOT NULL THEN
      RAISE EXCEPTION 'privacy.request_status_invalid: a request starts as received'
        USING ERRCODE = 'check_violation';
    END IF;
    NEW.requested_by := v_me;
    -- Made only by the signed-in person; a privacy officer may record one
    -- received another way, which a second officer must accept.
    IF NEW.subject_person_id <> v_me
       AND NOT core.caller_holds_hq_privacy_permission('privacy.dsr.manage') THEN
      RAISE EXCEPTION 'privacy.permission_denied: only a privacy officer records a request for another person'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    NEW.received_at := pg_catalog.now();
    NEW.due_at := pg_catalog.now() + interval '30 days';
    NEW.created_at := pg_catalog.now();
    NEW.updated_at := pg_catalog.now();
    NEW.row_version := 1;
    RETURN NEW;
  END IF;

  IF OLD.status IN ('completed', 'rejected') THEN
    RAISE EXCEPTION 'privacy.request_closed: a closed request never changes'
      USING ERRCODE = 'check_violation';
  END IF;
  -- Only privacy officers decide (the export approval is the one step a
  -- security auditor may take), and never about themselves.
  IF v_me = OLD.subject_person_id THEN
    RAISE EXCEPTION 'privacy.subject_cannot_decide: nobody decides a request about themself'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NOT (OLD.status = 'awaiting_approval' AND OLD.kind = 'access' AND NEW.status = 'completed')
     AND NOT core.caller_holds_hq_privacy_permission('privacy.dsr.manage') THEN
    RAISE EXCEPTION 'privacy.permission_denied: only a privacy officer decides a request'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  v_in := NEW;
  NEW := OLD;
  NEW.row_version := OLD.row_version + 1;
  NEW.updated_at := pg_catalog.now();

  IF v_in.status = OLD.status THEN
    IF OLD.intake_approved_by IS NULL AND v_in.intake_approved_by IS NOT NULL THEN
      -- The second officer accepts a request recorded for someone else.
      IF OLD.status <> 'received' OR OLD.received_via = 'self_service' THEN
        RAISE EXCEPTION 'privacy.request_status_invalid: only a received request recorded for someone else is accepted'
          USING ERRCODE = 'check_violation';
      END IF;
      IF v_me = OLD.requested_by THEN
        RAISE EXCEPTION 'privacy.approver_not_independent: the officer who recorded the request does not accept it'
          USING ERRCODE = 'insufficient_privilege';
      END IF;
      NEW.intake_approved_by := v_me;
      NEW.intake_approved_at := pg_catalog.now();
    ELSIF OLD.extended_at IS NULL AND v_in.extended_at IS NOT NULL THEN
      IF v_in.due_at IS NULL OR v_in.due_at <= OLD.due_at
         OR v_in.due_at > OLD.received_at + interval '90 days' THEN
        RAISE EXCEPTION 'privacy.extension_invalid: a deadline moves once, later, and at most three months after receipt'
          USING ERRCODE = 'check_violation';
      END IF;
      NEW.due_at := v_in.due_at;
      NEW.extended_at := pg_catalog.now();
      NEW.extension_reason_code := v_in.extension_reason_code;
    ELSE
      RAISE EXCEPTION 'privacy.request_change_invalid: not a step of a privacy request'
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;

  NEW.status := v_in.status;
  IF OLD.status = 'received' AND v_in.status = 'in_progress' THEN
    IF OLD.received_via <> 'self_service' AND OLD.intake_approved_by IS NULL THEN
      RAISE EXCEPTION 'privacy.second_approver_required: a request recorded for someone else needs a second officer first'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    NEW.verified_by := v_me;
    NEW.identity_verified_at := pg_catalog.now();
    NEW.verification_method := v_in.verification_method;
    NEW.handled_by := v_me;
  ELSIF OLD.status = 'in_progress' AND v_in.status = 'awaiting_approval' AND OLD.kind <> 'rectify' THEN
    -- An erasure goes for approval only with its whole plan: one task for
    -- every target (review of task 46).
    IF OLD.kind = 'erase' AND (
         SELECT pg_catalog.count(*) FROM privacy.dsr_tasks t
          WHERE t.tenant_id = OLD.tenant_id AND t.request_id = OLD.id) <> 9 THEN
      RAISE EXCEPTION 'privacy.erasure_plan_missing: an erasure is approved only with its plan'
        USING ERRCODE = 'check_violation';
    END IF;
    -- The officer who prepared the export or planned the erasure.
    NEW.handled_by := v_me;
  ELSIF OLD.status = 'awaiting_approval' AND v_in.status = 'in_progress' AND OLD.kind = 'access' THEN
    -- The export goes back for a new preparation.
    NULL;
  ELSIF OLD.status = 'in_progress' AND v_in.status = 'completed' AND OLD.kind = 'rectify' THEN
    NEW.outcome := 'rectified';
    NEW.completed_at := pg_catalog.now();
  ELSIF OLD.status = 'awaiting_approval' AND v_in.status = 'completed' AND OLD.kind = 'access' THEN
    -- The second approver of an export: privacy officer or security
    -- auditor, never its preparer, requester or subject (task 65).
    IF NOT core.caller_holds_hq_privacy_permission('core.data_export.approve') THEN
      RAISE EXCEPTION 'privacy.permission_denied: an export needs a holder of core.data_export.approve'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF v_me = OLD.handled_by OR v_me = OLD.requested_by
       OR EXISTS (SELECT 1 FROM privacy.dsr_exports e
                   WHERE e.tenant_id = OLD.tenant_id AND e.request_id = OLD.id
                     AND e.prepared_by = v_me) THEN
      RAISE EXCEPTION 'privacy.approver_not_independent: the preparer or requester does not approve'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    NEW.approved_by := v_me;
    NEW.approved_at := pg_catalog.now();
    NEW.outcome := 'exported';
    NEW.completed_at := pg_catalog.now();
  ELSIF OLD.status = 'awaiting_approval' AND v_in.status = 'approved' AND OLD.kind = 'erase' THEN
    -- Key-destruction deletion needs a second officer, never the planner,
    -- the requester or the subject; never under a legal hold.
    IF v_me = OLD.handled_by OR v_me = OLD.requested_by THEN
      RAISE EXCEPTION 'privacy.approver_not_independent: the planner or requester does not approve'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    PERFORM pg_catalog.pg_advisory_xact_lock(738685, 24);
    IF EXISTS (SELECT 1 FROM privacy.legal_holds h
                WHERE h.tenant_id = OLD.tenant_id AND h.scope_type = 'person'
                  AND h.scope_id = OLD.subject_person_id AND h.released_at IS NULL) THEN
      RAISE EXCEPTION 'privacy.legal_hold_active: a legal hold stops this erasure'
        USING ERRCODE = 'check_violation';
    END IF;
    NEW.approved_by := v_me;
    NEW.approved_at := pg_catalog.now();
  ELSIF OLD.status = 'approved' AND v_in.status = 'completed' AND OLD.kind = 'erase' THEN
    PERFORM pg_catalog.pg_advisory_xact_lock(738685, 24);
    IF EXISTS (SELECT 1 FROM privacy.legal_holds h
                WHERE h.tenant_id = OLD.tenant_id AND h.scope_type = 'person'
                  AND h.scope_id = OLD.subject_person_id AND h.released_at IS NULL) THEN
      RAISE EXCEPTION 'privacy.legal_hold_active: a legal hold stops this erasure'
        USING ERRCODE = 'check_violation';
    END IF;
    IF EXISTS (SELECT 1 FROM privacy.dsr_tasks t
                WHERE t.tenant_id = OLD.tenant_id AND t.request_id = OLD.id
                  AND t.status = 'pending') THEN
      RAISE EXCEPTION 'privacy.erasure_incomplete: every erasure task must be done first'
        USING ERRCODE = 'check_violation';
    END IF;
    NEW.outcome := CASE
      WHEN EXISTS (SELECT 1 FROM privacy.dsr_tasks t
                    WHERE t.tenant_id = OLD.tenant_id AND t.request_id = OLD.id
                      AND t.status = 'kept')
        THEN 'erased_with_exceptions'
      ELSE 'erased' END;
    NEW.completed_at := pg_catalog.now();
  ELSIF OLD.status IN ('received', 'in_progress', 'awaiting_approval') AND v_in.status = 'rejected' THEN
    NEW.refusal_basis := v_in.refusal_basis;
    NEW.completed_at := pg_catalog.now();
  ELSE
    RAISE EXCEPTION 'privacy.request_status_invalid: % to % is not an allowed step', OLD.status, v_in.status
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION privacy.guard_dsr_request_change() IS
  'Data-subject request steps: only privacy officers decide, four eyes on intake, export and erasure, no erasure under a legal hold (task 46).';
-- A trigger function: triggers run it without an EXECUTE check.
REVOKE ALL ON FUNCTION privacy.guard_dsr_request_change() FROM PUBLIC;

-- Erasure tasks: written with the plan, then done one by one while the
-- request is approved; the key is destroyed only after the identity record
-- is erased and never under a legal hold.
CREATE FUNCTION privacy.guard_dsr_task_change() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_me uuid;
  v_kind text;
  v_status text;
  v_subject uuid;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'privacy.task_change_invalid: erasure tasks are evidence and stay'
      USING ERRCODE = 'check_violation';
  END IF;
  v_me := app.person_id();
  IF v_me IS NULL OR NOT core.caller_holds_hq_privacy_permission('privacy.dsr.manage') THEN
    RAISE EXCEPTION 'privacy.permission_denied: only a privacy officer works an erasure'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  SELECT r.kind, r.status, r.subject_person_id INTO v_kind, v_status, v_subject
    FROM privacy.dsr_requests r
   WHERE r.tenant_id = NEW.tenant_id AND r.id = NEW.request_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'privacy.request_not_found: no such request in the caller scope'
      USING ERRCODE = 'no_data_found';
  END IF;
  IF v_me = v_subject THEN
    RAISE EXCEPTION 'privacy.subject_cannot_decide: nobody works an erasure about themself'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF v_kind <> 'erase' OR v_status <> 'in_progress' THEN
      RAISE EXCEPTION 'privacy.request_status_invalid: tasks are planned for an erasure in progress'
        USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.action = 'keep' THEN
      -- A kept target names a published rule of its own category.
      IF NOT EXISTS (
        SELECT 1 FROM privacy.retention_rules r
         WHERE r.id = NEW.retention_rule_id AND r.status = 'published'
           AND r.data_category = CASE NEW.target
                                   WHEN 'finance' THEN 'financial_records'
                                   WHEN 'audit' THEN 'audit_log'
                                   WHEN 'academic_record' THEN 'academic_record'
                                 END) THEN
        RAISE EXCEPTION 'privacy.task_change_invalid: a kept target names a published rule of its category'
          USING ERRCODE = 'check_violation';
      END IF;
      NEW.status := 'kept';
      NEW.completed_by := v_me;
      NEW.completed_at := pg_catalog.now();
    ELSE
      NEW.status := 'pending';
      NEW.completed_by := NULL;
      NEW.completed_at := NULL;
    END IF;
    NEW.created_at := pg_catalog.now();
    RETURN NEW;
  END IF;

  IF OLD.status <> 'pending' OR NEW.status <> 'done' OR v_status <> 'approved'
     OR (NEW.tenant_id, NEW.request_id, NEW.target, NEW.action, NEW.retention_rule_id,
         NEW.exemption_code, NEW.manual)
        IS DISTINCT FROM (OLD.tenant_id, OLD.request_id, OLD.target, OLD.action,
                          OLD.retention_rule_id, OLD.exemption_code, OLD.manual) THEN
    RAISE EXCEPTION 'privacy.task_change_invalid: a pending task of an approved erasure becomes done'
      USING ERRCODE = 'check_violation';
  END IF;
  -- The key, and the invitations step, follow the identity step: the
  -- erasure records the invitations it could not match before the identity
  -- step is marked done, so the officer never confirms that step before
  -- they exist (security review of PR #91).
  IF OLD.target IN ('key_store', 'invitations')
     AND EXISTS (SELECT 1 FROM privacy.dsr_tasks t
                  WHERE t.tenant_id = OLD.tenant_id AND t.request_id = OLD.request_id
                    AND t.target = 'core_identity' AND t.status = 'pending') THEN
    RAISE EXCEPTION 'privacy.erasure_order: the identity record is erased first'
      USING ERRCODE = 'check_violation';
  END IF;
  -- No erasure step under a legal hold, manual ones included (security
  -- review of PR #91), checked under the privacy holds lock (key 24).
  PERFORM pg_catalog.pg_advisory_xact_lock(738685, 24);
  IF EXISTS (SELECT 1 FROM privacy.legal_holds h
              WHERE h.tenant_id = OLD.tenant_id AND h.scope_type = 'person'
                AND h.scope_id = v_subject AND h.released_at IS NULL) THEN
    RAISE EXCEPTION 'privacy.legal_hold_active: a legal hold stops this erasure'
      USING ERRCODE = 'check_violation';
  END IF;
  NEW.completed_by := v_me;
  NEW.completed_at := pg_catalog.now();
  NEW.created_at := OLD.created_at;
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION privacy.guard_dsr_task_change() IS
  'Erasure tasks: planned with the request, done only once approved, key last and never under a legal hold (task 46).';
REVOKE ALL ON FUNCTION privacy.guard_dsr_task_change() FROM PUBLIC;

-- Export packages: prepared by an officer, released only with the second
-- person's approval, purged only by the retention owner.
CREATE FUNCTION privacy.guard_dsr_export_change() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_me uuid;
  v_kind text;
  v_status text;
  v_subject uuid;
  v_approver uuid;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'privacy.export_change_invalid: export records stay'
      USING ERRCODE = 'check_violation';
  END IF;
  -- The retention purge (privacy.purge_expired_export_packages()): it only
  -- removes the package of an unpurged row.
  IF CURRENT_USER = 'fn_privacy_retention' THEN
    IF TG_OP <> 'UPDATE' OR OLD.purged_at IS NOT NULL OR NEW.purged_at IS NULL
       OR NEW.package_enc IS NOT NULL
       OR (NEW.request_id, NEW.subject_person_id, NEW.dek_id, NEW.package_sha256, NEW.size_bytes,
           NEW.prepared_by, NEW.released_at, NEW.created_at)
          IS DISTINCT FROM (OLD.request_id, OLD.subject_person_id, OLD.dek_id, OLD.package_sha256,
                            OLD.size_bytes, OLD.prepared_by, OLD.released_at, OLD.created_at) THEN
      RAISE EXCEPTION 'privacy.export_change_invalid: the purge only removes a package'
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  v_me := app.person_id();
  IF v_me IS NULL THEN
    RAISE EXCEPTION 'privacy.request_needs_person: an export is changed by a signed-in person'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  SELECT r.kind, r.status, r.subject_person_id, r.approved_by
    INTO v_kind, v_status, v_subject, v_approver
    FROM privacy.dsr_requests r
   WHERE r.tenant_id = NEW.tenant_id AND r.id = NEW.request_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'privacy.request_not_found: no such request in the caller scope'
      USING ERRCODE = 'no_data_found';
  END IF;
  IF v_me = v_subject OR NEW.subject_person_id <> v_subject THEN
    RAISE EXCEPTION 'privacy.subject_cannot_decide: nobody prepares or approves their own export'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF TG_OP = 'UPDATE' AND OLD.released_at IS NULL AND NEW.released_at IS NOT NULL THEN
    -- Released in the transaction that approved the request, by its approver.
    IF v_status <> 'completed' OR v_approver IS DISTINCT FROM v_me
       OR OLD.purged_at IS NOT NULL
       OR (NEW.request_id, NEW.subject_person_id, NEW.dek_id, NEW.package_enc, NEW.package_sha256,
           NEW.size_bytes, NEW.sections, NEW.redactions, NEW.prepared_by, NEW.purged_at)
          IS DISTINCT FROM (OLD.request_id, OLD.subject_person_id, OLD.dek_id, OLD.package_enc,
                            OLD.package_sha256, OLD.size_bytes, OLD.sections, OLD.redactions,
                            OLD.prepared_by, OLD.purged_at) THEN
      RAISE EXCEPTION 'privacy.export_change_invalid: an export is released by its approver, unchanged'
        USING ERRCODE = 'check_violation';
    END IF;
    NEW.released_at := pg_catalog.now();
    RETURN NEW;
  END IF;
  -- A first or a new preparation, while the request is in progress.
  IF NOT core.caller_holds_hq_privacy_permission('privacy.dsr.manage') THEN
    RAISE EXCEPTION 'privacy.permission_denied: only a privacy officer prepares an export'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF v_kind <> 'access' OR v_status <> 'in_progress'
     OR NEW.released_at IS NOT NULL OR NEW.purged_at IS NOT NULL
     OR (TG_OP = 'UPDATE' AND (OLD.released_at IS NOT NULL OR OLD.purged_at IS NOT NULL
                               OR NEW.request_id IS DISTINCT FROM OLD.request_id)) THEN
    RAISE EXCEPTION 'privacy.request_status_invalid: an export is prepared for an access request in progress'
      USING ERRCODE = 'check_violation';
  END IF;
  NEW.prepared_by := v_me;
  NEW.created_at := pg_catalog.now();
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION privacy.guard_dsr_export_change() IS
  'Export packages: prepared by a privacy officer, released by the approver, purged by retention only (task 46).';
REVOKE ALL ON FUNCTION privacy.guard_dsr_export_change() FROM PUBLIC;

-- Download links: only for the subject's own released export, five
-- minutes, used once.
CREATE FUNCTION privacy.guard_dsr_export_link_change() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_me uuid := app.person_id();
  v_subject uuid;
  v_released timestamptz;
  v_purged timestamptz;
  v_count bigint;
BEGIN
  IF v_me IS NULL OR TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'privacy.export_link_invalid: links are made and used by their own account'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF TG_OP = 'INSERT' THEN
    SELECT e.subject_person_id, e.released_at, e.purged_at INTO v_subject, v_released, v_purged
      FROM privacy.dsr_exports e
     WHERE e.tenant_id = NEW.tenant_id AND e.id = NEW.export_id;
    IF NOT FOUND OR v_subject <> v_me OR v_released IS NULL OR v_purged IS NOT NULL THEN
      RAISE EXCEPTION 'privacy.export_not_available: no export of the caller to download'
        USING ERRCODE = 'no_data_found';
    END IF;
    -- Counted under the export's own lock (advisory key 25, keyed class
    -- 73868525), so parallel requests cannot pass the daily limit together
    -- and never wait on the holds lock (security review of task 46).
    PERFORM pg_catalog.pg_advisory_xact_lock(73868525, pg_catalog.hashtext(NEW.export_id::text));
    SELECT pg_catalog.count(*) INTO v_count FROM privacy.dsr_export_links l
     WHERE l.tenant_id = NEW.tenant_id AND l.export_id = NEW.export_id
       AND l.created_at > pg_catalog.clock_timestamp() - interval '1 day';
    IF v_count >= 10 THEN
      RAISE EXCEPTION 'privacy.export_link_rate_limited: 10 links per export per day'
        USING ERRCODE = 'program_limit_exceeded';
    END IF;
    NEW.person_id := v_me;
    NEW.created_at := pg_catalog.now();
    NEW.expires_at := pg_catalog.now() + interval '5 minutes';
    NEW.used_at := NULL;
    RETURN NEW;
  END IF;
  IF OLD.person_id <> v_me OR OLD.used_at IS NOT NULL OR OLD.expires_at <= pg_catalog.now()
     OR NEW.used_at IS NULL
     OR (NEW.export_id, NEW.person_id, NEW.token_sha256, NEW.expires_at, NEW.created_at)
        IS DISTINCT FROM (OLD.export_id, OLD.person_id, OLD.token_sha256, OLD.expires_at, OLD.created_at) THEN
    RAISE EXCEPTION 'privacy.export_link_invalid: a link is used once, before it expires, by its own account'
      USING ERRCODE = 'check_violation';
  END IF;
  NEW.used_at := pg_catalog.now();
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION privacy.guard_dsr_export_link_change() IS
  'Export download links: the subject''s own released export only, five minutes, single use (task 46).';
REVOKE ALL ON FUNCTION privacy.guard_dsr_export_link_change() FROM PUBLIC;

-- Legal holds: placed and released only by privacy officers; release needs
-- a second officer, never the one who asked for it nor the held person.
CREATE FUNCTION privacy.guard_legal_hold_change() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_me uuid := app.person_id();
BEGIN
  IF v_me IS NULL OR TG_OP = 'DELETE'
     OR NOT core.caller_holds_hq_privacy_permission('privacy.legal_hold.manage') THEN
    RAISE EXCEPTION 'privacy.permission_denied: only a privacy officer places or releases a legal hold'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  -- The privacy holds lock (advisory key 24): erasure approval, key
  -- destruction and retention purges see this change or wait for it.
  PERFORM pg_catalog.pg_advisory_xact_lock(738685, 24);
  IF TG_OP = 'INSERT' THEN
    IF NEW.release_requested_by IS NOT NULL OR NEW.released_by IS NOT NULL THEN
      RAISE EXCEPTION 'privacy.hold_change_invalid: a hold starts active'
        USING ERRCODE = 'check_violation';
    END IF;
    NEW.placed_by := v_me;
    NEW.placed_at := pg_catalog.now();
    NEW.updated_at := pg_catalog.now();
    NEW.row_version := 1;
    RETURN NEW;
  END IF;
  IF OLD.released_at IS NOT NULL
     OR (NEW.scope_type, NEW.scope_id, NEW.reason_code, NEW.case_reference, NEW.placed_by,
         NEW.placed_at)
        IS DISTINCT FROM (OLD.scope_type, OLD.scope_id, OLD.reason_code, OLD.case_reference,
                          OLD.placed_by, OLD.placed_at) THEN
    RAISE EXCEPTION 'privacy.hold_change_invalid: a released hold, and a hold''s scope, never change'
      USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.scope_type = 'person' AND v_me = OLD.scope_id THEN
    RAISE EXCEPTION 'privacy.subject_cannot_decide: nobody releases a hold on themself'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF OLD.release_requested_by IS NULL AND NEW.release_requested_by IS NOT NULL
     AND NEW.released_by IS NULL THEN
    NEW.release_requested_by := v_me;
    NEW.release_requested_at := pg_catalog.now();
  ELSIF OLD.release_requested_by IS NOT NULL AND NEW.release_requested_by IS NULL
        AND NEW.released_by IS NULL THEN
    -- A release request withdrawn or refused: the hold stays.
    NEW.release_requested_at := NULL;
    NEW.release_reason_code := NULL;
  ELSIF OLD.release_requested_by IS NOT NULL AND NEW.released_by IS NOT NULL THEN
    IF v_me = OLD.release_requested_by THEN
      RAISE EXCEPTION 'privacy.approver_not_independent: the officer who asked for the release does not approve it'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    NEW.release_requested_by := OLD.release_requested_by;
    NEW.release_requested_at := OLD.release_requested_at;
    NEW.release_reason_code := OLD.release_reason_code;
    NEW.released_by := v_me;
    NEW.released_at := pg_catalog.now();
  ELSE
    RAISE EXCEPTION 'privacy.hold_change_invalid: not a step of a legal hold'
      USING ERRCODE = 'check_violation';
  END IF;
  NEW.row_version := OLD.row_version + 1;
  NEW.updated_at := pg_catalog.now();
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION privacy.guard_legal_hold_change() IS
  'Legal holds: privacy officers only; release by a second officer, never the requester or the held person (task 46).';
REVOKE ALL ON FUNCTION privacy.guard_legal_hold_change() FROM PUBLIC;

-- ---------------------------------------------------------------------------
-- Definers
-- ---------------------------------------------------------------------------

-- The timeline (D8): one row per status change of a request or a hold, the
-- actor always the person in the context. Owner fn_privacy_requests.
CREATE FUNCTION privacy.record_privacy_status() RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_type text;
  v_from text;
  v_to text;
  v_reason text;
BEGIN
  IF TG_TABLE_NAME = 'dsr_requests' THEN
    v_type := 'privacy.dsr_request';
    v_to := NEW.status;
    IF TG_OP = 'UPDATE' THEN
      v_from := OLD.status;
    END IF;
    v_reason := COALESCE(NEW.refusal_basis, NEW.outcome, NEW.kind);
  ELSE
    v_type := 'privacy.legal_hold';
    v_to := CASE WHEN NEW.released_at IS NOT NULL THEN 'released'
                 WHEN NEW.release_requested_by IS NOT NULL THEN 'release_requested'
                 ELSE 'active' END;
    IF TG_OP = 'UPDATE' THEN
      v_from := CASE WHEN OLD.released_at IS NOT NULL THEN 'released'
                     WHEN OLD.release_requested_by IS NOT NULL THEN 'release_requested'
                     ELSE 'active' END;
    END IF;
    v_reason := COALESCE(NEW.release_reason_code, NEW.reason_code);
  END IF;
  IF v_from IS NOT DISTINCT FROM v_to THEN
    RETURN NULL;
  END IF;
  INSERT INTO privacy.status_history (tenant_id, entity_type, entity_id, from_status, to_status,
                                      reason_code, actor_type, actor_id)
  VALUES (NEW.tenant_id, v_type, NEW.id, v_from, v_to, v_reason, 'person', app.person_id());
  RETURN NULL;
END
$fn$;
COMMENT ON FUNCTION privacy.record_privacy_status() IS
  'Writes the privacy timeline row of a request or hold status change (D8, task 46).';
REVOKE ALL ON FUNCTION privacy.record_privacy_status() FROM PUBLIC;

-- The one check core's privacy functions ask (D9: a function, no foreign
-- key): `erase` is an approved erasure request of this person with no
-- active legal hold (under the privacy holds lock, held until core's
-- transaction ends); `export` is an access request of this person in
-- progress. Owner fn_privacy_requests; only fn_core_identity runs it.
CREATE FUNCTION privacy.request_allows(p_purpose text, p_person_id uuid, p_request_id uuid)
  RETURNS boolean
  LANGUAGE plpgsql
  -- VOLATILE, not STABLE: each statement after the lock reads a fresh
  -- snapshot, so a hold committed while this call waited for the lock is
  -- seen (security review of task 46).
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF p_purpose = 'erase' THEN
    PERFORM pg_catalog.pg_advisory_xact_lock(738685, 24);
    RETURN EXISTS (SELECT 1 FROM privacy.dsr_requests r
                    WHERE r.tenant_id = app.hq_tenant_id() AND r.id = p_request_id
                      AND r.subject_person_id = p_person_id AND r.kind = 'erase'
                      AND r.status = 'approved' AND r.approved_by IS NOT NULL)
       AND NOT EXISTS (SELECT 1 FROM privacy.legal_holds h
                        WHERE h.tenant_id = app.hq_tenant_id() AND h.scope_type = 'person'
                          AND h.scope_id = p_person_id AND h.released_at IS NULL);
  ELSIF p_purpose = 'export' THEN
    RETURN EXISTS (SELECT 1 FROM privacy.dsr_requests r
                    WHERE r.tenant_id = app.hq_tenant_id() AND r.id = p_request_id
                      AND r.subject_person_id = p_person_id AND r.kind = 'access'
                      AND r.status = 'in_progress');
  END IF;
  RETURN false;
END
$fn$;
COMMENT ON FUNCTION privacy.request_allows(text, uuid, uuid) IS
  'Whether a privacy request allows core to erase (approved, no hold) or export (in progress) this person (task 46).';
REVOKE ALL ON FUNCTION privacy.request_allows(text, uuid, uuid) FROM PUBLIC;

-- Retention purge of privacy.idempotency_keys (OBX-6), like the other
-- modules' purges. Owner fn_privacy_retention; the worker runs it.
CREATE FUNCTION privacy.purge_expired_idempotency_keys(p_limit integer) RETURNS integer
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  purged integer;
BEGIN
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 10000 THEN
    RAISE EXCEPTION 'idempotency.purge_limit: the batch size is 1 to 10000'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  DELETE FROM privacy.idempotency_keys k
   WHERE (k.tenant_id, k.principal_id, k.key) IN (
           SELECT e.tenant_id, e.principal_id, e.key
             FROM privacy.idempotency_keys e
            WHERE e.expires_at < pg_catalog.now()
            ORDER BY e.expires_at
            LIMIT p_limit);
  GET DIAGNOSTICS purged = ROW_COUNT;
  RETURN purged;
END
$fn$;
COMMENT ON FUNCTION privacy.purge_expired_idempotency_keys(integer) IS
  'Retention purge of privacy.idempotency_keys (OBX-6): deletes up to p_limit expired rows.';
REVOKE ALL ON FUNCTION privacy.purge_expired_idempotency_keys(integer) FROM PUBLIC;

-- The retention job of the `dsr_export_package` category (SEC-08): removes
-- the packages older than the current default rule's period, except those
-- of a person or tenant under an active legal hold, oldest first; returns
-- how many. The row stays as evidence (`purged_at`). Under the privacy
-- holds lock (advisory key 24), so a hold placed meanwhile is seen. Owner
-- fn_privacy_retention; the worker runs it.
CREATE FUNCTION privacy.purge_expired_export_packages(p_limit integer) RETURNS integer
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_months integer;
  purged integer;
BEGIN
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 10000 THEN
    RAISE EXCEPTION 'privacy.purge_limit: the batch size is 1 to 10000'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  SELECT r.keep_for_months INTO v_months
    FROM privacy.retention_rules r
   WHERE r.data_category = 'dsr_export_package' AND r.country_code IS NULL
     AND r.status = 'published' AND r.valid_from <= CURRENT_DATE
   ORDER BY r.version_no DESC
   LIMIT 1;
  -- No rule, or a permanent one: nothing expires. A published country rule
  -- would need the subject's country, which this purge does not resolve
  -- yet: it purges nothing rather than apply the default to that country
  -- (fail closed; the job reports it).
  IF v_months IS NULL OR EXISTS (
       SELECT 1 FROM privacy.retention_rules c
        WHERE c.data_category = 'dsr_export_package' AND c.country_code IS NOT NULL
          AND c.status = 'published') THEN
    RETURN 0;
  END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(738685, 24);
  UPDATE privacy.dsr_exports e
     SET package_enc = NULL, purged_at = pg_catalog.now()
   WHERE (e.tenant_id, e.id) IN (
           SELECT x.tenant_id, x.id
             FROM privacy.dsr_exports x
            WHERE x.purged_at IS NULL
              AND x.created_at < pg_catalog.now() - pg_catalog.make_interval(months => v_months)
              AND NOT EXISTS (
                    SELECT 1 FROM privacy.legal_holds h
                     WHERE h.released_at IS NULL
                       AND ((h.scope_type = 'person' AND h.scope_id = x.subject_person_id)
                            OR (h.scope_type = 'tenant' AND h.scope_id = x.tenant_id)))
            ORDER BY x.created_at
            LIMIT p_limit);
  GET DIAGNOSTICS purged = ROW_COUNT;
  RETURN purged;
END
$fn$;
COMMENT ON FUNCTION privacy.purge_expired_export_packages(integer) IS
  'Retention job of dsr_export_package: removes expired packages not under a legal hold (SEC-08, task 46).';
REVOKE ALL ON FUNCTION privacy.purge_expired_export_packages(integer) FROM PUBLIC;

-- ---------------------------------------------------------------------------
-- Triggers
-- ---------------------------------------------------------------------------

CREATE TRIGGER guard_change BEFORE INSERT OR UPDATE ON privacy.dsr_requests
  FOR EACH ROW EXECUTE FUNCTION privacy.guard_dsr_request_change();
CREATE TRIGGER keep_tenant_key BEFORE UPDATE ON privacy.dsr_requests
  FOR EACH ROW EXECUTE FUNCTION app.refuse_tenant_key_change();
CREATE TRIGGER record_created AFTER INSERT ON privacy.dsr_requests
  FOR EACH ROW EXECUTE FUNCTION privacy.record_privacy_status();
CREATE TRIGGER record_status AFTER UPDATE OF status ON privacy.dsr_requests
  FOR EACH ROW WHEN (OLD.status IS DISTINCT FROM NEW.status)
  EXECUTE FUNCTION privacy.record_privacy_status();

CREATE TRIGGER guard_change BEFORE INSERT OR UPDATE OR DELETE ON privacy.dsr_tasks
  FOR EACH ROW EXECUTE FUNCTION privacy.guard_dsr_task_change();

CREATE TRIGGER guard_change BEFORE INSERT OR UPDATE OR DELETE ON privacy.dsr_exports
  FOR EACH ROW EXECUTE FUNCTION privacy.guard_dsr_export_change();
CREATE TRIGGER keep_tenant_key BEFORE UPDATE ON privacy.dsr_exports
  FOR EACH ROW EXECUTE FUNCTION app.refuse_tenant_key_change();

CREATE TRIGGER guard_change BEFORE INSERT OR UPDATE OR DELETE ON privacy.dsr_export_links
  FOR EACH ROW EXECUTE FUNCTION privacy.guard_dsr_export_link_change();
CREATE TRIGGER keep_tenant_key BEFORE UPDATE ON privacy.dsr_export_links
  FOR EACH ROW EXECUTE FUNCTION app.refuse_tenant_key_change();

CREATE TRIGGER guard_change BEFORE INSERT OR UPDATE OR DELETE ON privacy.legal_holds
  FOR EACH ROW EXECUTE FUNCTION privacy.guard_legal_hold_change();
CREATE TRIGGER keep_tenant_key BEFORE UPDATE ON privacy.legal_holds
  FOR EACH ROW EXECUTE FUNCTION app.refuse_tenant_key_change();
CREATE TRIGGER record_status AFTER INSERT OR UPDATE ON privacy.legal_holds
  FOR EACH ROW EXECUTE FUNCTION privacy.record_privacy_status();

-- No TRUNCATE of evidence.
CREATE TRIGGER append_only_truncate BEFORE TRUNCATE ON privacy.dsr_requests
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();
CREATE TRIGGER append_only_truncate BEFORE TRUNCATE ON privacy.dsr_tasks
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();
CREATE TRIGGER append_only_truncate BEFORE TRUNCATE ON privacy.dsr_exports
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();
CREATE TRIGGER append_only_truncate BEFORE TRUNCATE ON privacy.legal_holds
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();
CREATE TRIGGER append_only_row BEFORE UPDATE OR DELETE ON privacy.status_history
  FOR EACH ROW EXECUTE FUNCTION app.refuse_append_only_change();
CREATE TRIGGER append_only_truncate BEFORE TRUNCATE ON privacy.status_history
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();

-- ---------------------------------------------------------------------------
-- Row-level security
-- ---------------------------------------------------------------------------

ALTER TABLE privacy.dsr_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE privacy.dsr_requests FORCE ROW LEVEL SECURITY;
ALTER TABLE privacy.dsr_tasks ENABLE ROW LEVEL SECURITY;
ALTER TABLE privacy.dsr_tasks FORCE ROW LEVEL SECURITY;
ALTER TABLE privacy.dsr_exports ENABLE ROW LEVEL SECURITY;
ALTER TABLE privacy.dsr_exports FORCE ROW LEVEL SECURITY;
ALTER TABLE privacy.dsr_export_links ENABLE ROW LEVEL SECURITY;
ALTER TABLE privacy.dsr_export_links FORCE ROW LEVEL SECURITY;
ALTER TABLE privacy.legal_holds ENABLE ROW LEVEL SECURITY;
ALTER TABLE privacy.legal_holds FORCE ROW LEVEL SECURITY;
ALTER TABLE privacy.status_history ENABLE ROW LEVEL SECURITY;
ALTER TABLE privacy.status_history FORCE ROW LEVEL SECURITY;
ALTER TABLE privacy.idempotency_keys ENABLE ROW LEVEL SECURITY;
ALTER TABLE privacy.idempotency_keys FORCE ROW LEVEL SECURITY;

-- Requests: HQ staff in their scope who hold a privacy permission (a second
-- wall behind the routes, security review of task 46), and the subject's
-- own rows by self policy (HQ is never in a subject's scope).
CREATE POLICY t_select ON privacy.dsr_requests FOR SELECT TO app_api
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[])
         AND ((SELECT core.caller_holds_hq_privacy_permission('privacy.dsr.manage'))
              OR (kind = 'access'
                  AND (SELECT core.caller_holds_hq_privacy_permission('core.data_export.approve')))));
CREATE POLICY self_select ON privacy.dsr_requests FOR SELECT TO app_api
  USING (tenant_id = app.hq_tenant_id() AND subject_person_id = (SELECT app.person_id()));
CREATE POLICY t_insert ON privacy.dsr_requests FOR INSERT TO app_api
  WITH CHECK (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY self_insert ON privacy.dsr_requests FOR INSERT TO app_api
  WITH CHECK (tenant_id = app.hq_tenant_id() AND subject_person_id = (SELECT app.person_id()));
CREATE POLICY t_update ON privacy.dsr_requests FOR UPDATE TO app_api
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]))
  WITH CHECK (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY requests_select ON privacy.dsr_requests FOR SELECT TO fn_privacy_requests
  USING (true);

CREATE POLICY t_select ON privacy.dsr_tasks FOR SELECT TO app_api
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[])
         AND (SELECT core.caller_holds_hq_privacy_permission('privacy.dsr.manage')));
CREATE POLICY t_insert ON privacy.dsr_tasks FOR INSERT TO app_api
  WITH CHECK (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY t_update ON privacy.dsr_tasks FOR UPDATE TO app_api
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]))
  WITH CHECK (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));

-- Exports: staff in scope; the subject only once released.
CREATE POLICY t_select ON privacy.dsr_exports FOR SELECT TO app_api
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[])
         AND ((SELECT core.caller_holds_hq_privacy_permission('privacy.dsr.manage')) OR (SELECT core.caller_holds_hq_privacy_permission('core.data_export.approve'))));
CREATE POLICY self_select ON privacy.dsr_exports FOR SELECT TO app_api
  USING (tenant_id = app.hq_tenant_id() AND subject_person_id = (SELECT app.person_id())
         AND released_at IS NOT NULL);
CREATE POLICY t_insert ON privacy.dsr_exports FOR INSERT TO app_api
  WITH CHECK (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY t_update ON privacy.dsr_exports FOR UPDATE TO app_api
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]))
  WITH CHECK (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
-- The purge reads every package row (an updated row must stay visible to
-- its SELECT policy); it changes only unpurged ones.
CREATE POLICY purge_select ON privacy.dsr_exports FOR SELECT TO fn_privacy_retention
  USING (true);
CREATE POLICY purge_update ON privacy.dsr_exports FOR UPDATE TO fn_privacy_retention
  USING (purged_at IS NULL)
  WITH CHECK (purged_at IS NOT NULL);

-- Links: only the account they were made for.
CREATE POLICY self_select ON privacy.dsr_export_links FOR SELECT TO app_api
  USING (tenant_id = app.hq_tenant_id() AND person_id = (SELECT app.person_id()));
CREATE POLICY self_insert ON privacy.dsr_export_links FOR INSERT TO app_api
  WITH CHECK (tenant_id = app.hq_tenant_id() AND person_id = (SELECT app.person_id()));
CREATE POLICY self_update ON privacy.dsr_export_links FOR UPDATE TO app_api
  USING (tenant_id = app.hq_tenant_id() AND person_id = (SELECT app.person_id()))
  WITH CHECK (tenant_id = app.hq_tenant_id() AND person_id = (SELECT app.person_id()));

CREATE POLICY t_select ON privacy.legal_holds FOR SELECT TO app_api
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[])
         AND ((SELECT core.caller_holds_hq_privacy_permission('privacy.legal_hold.manage')) OR (SELECT core.caller_holds_hq_privacy_permission('privacy.dsr.manage'))));
CREATE POLICY t_insert ON privacy.legal_holds FOR INSERT TO app_api
  WITH CHECK (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY t_update ON privacy.legal_holds FOR UPDATE TO app_api
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]))
  WITH CHECK (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY holds_select ON privacy.legal_holds FOR SELECT TO fn_privacy_requests
  USING (released_at IS NULL);
CREATE POLICY holds_select_retention ON privacy.legal_holds FOR SELECT TO fn_privacy_retention
  USING (released_at IS NULL);

CREATE POLICY t_select ON privacy.status_history FOR SELECT TO app_api
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[])
         AND ((SELECT core.caller_holds_hq_privacy_permission('privacy.dsr.manage')) OR (SELECT core.caller_holds_hq_privacy_permission('privacy.legal_hold.manage'))));
CREATE POLICY status_history_insert_history ON privacy.status_history FOR INSERT
  TO fn_privacy_requests
  WITH CHECK (actor_type = 'person' AND actor_id = (SELECT app.person_id()));

CREATE POLICY idempotency_keys_select ON privacy.idempotency_keys FOR SELECT TO app_api
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[])
         AND principal_id = (SELECT app.person_id()));
CREATE POLICY idempotency_keys_select_self ON privacy.idempotency_keys FOR SELECT TO app_api
  USING (tenant_id = app.hq_tenant_id() AND principal_id = (SELECT app.person_id()));
CREATE POLICY idempotency_keys_insert ON privacy.idempotency_keys FOR INSERT TO app_api
  WITH CHECK (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[])
              AND principal_id = (SELECT app.person_id()));
CREATE POLICY idempotency_keys_insert_self ON privacy.idempotency_keys FOR INSERT TO app_api
  WITH CHECK (tenant_id = app.hq_tenant_id() AND principal_id = (SELECT app.person_id()));
CREATE POLICY idempotency_keys_purge_select ON privacy.idempotency_keys FOR SELECT
  TO fn_privacy_retention
  USING (expires_at < pg_catalog.now());
CREATE POLICY idempotency_keys_purge_delete ON privacy.idempotency_keys FOR DELETE
  TO fn_privacy_retention
  USING (expires_at < pg_catalog.now());

-- ---------------------------------------------------------------------------
-- Grants (they must match apps/api/src/platform/db/checks/rls-manifest.ts)
-- ---------------------------------------------------------------------------

GRANT SELECT ON privacy.retention_rules TO app_api, app_api_hq, app_worker;
GRANT SELECT, INSERT, UPDATE ON privacy.retention_rules TO app_refdata_sync;

GRANT SELECT ON privacy.dsr_requests, privacy.dsr_tasks, privacy.dsr_exports,
  privacy.dsr_export_links, privacy.legal_holds, privacy.status_history TO app_api;
GRANT INSERT (tenant_id, subject_person_id, kind, rectify_fields, received_via)
  ON privacy.dsr_requests TO app_api;
GRANT UPDATE (status, intake_approved_by, due_at, extended_at, extension_reason_code,
              verification_method, refusal_basis)
  ON privacy.dsr_requests TO app_api;
GRANT INSERT (tenant_id, request_id, target, action, retention_rule_id, exemption_code, manual)
  ON privacy.dsr_tasks TO app_api;
GRANT UPDATE (status) ON privacy.dsr_tasks TO app_api;
GRANT INSERT (tenant_id, request_id, subject_person_id, dek_id, package_enc, package_sha256,
              size_bytes, sections, redactions)
  ON privacy.dsr_exports TO app_api;
GRANT UPDATE (dek_id, package_enc, package_sha256, size_bytes, sections, redactions, released_at)
  ON privacy.dsr_exports TO app_api;
GRANT INSERT (tenant_id, export_id, token_sha256) ON privacy.dsr_export_links TO app_api;
GRANT UPDATE (used_at) ON privacy.dsr_export_links TO app_api;
GRANT INSERT (tenant_id, scope_type, scope_id, reason_code, case_reference)
  ON privacy.legal_holds TO app_api;
GRANT UPDATE (release_requested_by, release_reason_code, released_by)
  ON privacy.legal_holds TO app_api;
GRANT SELECT ON privacy.idempotency_keys TO app_api;
GRANT INSERT (tenant_id, principal_id, key, route, request_hash, status_code, resource_type,
              resource_id)
  ON privacy.idempotency_keys TO app_api;

GRANT USAGE ON SCHEMA privacy, app TO fn_privacy_requests, fn_privacy_retention;
GRANT EXECUTE ON FUNCTION app.person_id(), app.uuidv7(), app.hq_tenant_id() TO fn_privacy_requests;
GRANT SELECT ON privacy.dsr_requests, privacy.legal_holds TO fn_privacy_requests;
GRANT INSERT (tenant_id, entity_type, entity_id, from_status, to_status, reason_code, actor_type,
              actor_id)
  ON privacy.status_history TO fn_privacy_requests;
GRANT SELECT, DELETE ON privacy.idempotency_keys TO fn_privacy_retention;
GRANT SELECT ON privacy.retention_rules, privacy.legal_holds TO fn_privacy_retention;
GRANT SELECT, UPDATE (package_enc, purged_at) ON privacy.dsr_exports TO fn_privacy_retention;

-- Core's privacy functions (next migration) ask this check as their owner.
GRANT USAGE ON SCHEMA privacy TO fn_core_identity;
GRANT EXECUTE ON FUNCTION privacy.request_allows(text, uuid, uuid) TO fn_core_identity;
-- The worker runs the purges.
GRANT EXECUTE ON FUNCTION privacy.purge_expired_idempotency_keys(integer),
  privacy.purge_expired_export_packages(integer) TO app_worker;

-- The definers now belong to their NOLOGIN owners; their triggers exist.
-- ALTER ... OWNER TO needs CREATE on the schema for the new owner; granted
-- only for the hand-over.
GRANT CREATE ON SCHEMA privacy TO fn_privacy_requests, fn_privacy_retention;
ALTER FUNCTION privacy.record_privacy_status() OWNER TO fn_privacy_requests;
ALTER FUNCTION privacy.request_allows(text, uuid, uuid) OWNER TO fn_privacy_requests;
ALTER FUNCTION privacy.purge_expired_idempotency_keys(integer) OWNER TO fn_privacy_retention;
ALTER FUNCTION privacy.purge_expired_export_packages(integer) OWNER TO fn_privacy_retention;
REVOKE CREATE ON SCHEMA privacy FROM fn_privacy_requests, fn_privacy_retention;
