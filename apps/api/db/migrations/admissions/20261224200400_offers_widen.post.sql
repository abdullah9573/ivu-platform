-- Post-deploy half of widening the eligibility outcomes and the shared
-- admissions timeline for offers and appeals (Milestone 1 task 27; database
-- design D20; pre-deploy half 20261224200300): task 26's outcome checks and
-- task 24's entity check give way to the wider ones added NOT VALID before
-- the deploy, validated here. Every existing row passed the narrower checks,
-- which the wider ones contain, so the validation finds nothing to refuse.

-- The dropped checks are strict subsets of the wider checks validated just
-- below, so no guarantee clients rely on is lost (Squawk ban-drop-constraint).
-- squawk-ignore ban-drop-constraint
ALTER TABLE admissions.eligibility_decisions DROP CONSTRAINT eligibility_decisions_outcome_known;
-- squawk-ignore ban-drop-constraint
ALTER TABLE admissions.eligibility_decisions DROP CONSTRAINT eligibility_decisions_kind_outcome;
-- eligibility_decisions_positive_authorized_v2 keeps the old rule for every
-- old outcome (eligible and exception_approved carry the gate's
-- authorization, every other outcome none) and adds it for appeal_upheld.
-- The ignore must sit on the line just before the DROP, so the statement is
-- one line.
-- squawk-ignore ban-drop-constraint
ALTER TABLE admissions.eligibility_decisions DROP CONSTRAINT eligibility_decisions_positive_authorized;
-- squawk-ignore ban-drop-constraint
ALTER TABLE admissions.status_history DROP CONSTRAINT status_history_entity_type_known_v3;
ALTER TABLE admissions.eligibility_decisions
  VALIDATE CONSTRAINT eligibility_decisions_outcome_known_v2;
ALTER TABLE admissions.eligibility_decisions
  VALIDATE CONSTRAINT eligibility_decisions_kind_outcome_v2;
ALTER TABLE admissions.eligibility_decisions
  VALIDATE CONSTRAINT eligibility_decisions_positive_authorized_v2;
ALTER TABLE admissions.status_history VALIDATE CONSTRAINT status_history_entity_type_known_v4;
