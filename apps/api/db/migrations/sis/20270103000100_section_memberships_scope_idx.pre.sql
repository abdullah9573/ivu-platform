-- migration: no-transaction
-- The student branch of app.scope_sections (Milestone 2 task 13; data model
-- 2.19.1; D20: indexes on existing tables are built CONCURRENTLY).
CREATE INDEX CONCURRENTLY section_memberships_scope_idx
  ON sis.section_memberships (student_id, section_id) INCLUDE (valid_from, valid_to);
