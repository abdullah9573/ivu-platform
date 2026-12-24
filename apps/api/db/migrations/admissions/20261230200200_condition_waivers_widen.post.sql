-- Post-deploy half of the offer condition method `waiver` (Milestone 1 task
-- 27b; database design D20; pre-deploy half
-- 20261230200100_condition_waivers.pre.sql): task 27's method check gives
-- way to the wider one added NOT VALID before the deploy, validated here.
-- Every existing row passed the narrower check, which the wider one
-- contains, so the validation finds nothing to refuse.

-- The dropped check is a strict subset of offer_conditions_method_known_v2,
-- validated just below, so no guarantee clients rely on is lost (Squawk
-- ban-drop-constraint).
-- squawk-ignore ban-drop-constraint
ALTER TABLE admissions.offer_conditions DROP CONSTRAINT offer_conditions_method_known;
ALTER TABLE admissions.offer_conditions VALIDATE CONSTRAINT offer_conditions_method_known_v2;
