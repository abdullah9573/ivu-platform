-- Post-deploy of task 67c (Milestone 1; database design D20): the helpdesk
-- deletion guard now runs on the shared hold rule
-- (services.guard_helpdesk_ticket_delete_v2(), 20261231900400), so task
-- 55's trigger, which checked the same rule inline, goes. Both triggers ran
-- during the deploy; the refusal is the same.
DROP TRIGGER guard_helpdesk_delete ON services.tickets;
