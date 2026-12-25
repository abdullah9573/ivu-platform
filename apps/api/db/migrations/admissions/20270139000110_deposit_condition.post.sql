-- Post-deploy half of the deposit offer condition (Milestone 2 task 5;
-- database design D20; pre-deploy half 20270139000100): the narrower checks
-- give way to the wider ones added NOT VALID before the deploy, validated
-- here. Every existing condition has a counsellor's code, a person's
-- method and decider, so the validation finds nothing to refuse.

-- The dropped checks are strict subsets of the wider checks validated just
-- below, so no guarantee clients rely on is lost (Squawk ban-drop-constraint).
-- squawk-ignore ban-drop-constraint
ALTER TABLE admissions.offer_conditions DROP CONSTRAINT offer_conditions_code_known;
-- squawk-ignore ban-drop-constraint
ALTER TABLE admissions.offer_conditions DROP CONSTRAINT offer_conditions_method_known_v2;
-- squawk-ignore ban-drop-constraint
ALTER TABLE admissions.offer_conditions DROP CONSTRAINT offer_conditions_decided_set;
ALTER TABLE admissions.offer_conditions VALIDATE CONSTRAINT offer_conditions_code_known_v2;
ALTER TABLE admissions.offer_conditions VALIDATE CONSTRAINT offer_conditions_method_known_v3;
ALTER TABLE admissions.offer_conditions VALIDATE CONSTRAINT offer_conditions_decided_set_v2;
ALTER TABLE admissions.offer_conditions VALIDATE CONSTRAINT offer_conditions_payment_deposit;
