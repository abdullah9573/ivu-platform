-- migration: no-transaction
-- One credit note per withdrawal refund (Milestone 2 task 6; D20: indexes on
-- existing tables are built CONCURRENTLY).
CREATE UNIQUE INDEX CONCURRENTLY credit_notes_refund_once
  ON finance.credit_notes (tenant_id, refund_id) WHERE refund_id IS NOT NULL;
