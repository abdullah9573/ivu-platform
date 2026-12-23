-- migration: no-transaction
-- The catalog's subject filter and the foreign key to curriculum.subjects
-- (task 22b; D20: indexes on existing tables are built CONCURRENTLY).
CREATE INDEX CONCURRENTLY programs_subject_idx ON curriculum.programs (subject_code);
