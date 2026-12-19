-- Service principals write outbox events and idempotency keys (database
-- design D13; threat model OBX-1, OBX-6; Milestone 0 task 13). Resolves the
-- `TODO(M0-13)` note in the applied migration
-- 20261219000300_outbox_idempotency.pre.sql (an applied file never
-- changes): as recorded on 2026-12-19 (task 10 round 2, Q-A), a service is
-- bound exactly like a person, never looser:
--
-- - an outbox event of a service names it: actor_type = 'service' and
--   actor_id = app.service_principal_id(), with no person in the context;
-- - an idempotency key of a service belongs to it: principal_id =
--   app.service_principal_id(), with no person in the context.
--
-- Both stay inside the transaction's tenant scope (app.tenant_ids()). The
-- service principal comes only from the verified service token through
-- withTransactionContext(), never from the request. The restrictive
-- outbox_no_tree_events policy still applies.

CREATE POLICY outbox_insert_service ON core.outbox FOR INSERT TO app_api
  WITH CHECK (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[])
              AND (SELECT app.person_id()) IS NULL
              AND actor_type = 'service'
              AND actor_id = (SELECT app.service_principal_id()));

CREATE POLICY idempotency_keys_select_service ON core.idempotency_keys FOR SELECT TO app_api
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[])
         AND (SELECT app.person_id()) IS NULL
         AND principal_id = (SELECT app.service_principal_id()));
CREATE POLICY idempotency_keys_insert_service ON core.idempotency_keys FOR INSERT TO app_api
  WITH CHECK (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[])
              AND (SELECT app.person_id()) IS NULL
              AND principal_id = (SELECT app.service_principal_id()));
