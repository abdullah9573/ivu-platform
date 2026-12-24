-- Post-deploy of Milestone 2 task 6 (database design D20): the refund rule
-- floor (Decisions 36) and the credit note's refund link, added NOT VALID in
-- 20270101000100, are validated. A rule version below the floor would have
-- to be replaced first; the pilot has none (the two approvers checked the
-- floor by hand until now, decision log 2026-12-24).
ALTER TABLE finance.refund_rule_versions VALIDATE CONSTRAINT refund_rule_versions_floor;
ALTER TABLE finance.credit_notes VALIDATE CONSTRAINT credit_notes_refund_fk;
