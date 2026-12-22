-- The service principal of verified payment webhooks (Milestone 1 task 31;
-- database design D6 "Webhooks"; data model 4.1; CMS-FIN-02, FINF-04).
-- A provider's webhook carries no IVU token: it is authenticated only by
-- its signature. Once verified, the API records the event, the payment and
-- its ledger posting as this service (audit actor `service`), never as a
-- person and never as an AI agent: a domain service writes the financial
-- record after validation (AGENTS.md section 4). It has no identity
-- provider client, so no token can ever sign in as it. A fixed id, so every
-- cell names the same service in its audit events.
INSERT INTO core.service_principals (id, code, kind, db_role, owner_team, status, idp_client_id)
VALUES ('019b2a00-0000-7000-8000-0000000000a2', 'payment-webhooks', 'service', 'app_api',
        'finance', 'active', NULL);
