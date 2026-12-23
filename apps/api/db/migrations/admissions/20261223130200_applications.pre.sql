-- Applications and their documents (Milestone 1 task 24; SRS CMS-ADM-02,
-- OPS-02, REG-02; data model 2.6, 2.19.4; database design D2 kind H, D3,
-- D8, D9, D14; decision log 2026-12-23). The rules are in 20261223130100.
--
-- admissions.applications (kind H): HQ's record of one person's
--   application, with the franchise handling it. Readable by the applicant
--   (self scope), by staff of the handling tenant and by HQ, never as a
--   draft by anyone but the applicant (data minimisation). The applicant
--   writes only a bare draft and then its answers, the privacy notice
--   they read and a withdrawal; submit_application() alone submits (the
--   handling tenant from the published catalog entry, never the caller),
--   reassign_application() alone moves it to another tenant.
--   The answers are encrypted under the person's own data key (D14:
--   personal data only in core.person_pii or encrypted under the person's
--   key; erasure crypto-shreds them with the key), so the data model's
--   `form_answers jsonb` is `form_answers_enc` here (decision log
--   2026-12-23).
-- admissions.application_documents (kind H child): the applicant's own
--   uploads attached to the draft, each a checked core.files row (loose).
--   An identity document has its own sensitive upload purpose and never
--   travels as academic evidence (milestone Decisions 51): a CHECK ties
--   the kind `id` to the purpose `admissions.identity_document`.
-- admissions.status_history: application rows (the status timeline, on
--   the HQ tenant) and reassignment rows (`admissions.application_handler`,
--   the status repeated with HQ's reason code). The wider checks are added
--   NOT VALID here and validated after the deploy (20261223130400): between
--   the two phases application writes fail closed (new routes only).
--
-- Squawk: row versions are small bounded integers, not keys; the new
-- status_history checks are added NOT VALID and validated in the post file.
-- squawk-ignore-file prefer-bigint-over-int
--
-- migration-safety: allow GRANT, OWNER_TO -- reason: exact grants of the RLS manifest entries (app_api writes the declared columns under self policies; fn_admissions_submit submits and converts leads; fn_admissions_dedupe reassigns; fn_core_person_links reads submitted applications for the person links) and the hand-overs of the definers of 20261223130100 to their NOLOGIN owners (D3)

-- ---------------------------------------------------------------------------
-- applications
-- ---------------------------------------------------------------------------

CREATE TABLE admissions.applications (
  id uuid PRIMARY KEY DEFAULT app.uuidv7(),
  -- The applicant (core.persons, loose): the signed-in person, never a copy
  -- of their contact details.
  person_id uuid NOT NULL,
  -- The published catalog entry the draft was started from (admissions,
  -- same schema but a plain reference: an entry of any tenant); its intake
  -- and program version are copied by the guard (loose references).
  catalog_entry_id uuid NOT NULL,
  intake_id uuid NOT NULL,
  program_version_id uuid NOT NULL,
  -- The tenant handling the application now (core.tenants, loose): the
  -- entry's tenant at submission, changed only by HQ's reassignment.
  handling_tenant_id uuid,
  -- The lead the submission converted (admissions.leads of that tenant).
  lead_tenant_id uuid,
  lead_id uuid,
  -- The reference given to the applicant at submission. It reads nothing
  -- by itself: every read needs the applicant's sign-in or staff scope.
  application_number text CONSTRAINT applications_number_format
    CHECK (application_number ~ '^A[0-9]{4}-[0-9]{7,}$'),
  -- The privacy notice version the applicant read (privacy.notice_versions,
  -- loose) and when, set by the guard.
  policy_version_id uuid,
  policy_accepted_at timestamptz,
  -- The draft answers, encrypted under the person's data key (D14).
  answers_dek_id uuid,
  form_answers_enc bytea CONSTRAINT applications_answers_envelope CHECK (
    pg_catalog.substr(form_answers_enc, 1, 4) = '\x49564501'::bytea
    AND pg_catalog.length(form_answers_enc) BETWEEN 32 AND 16384),
  status text NOT NULL DEFAULT 'draft' CONSTRAINT applications_status_known CHECK (status IN (
    'draft', 'submitted', 'under_review', 'waitlisted', 'offer_made', 'accepted', 'declined',
    'rejected', 'withdrawn')),
  submitted_at timestamptz,
  row_version integer NOT NULL DEFAULT 1
    CONSTRAINT applications_row_version_positive CHECK (row_version > 0),
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  CONSTRAINT applications_answers_pair
    CHECK ((form_answers_enc IS NULL) = (answers_dek_id IS NULL)),
  CONSTRAINT applications_policy_pair
    CHECK ((policy_version_id IS NULL) = (policy_accepted_at IS NULL)),
  CONSTRAINT applications_lead_pair CHECK ((lead_id IS NULL) = (lead_tenant_id IS NULL)),
  -- A submission sets the time, the number and the handling tenant together.
  CONSTRAINT applications_submission_set CHECK (
    (submitted_at IS NULL) = (application_number IS NULL)
    AND (submitted_at IS NULL) = (handling_tenant_id IS NULL)),
  CONSTRAINT applications_draft_unsubmitted CHECK (status <> 'draft' OR submitted_at IS NULL),
  CONSTRAINT applications_submitted_complete CHECK (
    status IN ('draft', 'withdrawn')
    OR (submitted_at IS NOT NULL AND policy_version_id IS NOT NULL
        AND form_answers_enc IS NOT NULL))
);
COMMENT ON TABLE admissions.applications IS
  'Applications (CMS-ADM-02): HQ-owned with a handling tenant (kind H); answers encrypted under the person''s key (D14).';
COMMENT ON COLUMN admissions.applications.id IS 'class=internal';
COMMENT ON COLUMN admissions.applications.person_id IS 'class=internal';
COMMENT ON COLUMN admissions.applications.catalog_entry_id IS 'class=internal';
COMMENT ON COLUMN admissions.applications.intake_id IS 'class=internal';
COMMENT ON COLUMN admissions.applications.program_version_id IS 'class=internal';
COMMENT ON COLUMN admissions.applications.handling_tenant_id IS 'class=internal';
COMMENT ON COLUMN admissions.applications.lead_tenant_id IS 'class=internal';
COMMENT ON COLUMN admissions.applications.lead_id IS 'class=internal';
COMMENT ON COLUMN admissions.applications.application_number IS 'class=internal';
COMMENT ON COLUMN admissions.applications.policy_version_id IS 'class=internal';
COMMENT ON COLUMN admissions.applications.policy_accepted_at IS 'class=internal';
COMMENT ON COLUMN admissions.applications.answers_dek_id IS 'class=internal';
COMMENT ON COLUMN admissions.applications.form_answers_enc IS 'class=pii; encrypted under the person key';
COMMENT ON COLUMN admissions.applications.status IS 'class=internal';
COMMENT ON COLUMN admissions.applications.submitted_at IS 'class=internal';
COMMENT ON COLUMN admissions.applications.row_version IS 'class=internal';
COMMENT ON COLUMN admissions.applications.created_at IS 'class=internal';
COMMENT ON COLUMN admissions.applications.updated_at IS 'class=internal';

CREATE UNIQUE INDEX applications_number_unique ON admissions.applications (application_number)
  WHERE application_number IS NOT NULL;
-- One live application per person and intake: a new one only after the
-- earlier one ended (withdrawn, rejected or declined, Decisions 50).
CREATE UNIQUE INDEX applications_one_live_per_intake ON admissions.applications (person_id, intake_id)
  WHERE status NOT IN ('withdrawn', 'rejected', 'declined');
-- The applicant's own list, and the handling tenant's list, by id.
CREATE INDEX applications_person_idx ON admissions.applications (person_id, id);
CREATE INDEX applications_handling_idx ON admissions.applications (handling_tenant_id, id)
  WHERE handling_tenant_id IS NOT NULL;

-- Converted leads (task 24, commit security review): when a lead was taken
-- out of duplicate matching (consent withdrawn; set on every shred too, so
-- its presence never tells a legal hold), and when its key was destroyed
-- (NULL after a shred = pending destruction, done by the worker).
ALTER TABLE admissions.leads
  ADD COLUMN matching_disabled_at timestamptz,
  ADD COLUMN dek_destroyed_at timestamptz;
COMMENT ON COLUMN admissions.leads.matching_disabled_at IS 'class=internal';
COMMENT ON COLUMN admissions.leads.dek_destroyed_at IS 'class=internal';
ALTER TABLE admissions.leads
  ADD CONSTRAINT leads_key_destroyed_after_shred
    CHECK (dek_destroyed_at IS NULL OR pii_shredded_at IS NOT NULL) NOT VALID;

CREATE SEQUENCE admissions.application_number_seq AS bigint;
COMMENT ON SEQUENCE admissions.application_number_seq IS
  'Application numbers (task 24): used only by admissions.submit_application().';

-- ---------------------------------------------------------------------------
-- application_documents
-- ---------------------------------------------------------------------------

CREATE TABLE admissions.application_documents (
  id uuid PRIMARY KEY DEFAULT app.uuidv7(),
  application_id uuid NOT NULL REFERENCES admissions.applications (id),
  kind text NOT NULL CONSTRAINT application_documents_kind_known
    CHECK (kind IN ('transcript', 'id', 'english_test', 'other')),
  -- The uploaded file (core.files on the HQ tenant, loose) and its purpose
  -- as the files module reported it when the document was attached.
  file_id uuid NOT NULL,
  file_purpose text NOT NULL CONSTRAINT application_documents_purpose_known
    CHECK (file_purpose IN ('admissions.evidence', 'admissions.identity_document')),
  attached_by uuid NOT NULL,
  -- Staff verification (task 26).
  verified_by uuid,
  verified_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  -- An identity document is never academic evidence, and nothing else is
  -- an identity document (milestone Decisions 51).
  CONSTRAINT application_documents_identity_purpose
    CHECK ((kind = 'id') = (file_purpose = 'admissions.identity_document')),
  CONSTRAINT application_documents_verified_pair
    CHECK ((verified_by IS NULL) = (verified_at IS NULL)),
  CONSTRAINT application_documents_file_once UNIQUE (application_id, file_id)
);
COMMENT ON TABLE admissions.application_documents IS
  'Documents of an application (CMS-ADM-02): the applicant''s own checked uploads; identity documents only under their sensitive purpose.';
COMMENT ON COLUMN admissions.application_documents.id IS 'class=internal';
COMMENT ON COLUMN admissions.application_documents.application_id IS 'class=internal';
COMMENT ON COLUMN admissions.application_documents.kind IS 'class=internal';
COMMENT ON COLUMN admissions.application_documents.file_id IS 'class=internal';
COMMENT ON COLUMN admissions.application_documents.file_purpose IS 'class=internal';
COMMENT ON COLUMN admissions.application_documents.attached_by IS 'class=internal';
COMMENT ON COLUMN admissions.application_documents.verified_by IS 'class=internal';
COMMENT ON COLUMN admissions.application_documents.verified_at IS 'class=internal';
COMMENT ON COLUMN admissions.application_documents.created_at IS 'class=internal';

-- ---------------------------------------------------------------------------
-- Triggers
-- ---------------------------------------------------------------------------

CREATE TRIGGER guard_change BEFORE INSERT OR UPDATE ON admissions.applications
  FOR EACH ROW EXECUTE FUNCTION admissions.guard_application_change();
CREATE TRIGGER record_status AFTER INSERT ON admissions.applications
  FOR EACH ROW EXECUTE FUNCTION admissions.record_application_status();
CREATE TRIGGER record_status_change AFTER UPDATE OF status ON admissions.applications
  FOR EACH ROW WHEN (OLD.status IS DISTINCT FROM NEW.status)
  EXECUTE FUNCTION admissions.record_application_status();
CREATE TRIGGER guard_change BEFORE INSERT OR DELETE ON admissions.application_documents
  FOR EACH ROW EXECUTE FUNCTION admissions.guard_application_document_change();

-- ---------------------------------------------------------------------------
-- Row-level security
-- ---------------------------------------------------------------------------

ALTER TABLE admissions.applications ENABLE ROW LEVEL SECURITY;
ALTER TABLE admissions.applications FORCE ROW LEVEL SECURITY;
ALTER TABLE admissions.application_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE admissions.application_documents FORCE ROW LEVEL SECURITY;

-- The applicant (self scope, data model 2.19.4); the handling tenant never
-- sees a draft (it has no handling tenant until submission); HQ through
-- all-tenant scope.
CREATE POLICY self_select ON admissions.applications FOR SELECT TO app_api
  USING (person_id = (SELECT app.person_id()));
CREATE POLICY self_insert ON admissions.applications FOR INSERT TO app_api
  WITH CHECK (person_id = (SELECT app.person_id()) AND status = 'draft');
CREATE POLICY self_update ON admissions.applications FOR UPDATE TO app_api
  USING (person_id = (SELECT app.person_id()))
  WITH CHECK (person_id = (SELECT app.person_id()));
-- Only submitted applications: a draft withdrawn before submission stays
-- the applicant's alone too (security review of task 24); and never a
-- withdrawn one: the handling franchise loses it with the withdrawal
-- (commit security review of task 24).
CREATE POLICY handling_select ON admissions.applications FOR SELECT TO app_api
  USING (submitted_at IS NOT NULL AND status <> 'withdrawn'
         AND handling_tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY hq_select ON admissions.applications FOR SELECT TO app_api_hq
  USING ((SELECT app.scope_all()) AND submitted_at IS NOT NULL);
-- The definers' owners (20261223130100): the submission reads and submits
-- a draft and, for an erasure, finds the person's applications; the
-- reassignment moves an open one; the person-link owner reads submitted
-- ones (core.link_applicant(), next migration).
CREATE POLICY submit_select ON admissions.applications FOR SELECT TO fn_admissions_submit
  USING (true);
CREATE POLICY submit_update ON admissions.applications FOR UPDATE TO fn_admissions_submit
  USING (status = 'draft') WITH CHECK (status = 'submitted');
CREATE POLICY reassign_select ON admissions.applications FOR SELECT TO fn_admissions_dedupe
  USING (status IN ('submitted', 'under_review', 'waitlisted'));
CREATE POLICY reassign_update ON admissions.applications FOR UPDATE TO fn_admissions_dedupe
  USING (status IN ('submitted', 'under_review', 'waitlisted'))
  WITH CHECK (status IN ('submitted', 'under_review', 'waitlisted'));

-- Documents follow their application's visibility (data model 2.6 child
-- policy); the applicant attaches and removes them on their own draft.
CREATE POLICY parent_select ON admissions.application_documents FOR SELECT TO app_api
  USING (application_id IN (SELECT a.id FROM admissions.applications a));
CREATE POLICY self_insert ON admissions.application_documents FOR INSERT TO app_api
  WITH CHECK (application_id IN (SELECT a.id FROM admissions.applications a
                                  WHERE a.person_id = (SELECT app.person_id())
                                    AND a.status = 'draft'));
CREATE POLICY self_delete ON admissions.application_documents FOR DELETE TO app_api
  USING (application_id IN (SELECT a.id FROM admissions.applications a
                             WHERE a.person_id = (SELECT app.person_id())
                               AND a.status = 'draft'));
CREATE POLICY hq_select ON admissions.application_documents FOR SELECT TO app_api_hq
  USING ((SELECT app.scope_all())
         AND application_id IN (SELECT a.id FROM admissions.applications a));

-- The applicant's idempotency keys: no tenant scope, so on the HQ tenant
-- with the caller as principal (data model 2.19.5, as franchise and
-- privacy self keys).
CREATE POLICY idempotency_keys_select_self ON admissions.idempotency_keys FOR SELECT TO app_api
  USING (tenant_id = app.hq_tenant_id() AND principal_id = (SELECT app.person_id()));
CREATE POLICY idempotency_keys_insert_self ON admissions.idempotency_keys FOR INSERT TO app_api
  WITH CHECK (tenant_id = app.hq_tenant_id() AND principal_id = (SELECT app.person_id()));

-- Leads: the submission converts an open lead of the handling tenant, and
-- the erasure step shreds converted ones (guard_lead_change()).
CREATE POLICY submit_select ON admissions.leads FOR SELECT TO fn_admissions_submit
  USING (status IN ('new', 'contacted', 'qualified', 'converted'));
CREATE POLICY submit_update ON admissions.leads FOR UPDATE TO fn_admissions_submit
  USING (status IN ('new', 'contacted', 'qualified', 'converted'))
  WITH CHECK (status = 'converted');
-- The submission reads the published entry the draft names.
CREATE POLICY submit_select ON admissions.catalog_entries FOR SELECT TO fn_admissions_submit
  USING (status = 'published');

-- The timeline of applications (HQ tenant): readable by whoever may read
-- the application (the subquery applies the applications policies:
-- applicant, handling tenant), written only by the status trigger's owner
-- and, for reassignments, by the reassignment's owner.
CREATE POLICY application_select ON admissions.status_history FOR SELECT TO app_api
  USING (entity_type IN ('admissions.application', 'admissions.application_handler')
         AND entity_id IN (SELECT a.id FROM admissions.applications a));
CREATE POLICY application_history_insert ON admissions.status_history FOR INSERT
  TO fn_admissions_history
  WITH CHECK (entity_type = 'admissions.application' AND tenant_id = app.hq_tenant_id()
              AND actor_type = 'person' AND actor_id = (SELECT app.person_id()));
CREATE POLICY reassign_insert ON admissions.status_history FOR INSERT TO fn_admissions_dedupe
  WITH CHECK (entity_type = 'admissions.application_handler' AND tenant_id = app.hq_tenant_id()
              AND actor_type = 'person' AND actor_id = (SELECT app.person_id()));
-- Task 23's tenant and HQ read policies would show every application row
-- (on the HQ tenant) to any HQ member, drafts included; they keep to lead
-- and catalog rows, and application rows follow the application
-- (security review of task 24).
ALTER POLICY t_select ON admissions.status_history
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[])
         AND entity_type IN ('admissions.lead', 'admissions.catalog_entry'));
ALTER POLICY hq_select ON admissions.status_history
  USING ((SELECT app.scope_all())
         AND (entity_type IN ('admissions.lead', 'admissions.catalog_entry')
              OR entity_id IN (SELECT a.id FROM admissions.applications a)));
ALTER TABLE admissions.status_history
  ADD CONSTRAINT status_history_entity_type_known_v3 CHECK (entity_type IN (
    'admissions.lead', 'admissions.catalog_entry', 'admissions.application',
    'admissions.application_handler')) NOT VALID;
-- A reassignment row repeats the status: the change is the handling
-- tenant, named by the reason code (data model 2.6).
ALTER TABLE admissions.status_history
  ADD CONSTRAINT status_history_status_changes_v2 CHECK (
    from_status IS DISTINCT FROM to_status
    OR (entity_type = 'admissions.application_handler' AND reason_code IS NOT NULL)) NOT VALID;
COMMENT ON TABLE admissions.status_history IS
  'Append-only status timeline of admissions entities (D8, D9): leads, catalog entries and applications (with HQ reassignments), each by its own trigger or definer.';

-- ---------------------------------------------------------------------------
-- Grants (they must match apps/api/src/platform/db/checks/rls-manifest.ts)
-- ---------------------------------------------------------------------------

GRANT SELECT ON admissions.applications, admissions.application_documents TO app_api, app_api_hq;
-- The applicant inserts a bare draft (the guard copies the intake and the
-- program version from the entry) and changes its answers, the notice and
-- the status (the guard allows only a withdrawal). No DELETE: a draft is
-- withdrawn, never deleted (D8).
GRANT INSERT (person_id, catalog_entry_id, answers_dek_id, form_answers_enc)
  ON admissions.applications TO app_api;
GRANT UPDATE (answers_dek_id, form_answers_enc, policy_version_id, status)
  ON admissions.applications TO app_api;
GRANT INSERT (application_id, kind, file_id, file_purpose), DELETE
  ON admissions.application_documents TO app_api;

GRANT USAGE ON SCHEMA admissions TO fn_admissions_submit;
GRANT USAGE ON SCHEMA app TO fn_admissions_submit;
GRANT EXECUTE ON FUNCTION app.person_id() TO fn_admissions_submit;
GRANT SELECT ON admissions.applications, admissions.catalog_entries, admissions.leads
  TO fn_admissions_submit;
GRANT UPDATE (status, submitted_at, handling_tenant_id, lead_tenant_id, lead_id,
              application_number)
  ON admissions.applications TO fn_admissions_submit;
GRANT UPDATE (status, converted_application_id, email_hmac, phone_hmac, pii_shredded_at,
              matching_disabled_at, dek_destroyed_at)
  ON admissions.leads TO fn_admissions_submit;
GRANT USAGE ON SEQUENCE admissions.application_number_seq TO fn_admissions_submit;

-- Staff shred a converted lead once its consent was withdrawn (the guard).
GRANT UPDATE (email_hmac, phone_hmac, pii_shredded_at, matching_disabled_at)
  ON admissions.leads TO app_api;

GRANT SELECT ON admissions.applications TO fn_admissions_dedupe;
GRANT UPDATE (handling_tenant_id) ON admissions.applications TO fn_admissions_dedupe;
GRANT INSERT (reason_code, correlation_id) ON admissions.status_history TO fn_admissions_dedupe;
-- The application timeline rows go to the HQ tenant (its policy reads it).
GRANT EXECUTE ON FUNCTION app.hq_tenant_id() TO fn_admissions_history;

GRANT EXECUTE ON FUNCTION admissions.submit_application(uuid, bytea, integer) TO app_api;
GRANT EXECUTE ON FUNCTION admissions.reassign_application(uuid, uuid, text, uuid) TO app_api;
GRANT EXECUTE ON FUNCTION admissions.shred_converted_leads(uuid, uuid) TO app_api;
GRANT EXECUTE ON FUNCTION admissions.current_application_notice(text) TO app_api;
GRANT EXECUTE ON FUNCTION admissions.person_lead_keys_pending(uuid) TO app_api;
GRANT EXECUTE ON FUNCTION app.hq_tenant_id(), app.tenant_ids() TO fn_admissions_submit;
GRANT EXECUTE ON FUNCTION admissions.shred_released_converted_leads(integer),
  admissions.pending_lead_key_destructions(timestamptz, uuid, integer),
  admissions.claim_lead_key_destruction(uuid, uuid),
  admissions.mark_lead_key_destroyed(uuid, uuid) TO app_worker;
-- The deferred shred reads the latest contact consent of converted leads.
GRANT SELECT ON privacy.consent_events TO fn_admissions_submit;
CREATE POLICY admissions_shred_select ON privacy.consent_events FOR SELECT
  TO fn_admissions_submit
  USING (subject_type = 'lead' AND purpose_code = 'recruitment_contact');

-- Hand-overs. ALTER ... OWNER TO needs CREATE on the schema for the new
-- owner; granted only for the hand-over and revoked right after.
GRANT CREATE ON SCHEMA admissions TO fn_admissions_submit, fn_admissions_dedupe,
  fn_admissions_history;
ALTER FUNCTION admissions.submit_application(uuid, bytea, integer) OWNER TO fn_admissions_submit;
ALTER FUNCTION admissions.shred_converted_leads(uuid, uuid) OWNER TO fn_admissions_submit;
ALTER FUNCTION admissions.shred_released_converted_leads(integer) OWNER TO fn_admissions_submit;
ALTER FUNCTION admissions.pending_lead_key_destructions(timestamptz, uuid, integer) OWNER TO fn_admissions_submit;
ALTER FUNCTION admissions.claim_lead_key_destruction(uuid, uuid) OWNER TO fn_admissions_submit;
ALTER FUNCTION admissions.mark_lead_key_destroyed(uuid, uuid) OWNER TO fn_admissions_submit;
ALTER FUNCTION admissions.person_lead_keys_pending(uuid) OWNER TO fn_admissions_submit;
ALTER FUNCTION admissions.reassign_application(uuid, uuid, text, uuid) OWNER TO fn_admissions_dedupe;
ALTER FUNCTION admissions.record_application_status() OWNER TO fn_admissions_history;
REVOKE CREATE ON SCHEMA admissions FROM fn_admissions_submit, fn_admissions_dedupe,
  fn_admissions_history;
