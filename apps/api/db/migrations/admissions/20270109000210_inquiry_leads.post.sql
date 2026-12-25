-- Post-deploy of Milestone 1 task 33 (database design D20): the lead guard
-- runs on its second version (20270109000200), a word-for-word copy with the
-- public inquiry exception, so the first trigger goes.
DROP TRIGGER guard_change ON admissions.leads;
