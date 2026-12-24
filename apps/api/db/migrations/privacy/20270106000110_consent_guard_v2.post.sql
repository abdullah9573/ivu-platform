-- Post-deploy of Milestone 1 task 33 (database design D20): the consent
-- insert guard runs on its second version (20270106000100), a word-for-word
-- copy with the public inquiry exception, so the first trigger goes.
DROP TRIGGER check_insert ON privacy.consent_events;
