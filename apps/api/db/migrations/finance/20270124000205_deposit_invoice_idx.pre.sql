-- migration: no-transaction
-- One live deposit invoice per deposit condition (Milestone 2 task 5;
-- migration 20270124000200): a cancelled one may be drafted again. D20:
-- indexes on existing tables are built CONCURRENTLY.
CREATE UNIQUE INDEX CONCURRENTLY invoices_deposit_condition_live
  ON finance.invoices (tenant_id, deposit_condition_id)
  WHERE deposit_condition_id IS NOT NULL AND status <> 'cancelled';
