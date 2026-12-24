-- Audit details of reviewer downloads (Milestone 1 task 6b; owner decision
-- 2026-12-23, milestone Decisions 53; database design D12; SEC-07).
--
-- An approver who decides a case may download that case's evidence files
-- (the reviewer read rule of the files module, issueReviewerDownload()).
-- Each link is audited as `core.file.reviewer_download_issued` on the
-- file's tenant stream, with the file as the target and the purpose, the
-- kind of case and the case id as plain details: codes and ids only, never
-- the file's content, key or name. Also in AUDIT_DETAIL_SCHEMAS (a test
-- compares them).
--
-- migration-safety: allow AUDIT_SCHEMA -- reason: registers the plain detail schema of the reviewer-download audit event (D12); no other statement touches the audit schema

INSERT INTO audit.detail_schemas (action, schema_version, allowed_keys, json_schema, approved_by,
                                  approved_at)
VALUES
  ('core.file.reviewer_download_issued', 1,
   ARRAY['case_id', 'case_type', 'purpose'],
   '{"type": "object", "additionalProperties": false,
     "required": ["case_id", "case_type", "purpose"],
     "properties": {
       "case_id": {"type": "string", "format": "uuid"},
       "case_type": {"enum": ["franchise.application", "franchise.agreement_version",
                              "franchise.teach_out_plan", "franchise.funding_check",
                              "franchise.activation"]},
       "purpose": {"type": "string", "format": "code"}}}',
   app.hq_tenant_id(), '2026-12-24T00:00:00Z');
