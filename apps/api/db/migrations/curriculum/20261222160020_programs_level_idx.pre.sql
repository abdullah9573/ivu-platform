-- migration: no-transaction
-- The catalog's level filter (task 22b; D20: indexes on existing tables are
-- built CONCURRENTLY).
CREATE INDEX CONCURRENTLY programs_level_idx ON curriculum.programs (level);
