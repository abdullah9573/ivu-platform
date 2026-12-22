-- migration: no-transaction
-- Reconciliation looks for late payments only among those recorded since the
-- previous run of the account was proposed (Milestone 1 task 32 security
-- review; D20: indexes on existing tables are built CONCURRENTLY).
CREATE INDEX CONCURRENTLY payments_account_received_idx
  ON finance.payments (tenant_id, provider_account_id, received_at);
