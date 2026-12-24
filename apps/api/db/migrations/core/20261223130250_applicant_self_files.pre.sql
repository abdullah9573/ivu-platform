-- An applicant's own uploads (Milestone 1 task 24; SRS CMS-ADM-02; data
-- model 2.2 `files`, 2.19.5; database design D11, D15; milestone
-- Decisions 51; decision log 2026-12-23).
--
-- An applicant has no tenant scope, so, as for franchise applicants
-- (20261222110400), self policies let a signed-in person upload, complete
-- and read their OWN files on the HQ tenant, for the applicant's two self
-- purposes: `admissions.evidence` (academic evidence: certificates,
-- transcripts, English tests) and `admissions.identity_document` (an
-- identity document, classified `sensitive`: its object key is under
-- `sensitive/`, it has its own short retention category, and nobody but
-- its uploader reads it until the identity check of task 26 adds an
-- audited reader). The bytes still pass every check of task 6 in the
-- worker (size, SHA-256, malware scan, magic bytes).
--
-- No new grant: app_api already holds the column grants of task 6.

CREATE POLICY files_select_self_applicant ON core.files FOR SELECT TO app_api
  USING (tenant_id = app.hq_tenant_id()
         AND purpose IN ('admissions.evidence', 'admissions.identity_document')
         AND uploaded_by = (SELECT app.person_id()));
CREATE POLICY files_insert_self_applicant ON core.files FOR INSERT TO app_api
  WITH CHECK (tenant_id = app.hq_tenant_id()
              AND purpose IN ('admissions.evidence', 'admissions.identity_document')
              AND uploaded_by = (SELECT app.person_id())
              AND owner_person_id = (SELECT app.person_id()));
CREATE POLICY files_update_self_applicant ON core.files FOR UPDATE TO app_api
  USING (tenant_id = app.hq_tenant_id()
         AND purpose IN ('admissions.evidence', 'admissions.identity_document')
         AND uploaded_by = (SELECT app.person_id()))
  WITH CHECK (tenant_id = app.hq_tenant_id()
              AND purpose IN ('admissions.evidence', 'admissions.identity_document')
              AND uploaded_by = (SELECT app.person_id()));

-- The second wall (security review of task 24): an identity document is
-- readable and changeable through app_api only by its uploader, whatever
-- tenant scope the caller holds (HQ staff hold the HQ tenant, where these
-- rows live). Restrictive, so it narrows every permissive policy above and
-- the tenant ones of task 6. The worker (app_worker) still checks the
-- bytes. Task 26's audited staff reader needs its own definer or policy.
CREATE POLICY files_identity_select_uploader_only ON core.files AS RESTRICTIVE FOR SELECT
  TO app_api
  USING (purpose <> 'admissions.identity_document'
         OR uploaded_by = (SELECT app.person_id()));
CREATE POLICY files_identity_update_uploader_only ON core.files AS RESTRICTIVE FOR UPDATE
  TO app_api
  USING (purpose <> 'admissions.identity_document'
         OR uploaded_by = (SELECT app.person_id()))
  WITH CHECK (purpose <> 'admissions.identity_document'
              OR uploaded_by = (SELECT app.person_id()));
