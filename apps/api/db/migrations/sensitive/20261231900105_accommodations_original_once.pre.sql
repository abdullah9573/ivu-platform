-- migration: no-transaction
-- One original accommodation per case and type (task 67c; D20: indexes on
-- existing tables are built CONCURRENTLY): corrections, which keep the case
-- and may keep the type, name the row they replace and are not counted.
CREATE UNIQUE INDEX CONCURRENTLY accommodations_original_once_per_case
  ON sensitive.accommodations (source_ticket_id, accommodation_type) WHERE replaces_id IS NULL;
