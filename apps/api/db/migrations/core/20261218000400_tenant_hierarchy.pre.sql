-- The tenant hierarchy (database design D2, D3, D7, D13; 03 §2.2; FMS-01,
-- TEN-01, TEN-02; Milestone 0 task 8).
--
-- core.tenants       kind Gr: global registry with RLS. HQ is a real row.
-- core.tenant_parents kind G, scope-defining: effective-dated parent history.
-- core.tenant_closure kind G, scope-defining: the current tree, one row per
--                    (ancestor, descendant), depth 0 for the tenant itself.
--
-- No app role writes any of them. Rows are written only by
-- core.create_tenant() and core.reparent_tenant() (next migration), owned by
-- the NOLOGIN role fn_core_tenancy, under the tree advisory lock (D13).

CREATE SCHEMA core;
COMMENT ON SCHEMA core IS 'Tenancy, identity and authorization (module core, D9).';

CREATE TABLE core.tenants (
  id uuid PRIMARY KEY DEFAULT app.uuidv7(),
  type text NOT NULL
    CONSTRAINT tenants_type_known
    CHECK (type IN ('hq', 'region', 'country', 'master_franchise', 'franchise', 'centre')),
  -- 1 to 200 characters, no control characters (review SEC-N7).
  name text NOT NULL
    CONSTRAINT tenants_name_shape
    CHECK (char_length(name) BETWEEN 1 AND 200 AND name !~ '[[:cntrl:]]'),
  legal_name text
    CONSTRAINT tenants_legal_name_shape
    CHECK (char_length(legal_name) BETWEEN 1 AND 200 AND legal_name !~ '[[:cntrl:]]'),
  -- The jurisdiction: an ISO 3166-1 code, a loose reference to ref.countries
  -- (no foreign key across schemas, D9), checked by core.create_tenant().
  country_code text CONSTRAINT tenants_country_code_format CHECK (country_code ~ '^[A-Z]{2}$'),
  home_cell text NOT NULL CONSTRAINT tenants_home_cell_format CHECK (home_cell ~ '^[a-z0-9][a-z0-9-]{0,31}$'),
  timezone text NOT NULL CONSTRAINT tenants_timezone_present CHECK (timezone <> ''),
  status text NOT NULL
    CONSTRAINT tenants_status_known
    CHECK (status IN ('prospect', 'applicant', 'due_diligence', 'approved', 'contracted',
                      'onboarding', 'active', 'suspended', 'expired', 'terminated', 'exited')),
  source_type text
    CONSTRAINT tenants_source_type_known
    CHECK (source_type IN ('franchise_application', 'centre_request')),
  source_id uuid,
  valid_from timestamptz NOT NULL DEFAULT now(),
  valid_to timestamptz,
  -- Squawk: row_version is the D8 optimistic-lock counter, not a key.
  -- squawk-ignore prefer-bigint-over-int
  row_version integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  -- HQ is exactly the row whose id is app.hq_tenant_id() (D2, D3).
  CONSTRAINT tenants_hq_id CHECK ((type = 'hq') = (id = app.hq_tenant_id())),
  -- A source is both columns or neither; region, country and HQ have none;
  -- franchise types and centres always have one (D13, V-N5).
  CONSTRAINT tenants_source_pair CHECK ((source_type IS NULL) = (source_id IS NULL)),
  CONSTRAINT tenants_source_by_type CHECK (
    (type IN ('hq', 'region', 'country') AND source_type IS NULL)
    OR (type IN ('master_franchise', 'franchise') AND source_type = 'franchise_application')
    OR (type = 'centre' AND source_type = 'centre_request')
  ),
  CONSTRAINT tenants_country_needed CHECK (type IN ('hq', 'region') OR country_code IS NOT NULL),
  CONSTRAINT tenants_valid_range CHECK (valid_to IS NULL OR valid_to > valid_from),
  CONSTRAINT tenants_row_version_positive CHECK (row_version > 0),
  -- One approved application or centre request creates one tenant only (D13).
  CONSTRAINT tenants_one_per_source UNIQUE (source_type, source_id)
);
COMMENT ON TABLE core.tenants IS
  'Tenant registry (D2 kind Gr). Written only by core.create_tenant() (fn_core_tenancy).';
COMMENT ON COLUMN core.tenants.id IS 'class=internal';
COMMENT ON COLUMN core.tenants.type IS 'class=internal';
COMMENT ON COLUMN core.tenants.name IS 'class=internal';
COMMENT ON COLUMN core.tenants.legal_name IS 'class=internal';
COMMENT ON COLUMN core.tenants.country_code IS 'class=internal';
COMMENT ON COLUMN core.tenants.home_cell IS 'class=internal';
COMMENT ON COLUMN core.tenants.timezone IS 'class=internal';
COMMENT ON COLUMN core.tenants.status IS 'class=internal';
COMMENT ON COLUMN core.tenants.source_type IS 'class=internal';
COMMENT ON COLUMN core.tenants.source_id IS 'class=internal';
COMMENT ON COLUMN core.tenants.valid_from IS 'class=internal';
COMMENT ON COLUMN core.tenants.valid_to IS 'class=internal';
COMMENT ON COLUMN core.tenants.row_version IS 'class=internal';
COMMENT ON COLUMN core.tenants.created_at IS 'class=internal';
COMMENT ON COLUMN core.tenants.updated_at IS 'class=internal';

-- Exactly one HQ row per cell (03 §2.2).
CREATE UNIQUE INDEX tenants_one_hq ON core.tenants (type) WHERE type = 'hq';

CREATE TABLE core.tenant_parents (
  tenant_id uuid NOT NULL REFERENCES core.tenants (id),
  valid_from timestamptz NOT NULL,
  parent_id uuid NOT NULL REFERENCES core.tenants (id),
  valid_to timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, valid_from),
  CONSTRAINT tenant_parents_not_self CHECK (parent_id <> tenant_id),
  CONSTRAINT tenant_parents_valid_range CHECK (valid_to IS NULL OR valid_to > valid_from),
  -- A tenant has at most one parent at any instant (D7, btree_gist).
  CONSTRAINT tenant_parents_no_overlap
    EXCLUDE USING gist (tenant_id WITH =, tstzrange(valid_from, valid_to) WITH &&)
);
COMMENT ON TABLE core.tenant_parents IS
  'Effective-dated parent history (D7, D13). Scope-defining: written only by fn_core_tenancy.';
COMMENT ON COLUMN core.tenant_parents.tenant_id IS 'class=internal';
COMMENT ON COLUMN core.tenant_parents.valid_from IS 'class=internal';
COMMENT ON COLUMN core.tenant_parents.parent_id IS 'class=internal';
COMMENT ON COLUMN core.tenant_parents.valid_to IS 'class=internal';
COMMENT ON COLUMN core.tenant_parents.created_at IS 'class=internal';
CREATE INDEX tenant_parents_parent_idx ON core.tenant_parents (parent_id);

CREATE TABLE core.tenant_closure (
  ancestor_id uuid NOT NULL REFERENCES core.tenants (id),
  descendant_id uuid NOT NULL REFERENCES core.tenants (id),
  -- Squawk: depth is a tree depth (a handful of levels), not a key.
  -- squawk-ignore prefer-bigint-over-int
  depth integer NOT NULL CONSTRAINT tenant_closure_depth_positive CHECK (depth >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (ancestor_id, descendant_id),
  CONSTRAINT tenant_closure_self_at_zero CHECK ((depth = 0) = (ancestor_id = descendant_id)),
  -- A tree: each tenant has exactly one ancestor at each depth. Also the
  -- index for "ancestors of a tenant".
  CONSTRAINT tenant_closure_one_ancestor_per_depth UNIQUE (descendant_id, depth)
);
COMMENT ON TABLE core.tenant_closure IS
  'Current tenant tree (D13). Scope-defining: written only by fn_core_tenancy.';
COMMENT ON COLUMN core.tenant_closure.ancestor_id IS 'class=internal';
COMMENT ON COLUMN core.tenant_closure.descendant_id IS 'class=internal';
COMMENT ON COLUMN core.tenant_closure.depth IS 'class=internal';
COMMENT ON COLUMN core.tenant_closure.created_at IS 'class=internal';

-- The HQ row and its closure row, written before row-level security is
-- enabled (FORCE binds this migration's owner too). HQ has no parent.
INSERT INTO core.tenants (id, type, name, home_cell, timezone, status)
VALUES (app.hq_tenant_id(), 'hq', 'Imperial Virtual University HQ', 'cell-1', 'UTC', 'active');
INSERT INTO core.tenant_closure (ancestor_id, descendant_id, depth)
VALUES (app.hq_tenant_id(), app.hq_tenant_id(), 0);

-- Kind Gr (D2): RLS and FORCE; app roles have SELECT policies only.
ALTER TABLE core.tenants ENABLE ROW LEVEL SECURITY;
ALTER TABLE core.tenants FORCE ROW LEVEL SECURITY;

-- Policy template (D3): per command, TO a named role, context read once per
-- statement through (SELECT ...) wrappers (InitPlan).
CREATE POLICY tenants_select ON core.tenants FOR SELECT TO app_api
  USING (id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY tenants_hq_select ON core.tenants FOR SELECT TO app_api_hq
  USING ((SELECT app.scope_all()));
-- The function owner reads and inserts; the functions check scope and
-- source themselves (D3 rule 4).
CREATE POLICY tenants_fn_select ON core.tenants FOR SELECT TO fn_core_tenancy
  USING (true);
CREATE POLICY tenants_fn_insert ON core.tenants FOR INSERT TO fn_core_tenancy
  WITH CHECK (true);

-- Grants: app roles read only; only fn_core_tenancy writes (scope-defining,
-- D2). The tree tables are kind G (no personal data), read without RLS.
-- migration-safety: allow GRANT -- reason: exact grants of the RLS manifest; app roles SELECT only, the function owner writes (D3)
GRANT USAGE ON SCHEMA core TO app_api, app_api_hq, fn_core_tenancy;
GRANT SELECT ON core.tenants, core.tenant_parents, core.tenant_closure TO app_api, app_api_hq;
GRANT SELECT, INSERT ON core.tenants TO fn_core_tenancy;
GRANT SELECT, INSERT ON core.tenant_parents TO fn_core_tenancy;
-- A parent row is only ever closed: valid_to is the one column it updates.
GRANT UPDATE (valid_to) ON core.tenant_parents TO fn_core_tenancy;
GRANT SELECT, INSERT, DELETE ON core.tenant_closure TO fn_core_tenancy;
