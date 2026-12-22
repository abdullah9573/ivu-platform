-- Self-scope file uploads (Milestone 1 task 19; FMS-05 "collect ...
-- documents securely"; data model 2.2 `files`, 2.19.5; database design D3,
-- D11; decision log 2026-12-22).
--
-- A franchise applicant has no tenant scope (they are nobody's staff), so
-- task 6's policies, which follow the tenant scope, give them no file. These
-- policies let a signed-in person upload, complete and read their OWN files
-- of the self purpose `franchise.application` on the HQ tenant, the same
-- self-scope pattern as idempotency keys and outbox rows (2.19.5): the row
-- must name the caller as uploader and owner. The bytes still go through
-- every check of task 6 (size, SHA-256, malware scan, magic bytes) in the
-- worker, which runs in the HQ tenant like any other job; a self file is
-- downloadable only once it is `available`, and only by its uploader through
-- these routes. HQ reviewers read the row through their tenant scope (HQ).
--
-- No new grant: app_api already holds the column grants of task 6. Only
-- policies are added, each bound to the caller, the HQ tenant and the one
-- self purpose.

CREATE POLICY files_select_self ON core.files FOR SELECT TO app_api
  USING (tenant_id = app.hq_tenant_id()
         AND purpose = 'franchise.application'
         AND uploaded_by = (SELECT app.person_id()));
CREATE POLICY files_insert_self ON core.files FOR INSERT TO app_api
  WITH CHECK (tenant_id = app.hq_tenant_id()
              AND purpose = 'franchise.application'
              AND uploaded_by = (SELECT app.person_id())
              AND owner_person_id = (SELECT app.person_id()));
CREATE POLICY files_update_self ON core.files FOR UPDATE TO app_api
  USING (tenant_id = app.hq_tenant_id()
         AND purpose = 'franchise.application'
         AND uploaded_by = (SELECT app.person_id()))
  WITH CHECK (tenant_id = app.hq_tenant_id()
              AND purpose = 'franchise.application'
              AND uploaded_by = (SELECT app.person_id()));
