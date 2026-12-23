-- migration: no-transaction
-- The erasure step finds the leads converted into a person's applications
-- (Milestone 1 task 24, D14; D20: indexes on existing tables are built
-- CONCURRENTLY).
CREATE INDEX CONCURRENTLY leads_converted_application_idx
  ON admissions.leads (tenant_id, converted_application_id)
  WHERE converted_application_id IS NOT NULL;
