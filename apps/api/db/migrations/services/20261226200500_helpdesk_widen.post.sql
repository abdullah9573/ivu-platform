-- Post-deploy half of widening services.tickets and sensitive.case_access
-- for the helpdesk (Milestone 1 task 55; database design D20; pre-deploy
-- half 20261226200200): task 45's kind, priority, status, outcome, closing
-- and access-reason checks give way to the wider ones added NOT VALID before
-- the deploy, validated here with the new helpdesk shape check. Every
-- existing row is a safeguarding row that passed the narrower checks, which
-- the wider ones contain for that kind, so the validation finds nothing to
-- refuse.

-- The dropped checks are strict subsets of the wider checks validated just
-- below for every safeguarding row, so no guarantee is lost (Squawk
-- ban-drop-constraint). Each ignore sits on the line just before its DROP.
-- squawk-ignore ban-drop-constraint
ALTER TABLE services.tickets DROP CONSTRAINT tickets_kind_known;
-- squawk-ignore ban-drop-constraint
ALTER TABLE services.tickets DROP CONSTRAINT tickets_priority_known;
-- squawk-ignore ban-drop-constraint
ALTER TABLE services.tickets DROP CONSTRAINT tickets_status_known;
-- squawk-ignore ban-drop-constraint
ALTER TABLE services.tickets DROP CONSTRAINT tickets_outcome_known;
-- squawk-ignore ban-drop-constraint
ALTER TABLE services.tickets DROP CONSTRAINT tickets_closed;
-- squawk-ignore ban-drop-constraint
ALTER TABLE sensitive.case_access DROP CONSTRAINT case_access_reason_known;
-- squawk-ignore ban-drop-constraint
ALTER TABLE sensitive.case_access DROP CONSTRAINT case_access_reason_kind;
ALTER TABLE services.tickets VALIDATE CONSTRAINT tickets_kind_known_v2;
ALTER TABLE services.tickets VALIDATE CONSTRAINT tickets_priority_known_v2;
ALTER TABLE services.tickets VALIDATE CONSTRAINT tickets_status_known_v2;
ALTER TABLE services.tickets VALIDATE CONSTRAINT tickets_outcome_known_v2;
ALTER TABLE services.tickets VALIDATE CONSTRAINT tickets_closed_v2;
ALTER TABLE services.tickets VALIDATE CONSTRAINT tickets_helpdesk_shape;
ALTER TABLE sensitive.case_access VALIDATE CONSTRAINT case_access_reason_known_v2;
ALTER TABLE sensitive.case_access VALIDATE CONSTRAINT case_access_reason_kind_v2;
