-- Audit details of refused payment webhooks (Milestone 1 task 31; database
-- design D6 "Webhooks", D12; threat model INT-1, AUD-7).
--
-- A refused webhook is never stored and has no tenant: it is audited on the
-- HQ stream as `finance.webhook.refused`, aggregated per provider, reason
-- and one-minute window (an event at the 1st, 10th, 100th, ... refusal of
-- the window, with the count so far), so a flood of forged requests cannot
-- bloat the audit log or bury a real signal. Every key holds a code or a
-- count, never request content or personal data. Also in
-- AUDIT_DETAIL_SCHEMAS (a test compares them).
--
-- migration-safety: allow AUDIT_SCHEMA -- reason: registers the plain detail schema of the refused-webhook audit event (D12); no other statement touches the audit schema

INSERT INTO audit.detail_schemas (action, schema_version, allowed_keys, json_schema, approved_by,
                                  approved_at)
VALUES
  ('finance.webhook.refused', 1,
   ARRAY['count', 'provider', 'reason', 'window_start'],
   '{"type": "object", "additionalProperties": false,
     "required": ["count", "provider", "reason", "window_start"],
     "properties": {
       "count": {"type": "integer"},
       "provider": {"type": "string", "format": "code"},
       "reason": {"enum": ["signature_missing", "signature_invalid", "timestamp_out_of_range",
                           "payload_invalid", "account_unknown", "rate_limited"]},
       "window_start": {"type": "string", "format": "code"}}}',
   app.hq_tenant_id(), '2026-12-22T00:00:00Z');
