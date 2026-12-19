-- Role catalog additions for the tenant API (Milestone 0 task 14; data
-- model 4.5; database design D3 rules 1 to 3, D16; FMS-01; threat model
-- TOP-2, TOP-3). Decision log 2026-12-19 (task 14, taken under standing
-- authority; the role and its conflicts were approved by the owner on
-- 2026-12-19).
--
-- core.tenant.create  POST /v1/tenants. core.create_tenant() creates a
--                     region or a country only with all-tenant scope on the
--                     HQ pool (task 8), so the route is a requires_global_scope
--                     route (D3 rule 1) and only a role that allows global
--                     scope can use it.
-- core.tenant.read    GET /v1/tenants/{id} and the child list: the tenant
--                     record of a tenant in the caller's own subtree.
--
-- New role hq_network_admin (HQ network administrator): scope HQ, inherits
-- down, all-tenant scope allowed (only for the routes whose permission it
-- holds, task 13 review B1), privileged, needs approval, phishing-resistant
-- MFA like every HQ privileged role. It is kept apart from the registrar
-- (academic records) and the HQ staff administrator (people), so the people
-- who shape the franchise network are not the people who manage staff or
-- records. Like the other HQ privileged roles it has no grantor: its first
-- holders come from the bootstrap runbook (docs/runbooks/hq-bootstrap-grants.md).
--
-- Seeded as reference data owned by the migration (kind R, D16), with fixed
-- ids that are the same in every cell (D23). The catalog trigger of
-- 20261219002600 writes one core.role.access_changed event per changed role,
-- so the OpenFGA tuples follow at once.

INSERT INTO core.permissions (code, module, is_sensitive)
VALUES
  ('core.tenant.create', 'core', false),
  ('core.tenant.read', 'core', false);

INSERT INTO core.roles (id, code, name, scope_level, object_scope_type, inherits_down,
                        allows_global_scope, requires_mfa, is_privileged, requires_approval)
VALUES
  ('019b2a00-0000-7000-8000-000000000112', 'hq_network_admin', 'HQ network administrator',
   'hq', NULL, true, true, true, true, true);

INSERT INTO core.role_permissions (role_id, permission_code)
SELECT r.id, p.code
  FROM (VALUES
    ('hq_network_admin', 'core.tenant.create'),
    ('hq_network_admin', 'core.tenant.read'),
    -- The people who manage staff or records in a tenant may read that
    -- tenant's record (its name, type and parent), never another's: the
    -- route checks the tenant object, and the subtree rule limits the reply.
    ('hq_staff_admin', 'core.tenant.read'),
    ('registrar', 'core.tenant.read'),
    ('franchise_admin', 'core.tenant.read')
  ) AS v (role_code, permission_code)
  JOIN core.roles r ON r.code = v.role_code
  JOIN core.permissions p ON p.code = v.permission_code;

-- Administering the network and auditing it stay apart (4.4), as for the
-- platform administrator; the staff administrator and the registrar keep
-- their own duties. The person who shapes the network never also runs a
-- franchise in it or approves its money (task 14 review, lead decision).
INSERT INTO core.role_conflicts (role_a_id, role_b_id, reason)
SELECT LEAST(a.id, b.id), GREATEST(a.id, b.id), v.reason
  FROM (VALUES
    ('hq_network_admin', 'security_auditor', 'administer_and_audit'),
    ('hq_network_admin', 'hq_staff_admin', 'network_and_staff'),
    ('hq_network_admin', 'registrar', 'network_and_records'),
    ('hq_network_admin', 'franchise_admin', 'network_and_franchise'),
    ('hq_network_admin', 'finance_approver', 'network_and_money')
  ) AS v (role_a, role_b, reason)
  JOIN core.roles a ON a.code = v.role_a
  JOIN core.roles b ON b.code = v.role_b;
