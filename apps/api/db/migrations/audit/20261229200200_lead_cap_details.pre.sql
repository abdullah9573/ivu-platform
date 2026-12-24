-- Audit details of the per-tenant daily lead limit (Milestone 1 task 23b;
-- owner decision 2026-12-23; database design D12; SRS SEC-08; threat model
-- AUD-5).
--
-- - `admissions.lead_daily_cap.changed`: HQ changed a franchise's limit;
--   the limit before and after and the change's version number. The person
--   is the event's actor; the franchise is the stream and the target.
-- - `admissions.lead.create_refused`: a new lead was refused at the limit;
--   the number of leads of the last day and the limit, never anything
--   about the lead (it was not stored).
-- Every key holds a count, never personal data. Also in
-- AUDIT_DETAIL_SCHEMAS (a test compares them).
--
-- migration-safety: allow AUDIT_SCHEMA -- reason: registers the plain detail schemas of the lead-limit audit events (D12); no other statement touches the audit schema

INSERT INTO audit.detail_schemas (action, schema_version, allowed_keys, json_schema, approved_by,
                                  approved_at)
VALUES
  ('admissions.lead_daily_cap.changed', 1,
   ARRAY['daily_cap', 'previous_cap', 'version'],
   '{"type": "object", "additionalProperties": false,
     "required": ["daily_cap", "previous_cap", "version"],
     "properties": {
       "daily_cap": {"type": "integer"},
       "previous_cap": {"type": "integer"},
       "version": {"type": "integer"}}}',
   app.hq_tenant_id(), '2026-12-24T00:00:00Z'),
  ('admissions.lead.create_refused', 1,
   ARRAY['daily_cap', 'lead_count'],
   '{"type": "object", "additionalProperties": false,
     "required": ["daily_cap", "lead_count"],
     "properties": {
       "daily_cap": {"type": "integer"},
       "lead_count": {"type": "integer"}}}',
   app.hq_tenant_id(), '2026-12-24T00:00:00Z');
