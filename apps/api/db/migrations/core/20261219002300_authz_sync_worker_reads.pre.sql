-- The OpenFGA sync jobs re-read their source row under RLS (threat model
-- VK-2, OBX-6; database design D17 app_worker: "the same tenant-scoped
-- policies as app_api"; Milestone 0 task 13). A membership or grant event
-- becomes a tenant job; the worker opens a transaction scoped to the job's
-- tenant only and reads the membership or grant by id: a row outside that
-- tenant is invisible and the job is refused. Only the key and person
-- columns are granted: the job needs to know whose tuples to rebuild,
-- nothing more.
--
-- migration-safety: allow GRANT -- reason: app_worker gets column-level SELECT on the keys of memberships and role grants, under tenant-scoped policies (D17)

GRANT SELECT (tenant_id, id, person_id) ON core.memberships TO app_worker;
GRANT SELECT (tenant_id, id, membership_id) ON core.role_grants TO app_worker;

CREATE POLICY worker_select ON core.memberships FOR SELECT TO app_worker
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY worker_select ON core.role_grants FOR SELECT TO app_worker
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
