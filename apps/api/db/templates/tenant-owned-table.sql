-- Template: tenant-owned tables (kind T), database design D1, D3, D18;
-- Milestone 0 task 8. Copy into a pre-deploy migration and replace
-- __SCHEMA__, __PARENT__ and __CHILD__. Not run by the migration runner; an
-- integration test (platform/db/tenancy/tenant-table-template.int.spec.ts)
-- renders it, runs it, and checks it with the database checks and the
-- cross-tenant kit, so the template itself stays correct.
--
-- Rules shown here:
-- - PRIMARY KEY (tenant_id, id); tenant_id never NULL; every index leads
--   with tenant_id (D3).
-- - A child points at its parent with a composite foreign key
--   (tenant_id, parent_id), so the database refuses a pointer into another
--   tenant even when application code has a bug (D1, D3).
-- - RLS ENABLE and FORCE; per-command policies (never FOR ALL), each TO a
--   named role; context read once per statement through (SELECT ...)
--   wrappers. The ::uuid[] cast keeps "= ANY (array)" (PostgreSQL would
--   otherwise read ANY ((SELECT ...)) as ANY (subquery)).
-- - app_api_hq gets the same commands gated by app.scope_all().
-- - UPDATE is granted per column, never on tenant_id or id, and a BEFORE
--   UPDATE trigger (app.refuse_tenant_key_change()) refuses a key change
--   even for a role with wider rights: a row never moves to another tenant,
--   not even between two tenants in the caller's scope (review SEC-2).
-- - No DELETE policy and no DELETE grant unless the manifest allows
--   deletes (D8); every column classified (D18).
-- - A manifest entry in platform/db/checks/rls-manifest.ts with kind T,
--   scopeColumns ['tenant_id'], the exact grants below and the column
--   UPDATE grants in columnGrants.

CREATE TABLE __SCHEMA__.__PARENT__ (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT app.uuidv7(),
  name text NOT NULL,
  -- Squawk: row_version is the D8 optimistic-lock counter, not a key.
  -- squawk-ignore prefer-bigint-over-int
  row_version integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id)
);
COMMENT ON COLUMN __SCHEMA__.__PARENT__.tenant_id IS 'class=internal';
COMMENT ON COLUMN __SCHEMA__.__PARENT__.id IS 'class=internal';
COMMENT ON COLUMN __SCHEMA__.__PARENT__.name IS 'class=internal';
COMMENT ON COLUMN __SCHEMA__.__PARENT__.row_version IS 'class=internal';
COMMENT ON COLUMN __SCHEMA__.__PARENT__.created_at IS 'class=internal';
COMMENT ON COLUMN __SCHEMA__.__PARENT__.updated_at IS 'class=internal';

CREATE TABLE __SCHEMA__.__CHILD__ (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT app.uuidv7(),
  parent_id uuid NOT NULL,
  note text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, parent_id) REFERENCES __SCHEMA__.__PARENT__ (tenant_id, id)
);
CREATE INDEX __CHILD___parent_idx ON __SCHEMA__.__CHILD__ (tenant_id, parent_id);
COMMENT ON COLUMN __SCHEMA__.__CHILD__.tenant_id IS 'class=internal';
COMMENT ON COLUMN __SCHEMA__.__CHILD__.id IS 'class=internal';
COMMENT ON COLUMN __SCHEMA__.__CHILD__.parent_id IS 'class=internal';
COMMENT ON COLUMN __SCHEMA__.__CHILD__.note IS 'class=internal';
COMMENT ON COLUMN __SCHEMA__.__CHILD__.created_at IS 'class=internal';

ALTER TABLE __SCHEMA__.__PARENT__ ENABLE ROW LEVEL SECURITY;
ALTER TABLE __SCHEMA__.__PARENT__ FORCE ROW LEVEL SECURITY;
CREATE POLICY t_select ON __SCHEMA__.__PARENT__ FOR SELECT TO app_api
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY t_insert ON __SCHEMA__.__PARENT__ FOR INSERT TO app_api
  WITH CHECK (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY t_update ON __SCHEMA__.__PARENT__ FOR UPDATE TO app_api
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]))
  WITH CHECK (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY hq_select ON __SCHEMA__.__PARENT__ FOR SELECT TO app_api_hq
  USING ((SELECT app.scope_all()));
CREATE POLICY hq_insert ON __SCHEMA__.__PARENT__ FOR INSERT TO app_api_hq
  WITH CHECK ((SELECT app.scope_all()));
CREATE POLICY hq_update ON __SCHEMA__.__PARENT__ FOR UPDATE TO app_api_hq
  USING ((SELECT app.scope_all()))
  WITH CHECK ((SELECT app.scope_all()));

ALTER TABLE __SCHEMA__.__CHILD__ ENABLE ROW LEVEL SECURITY;
ALTER TABLE __SCHEMA__.__CHILD__ FORCE ROW LEVEL SECURITY;
CREATE POLICY t_select ON __SCHEMA__.__CHILD__ FOR SELECT TO app_api
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY t_insert ON __SCHEMA__.__CHILD__ FOR INSERT TO app_api
  WITH CHECK (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY t_update ON __SCHEMA__.__CHILD__ FOR UPDATE TO app_api
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]))
  WITH CHECK (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY hq_select ON __SCHEMA__.__CHILD__ FOR SELECT TO app_api_hq
  USING ((SELECT app.scope_all()));
CREATE POLICY hq_insert ON __SCHEMA__.__CHILD__ FOR INSERT TO app_api_hq
  WITH CHECK ((SELECT app.scope_all()));
CREATE POLICY hq_update ON __SCHEMA__.__CHILD__ FOR UPDATE TO app_api_hq
  USING ((SELECT app.scope_all()))
  WITH CHECK ((SELECT app.scope_all()));

CREATE TRIGGER keep_tenant_key BEFORE UPDATE ON __SCHEMA__.__PARENT__
  FOR EACH ROW EXECUTE FUNCTION app.refuse_tenant_key_change();
CREATE TRIGGER keep_tenant_key BEFORE UPDATE ON __SCHEMA__.__CHILD__
  FOR EACH ROW EXECUTE FUNCTION app.refuse_tenant_key_change();

-- migration-safety: allow GRANT -- reason: exact grants of the manifest entry; UPDATE per column without tenant_id or id; no DELETE, no TRUNCATE (D8)
GRANT SELECT, INSERT ON __SCHEMA__.__PARENT__, __SCHEMA__.__CHILD__ TO app_api, app_api_hq;
GRANT UPDATE (name, row_version, updated_at) ON __SCHEMA__.__PARENT__ TO app_api, app_api_hq;
GRANT UPDATE (note) ON __SCHEMA__.__CHILD__ TO app_api, app_api_hq;
