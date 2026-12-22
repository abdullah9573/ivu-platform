-- Audit details of the affected-tenant query (Milestone 1 task 48; TEN-07,
-- TEN-05, SEC-12; database design D12; threat model AUD-5, AUD-6; runbook
-- docs/runbooks/incident-response.md).
--
-- Every run of the query writes `security.incident.affected_tenants_queried`
-- on the HQ stream: who asked (actor columns), for which incident (reason
-- code), with which selectors and window, and how much it found. Every key
-- holds an ID, a code (the window times as ISO 8601 text) or a count, never
-- personal data. Also in AUDIT_DETAIL_SCHEMAS (a test compares them).
--
-- migration-safety: allow AUDIT_SCHEMA -- reason: registers the plain detail schema of the affected-tenant query's audit event (D12); no other statement touches the audit schema

INSERT INTO audit.detail_schemas (action, schema_version, allowed_keys, json_schema, approved_by,
                                  approved_at)
VALUES
  ('security.incident.affected_tenants_queried', 1,
   ARRAY['action_prefix', 'actor_id', 'actor_session_id', 'after_tenant_id', 'correlation_id',
         'event_count', 'request_id', 'role_grant_id', 'subject_person_id', 'target_id',
         'tenant_count', 'window_from', 'window_to'],
   '{"type": "object", "additionalProperties": false,
     "required": ["event_count", "tenant_count", "window_from", "window_to"],
     "properties": {
       "action_prefix": {"type": "string", "format": "code"},
       "actor_id": {"type": "string", "format": "uuid"},
       "actor_session_id": {"type": "string", "format": "code"},
       "after_tenant_id": {"type": "string", "format": "uuid"},
       "correlation_id": {"type": "string", "format": "uuid"},
       "event_count": {"type": "integer"},
       "request_id": {"type": "string", "format": "uuid"},
       "role_grant_id": {"type": "string", "format": "uuid"},
       "subject_person_id": {"type": "string", "format": "uuid"},
       "target_id": {"type": "string", "format": "uuid"},
       "tenant_count": {"type": "integer"},
       "window_from": {"type": "string", "format": "code"},
       "window_to": {"type": "string", "format": "code"}}}',
   app.hq_tenant_id(), '2026-12-22T00:00:00Z');
