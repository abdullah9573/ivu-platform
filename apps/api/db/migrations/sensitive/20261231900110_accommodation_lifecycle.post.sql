-- Post-deploy of task 67c (Milestone 1; database design D20): a correction
-- keeps its case and may keep its type, so task 67's one-per-case
-- constraint gives way to the partial index of 20261231900105, which still
-- allows one original row per case and type. No production accommodation
-- exists before task 67c (owner decision 2026-12-24); the replacement link
-- added NOT VALID before the deploy is validated here.

-- The index of 20261231900105 keeps the rule for original rows, so no
-- guarantee clients rely on is lost (Squawk ban-drop-constraint).
-- squawk-ignore ban-drop-constraint
ALTER TABLE sensitive.accommodations DROP CONSTRAINT accommodations_once_per_case;
ALTER TABLE sensitive.accommodations VALIDATE CONSTRAINT accommodations_replaces_fk;
