-- migration: no-transaction
-- The open sensitive helpdesk cases, for the worker's routing of the cases
-- that wait for a specialist (Milestone 1 task 55, review;
-- services.route_waiting_sensitive_cases(); D20: indexes on existing tables
-- are built CONCURRENTLY).
CREATE INDEX CONCURRENTLY tickets_waiting_idx
  ON services.tickets (tenant_id, id) WHERE sensitive AND status <> 'closed';
