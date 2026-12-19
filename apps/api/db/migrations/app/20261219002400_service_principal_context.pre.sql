-- The acting service principal in the transaction context (database design
-- D3, D21; threat model OBX-1; Milestone 0 task 13; decision log
-- 2026-12-19, task 10 round 2 Q-A). withTransactionContext() now also sets
-- app.service_principal_id (empty unless a verified service token acts, and
-- never together with app.person_id), so outbox events and idempotency keys
-- of a service can be bound to that service, exactly as a person's are
-- bound to app.person_id().
--
-- Fails closed like app.person_id(): unset or empty means NULL; a malformed
-- value raises an error. The RETURN form binds the body at creation time.

CREATE FUNCTION app.service_principal_id() RETURNS uuid
  LANGUAGE sql
  STABLE
  PARALLEL SAFE
  RETURN nullif(pg_catalog.current_setting('app.service_principal_id', true), '')::uuid;
COMMENT ON FUNCTION app.service_principal_id() IS
  'The acting service principal (task 13), from app.service_principal_id; NULL when unset (fails closed).';

REVOKE ALL ON FUNCTION app.service_principal_id() FROM PUBLIC;
-- Policies run with the rights of the querying role, so every login role
-- needs EXECUTE, as for app.person_id().
-- migration-safety: allow GRANT -- reason: every D17 login role reads the context through this function
GRANT EXECUTE ON FUNCTION app.service_principal_id()
  TO app_api, app_api_hq, app_worker, app_ai_gateway, app_ai_tutor, app_ai_grader, app_scoring,
     app_ai_ingest, app_outbox_relay, app_audit_sealer, app_audit_reader, app_reporting,
     app_consistency, app_refdata_sync;
