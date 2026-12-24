-- Post-deploy half of widening the sis timeline for course enrollments,
-- waitlist entries and holds (Milestone 1 task 29; database design D20;
-- pre-deploy half 20261230400200): task 28's entity check gives way to the
-- wider one added NOT VALID before the deploy, validated here. Every
-- existing row passed the narrower check, which the wider one contains, so
-- the validation finds nothing to refuse.

-- The dropped check is a strict subset of the wider check validated just
-- below, so no guarantee clients rely on is lost (Squawk ban-drop-constraint).
-- squawk-ignore ban-drop-constraint
ALTER TABLE sis.status_history DROP CONSTRAINT status_history_entity_known;
ALTER TABLE sis.status_history VALIDATE CONSTRAINT status_history_entity_known_v2;
COMMENT ON TABLE sis.status_history IS
  'Append-only business timeline of sis records (D8; tasks 28 and 29): program and course enrollments, waitlist entries and holds; codes and ids only.';
