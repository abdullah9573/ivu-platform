-- Post-deploy half of widening the shared admissions timeline (Milestone 1
-- task 22; database design D20; pre-deploy half 20261222130310): task 23's
-- narrower checks (leads only; person or system actors) give way to the
-- wider ones added NOT VALID before the deploy, which are validated here.
-- Every existing row is a lead row by a person or the system, so the
-- validation finds nothing to refuse.

-- The dropped checks are strict subsets of the wider checks validated just
-- below, so no guarantee clients rely on is lost (Squawk ban-drop-constraint).
-- squawk-ignore ban-drop-constraint
ALTER TABLE admissions.status_history DROP CONSTRAINT status_history_entity_type_known;
-- squawk-ignore ban-drop-constraint
ALTER TABLE admissions.status_history DROP CONSTRAINT status_history_actor_type_known;
ALTER TABLE admissions.status_history VALIDATE CONSTRAINT status_history_entity_type_allowed;
ALTER TABLE admissions.status_history VALIDATE CONSTRAINT status_history_actor_type_allowed;
