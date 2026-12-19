-- OpenFGA tuple sync and drift check (database design D16; data model
-- 2.2 authz_sync_runs, 4.3; threat model FGA-1, FGA-3, TOP-5; Milestone 0
-- task 13).
--
-- OpenFGA is a projection of core (ADR-004). The sync worker computes the
-- expected tuples from these two read functions and repairs the store; the
-- hourly drift check records each run in core.authz_sync_runs.
--
-- The functions are SECURITY DEFINER, owned by fn_core_identity, which
-- already reads grants, memberships, the role catalog and the tree for the
-- identity lookups (task 12). They are cross-tenant reads by nature (like
-- the outbox relay): app_worker, the only grantee, never gets a tenant
-- scope from them. They return IDs, codes and times only, never personal
-- data. Their parameter selects which grants or edges to return; it is not
-- the caller's scope (D3 rule 4 is about scope).
--
-- migration-safety: allow GRANT, SECURITY_DEFINER, OWNER_TO -- reason: two read-only definer functions owned by the NOLOGIN fn_core_identity (D3), executable only by app_worker, and the manifest grants of core.authz_sync_runs

CREATE TABLE core.authz_sync_runs (
  id uuid NOT NULL DEFAULT app.uuidv7(),
  started_at timestamptz NOT NULL,
  finished_at timestamptz NOT NULL,
  expected_tuples bigint NOT NULL CONSTRAINT authz_sync_runs_expected_nonneg CHECK (expected_tuples >= 0),
  missing bigint NOT NULL CONSTRAINT authz_sync_runs_missing_nonneg CHECK (missing >= 0),
  extra bigint NOT NULL CONSTRAINT authz_sync_runs_extra_nonneg CHECK (extra >= 0),
  repaired bigint NOT NULL CONSTRAINT authz_sync_runs_repaired_nonneg CHECK (repaired >= 0),
  skipped bigint NOT NULL DEFAULT 0 CONSTRAINT authz_sync_runs_skipped_nonneg CHECK (skipped >= 0),
  status text NOT NULL
    CONSTRAINT authz_sync_runs_status_known CHECK (status IN ('in_sync', 'repaired', 'failed')),
  error_code text CONSTRAINT authz_sync_runs_error_code_format CHECK (error_code ~ '^[a-z][a-z0-9_]{0,63}$'),
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (id),
  CONSTRAINT authz_sync_runs_period CHECK (finished_at >= started_at),
  CONSTRAINT authz_sync_runs_status_matches CHECK (
    (status = 'in_sync' AND missing = 0 AND extra = 0 AND error_code IS NULL)
    OR (status = 'repaired' AND missing + extra > 0 AND error_code IS NULL)
    OR (status = 'failed' AND error_code IS NOT NULL))
);
COMMENT ON TABLE core.authz_sync_runs IS
  'Hourly OpenFGA drift check runs (D16): counts and a status code only.';
COMMENT ON COLUMN core.authz_sync_runs.id IS 'class=internal';
COMMENT ON COLUMN core.authz_sync_runs.started_at IS 'class=internal';
COMMENT ON COLUMN core.authz_sync_runs.finished_at IS 'class=internal';
COMMENT ON COLUMN core.authz_sync_runs.expected_tuples IS 'class=internal';
COMMENT ON COLUMN core.authz_sync_runs.missing IS 'class=internal';
COMMENT ON COLUMN core.authz_sync_runs.extra IS 'class=internal';
COMMENT ON COLUMN core.authz_sync_runs.repaired IS 'class=internal';
COMMENT ON COLUMN core.authz_sync_runs.skipped IS 'class=internal';
COMMENT ON COLUMN core.authz_sync_runs.status IS 'class=internal';
COMMENT ON COLUMN core.authz_sync_runs.error_code IS 'class=internal';
COMMENT ON COLUMN core.authz_sync_runs.created_at IS 'class=internal';

-- Kind G with RLS forced (like audit.verifications): only the worker
-- inserts and reads its runs; nothing updates or deletes them.
ALTER TABLE core.authz_sync_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE core.authz_sync_runs FORCE ROW LEVEL SECURITY;
CREATE POLICY worker_select ON core.authz_sync_runs FOR SELECT TO app_worker USING (true);
CREATE POLICY worker_insert ON core.authz_sync_runs FOR INSERT TO app_worker WITH CHECK (true);
GRANT SELECT, INSERT ON core.authz_sync_runs TO app_worker;

-- Every grant that gives access now or later: approved, not revoked, not
-- ended, of an active role, through an active membership that has not
-- ended. The window is the overlap of grant and membership, so an ended
-- membership also ends the grant's tuples. NULL means every person.
CREATE FUNCTION core.authz_grant_facts(p_person_id uuid)
  RETURNS TABLE (
    grant_id uuid,
    person_id uuid,
    tenant_id uuid,
    kind text,
    inherits_down boolean,
    scope_object_type text,
    scope_object_id uuid,
    valid_from timestamptz,
    valid_until timestamptz,
    permissions text[]
  )
  LANGUAGE plpgsql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  RETURN QUERY
    SELECT g.id, m.person_id, g.tenant_id, g.kind, r.inherits_down,
           g.scope_object_type, g.scope_object_id,
           GREATEST(g.valid_from, m.valid_from),
           -- LEAST ignores NULL: an open grant in an ending membership ends with it.
           LEAST(g.valid_to, m.valid_to),
           coalesce((SELECT pg_catalog.array_agg(rp.permission_code ORDER BY rp.permission_code)
                       FROM core.role_permissions rp
                      WHERE rp.role_id = r.id), '{}'::text[])
      FROM core.role_grants g
      JOIN core.memberships m ON m.tenant_id = g.tenant_id AND m.id = g.membership_id
      JOIN core.roles r ON r.id = g.role_id
     WHERE (p_person_id IS NULL OR m.person_id = p_person_id)
       AND g.status = 'approved'
       AND g.revoked_at IS NULL
       AND (g.valid_to IS NULL OR g.valid_to > pg_catalog.now())
       AND m.status = 'active'
       AND (m.valid_to IS NULL OR m.valid_to > pg_catalog.now())
       AND r.status = 'active'
     ORDER BY g.id;
END
$fn$;
COMMENT ON FUNCTION core.authz_grant_facts(uuid) IS
  'Grants that give access, for the OpenFGA tuple sync (D16, task 13). IDs, codes and times only.';

-- The current tree's parent edges (tenant_closure depth 1). NULL means
-- every edge; a tenant id means the edge to its parent.
CREATE FUNCTION core.authz_tenant_edges(p_tenant_id uuid)
  RETURNS TABLE (parent_id uuid, child_id uuid)
  LANGUAGE plpgsql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  RETURN QUERY
    SELECT c.ancestor_id, c.descendant_id
      FROM core.tenant_closure c
     WHERE c.depth = 1
       AND (p_tenant_id IS NULL OR c.descendant_id = p_tenant_id)
     ORDER BY c.descendant_id;
END
$fn$;
COMMENT ON FUNCTION core.authz_tenant_edges(uuid) IS
  'Parent edges of the current tenant tree, for the OpenFGA tuple sync (D16, task 13).';

REVOKE ALL ON FUNCTION core.authz_grant_facts(uuid), core.authz_tenant_edges(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION core.authz_grant_facts(uuid), core.authz_tenant_edges(uuid)
  TO app_worker;

-- Privileges first: the ACL moves with the ownership. CREATE on the schema
-- only for the hand-over.
GRANT CREATE ON SCHEMA core TO fn_core_identity;
ALTER FUNCTION core.authz_grant_facts(uuid) OWNER TO fn_core_identity;
ALTER FUNCTION core.authz_tenant_edges(uuid) OWNER TO fn_core_identity;
REVOKE CREATE ON SCHEMA core FROM fn_core_identity;
