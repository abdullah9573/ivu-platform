-- The worker reads the academic sessions (Milestone 1 task 21; milestone
-- Decisions 44): the teach-out funding re-check job opens one re-check per
-- franchise when a term starts. Kind G, no personal data, no RLS (D2); the
-- worker only reads.
--
-- migration-safety: allow GRANT -- reason: the exact read grant of the RLS manifest entry for app_worker on sis.academic_sessions

GRANT SELECT ON sis.academic_sessions TO app_worker;
