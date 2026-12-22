-- Post-deploy half of 20261222100000 (database design D20; Milestone 1 task
-- 16, Decisions 20): the authorization-matrix constraints, added NOT VALID
-- before the deploy, are validated against the rows that exist.
--
-- Production holds no country policy and no program authorization yet
-- (Q-14, Q-29). A local database that holds the fixture authorization of
-- task 1, which has no sign-offs, fails here: reset it with
-- `pnpm dev:reset --yes` and apply the reference data again (decision log
-- 2026-12-22).
ALTER TABLE compliance.country_policies VALIDATE CONSTRAINT country_policies_signoffs_shape;
ALTER TABLE compliance.country_policies VALIDATE CONSTRAINT country_policies_review_shape;
ALTER TABLE compliance.country_policies VALIDATE CONSTRAINT country_policies_approved_complete;
ALTER TABLE compliance.program_authorizations VALIDATE CONSTRAINT program_authorizations_signoffs_complete;
