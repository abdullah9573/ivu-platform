-- migration: no-transaction
-- Reconciliation reads a provider account's payments by payment date (the
-- statement's days and the opening cutoff; Milestone 1 task 32 security
-- review; D20: indexes on existing tables are built CONCURRENTLY).
CREATE INDEX CONCURRENTLY payments_account_date_idx
  ON finance.payments (tenant_id, provider_account_id, payment_date);
