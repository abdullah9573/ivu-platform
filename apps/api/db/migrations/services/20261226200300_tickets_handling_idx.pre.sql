-- migration: no-transaction
-- A support queue: the non-sensitive helpdesk tickets of the queue's tenants
-- and one handling tenant, newest first (Milestone 1 task 55, review;
-- services.staff_tickets(); D3: indexes lead with the tenant; D20: indexes on
-- existing tables are built CONCURRENTLY).
CREATE INDEX CONCURRENTLY tickets_handling_idx
  ON services.tickets (tenant_id, handling_tenant_id, id DESC) WHERE sensitive = false;
