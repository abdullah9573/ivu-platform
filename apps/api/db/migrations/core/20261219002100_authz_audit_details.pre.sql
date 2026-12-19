-- Audit details of the policy guard (database design D3 rule 5, D12;
-- data model 4.3; threat model FGA-5, TOP-6; Milestone 0 task 13).
--
-- The guard writes `core.authz.denied` for every refused permission check
-- (probing must leave a trace, FGA-5) and `core.global_scope.used` each
-- time all-tenant scope is granted to a request (D3). Both go to the HQ
-- stream through the existing app_api policies (the self policy for a
-- person, the scoped policy for a service); these rows only register their
-- plain details: the permission code and a reason code, never personal
-- data. Also in AUDIT_DETAIL_SCHEMAS (a test compares them).
--
-- migration-safety: allow AUDIT_SCHEMA -- reason: registers the two plain detail schemas of the policy guard's audit events (D12); no other statement touches the audit schema

INSERT INTO audit.detail_schemas (action, schema_version, allowed_keys, json_schema, approved_by,
                                  approved_at)
VALUES
  ('core.authz.denied', 1, ARRAY['permission', 'reason'],
   '{"type": "object", "additionalProperties": false,
     "required": ["permission", "reason"],
     "properties": {
       "permission": {"type": "string", "format": "code"},
       "reason": {"enum": ["no_rule", "wrong_principal", "invalid_object", "not_permitted",
                           "no_global_scope", "service_not_permitted"]}}}',
   app.hq_tenant_id(), '2026-12-19T00:00:00Z'),
  ('core.global_scope.used', 1, ARRAY['permission'],
   '{"type": "object", "additionalProperties": false,
     "required": ["permission"],
     "properties": {
       "permission": {"type": "string", "format": "code"}}}',
   app.hq_tenant_id(), '2026-12-19T00:00:00Z');
