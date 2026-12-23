-- Post-deploy half of widening the shared admissions timeline for
-- applications (Milestone 1 task 24; database design D20; pre-deploy half
-- 20261223130200): task 22's entity check (leads and catalog entries) and
-- task 23's "the status changes" check give way to the wider ones added NOT
-- VALID before the deploy, validated here. Every existing row is a lead or
-- catalog entry row whose status changed, so the validation finds nothing
-- to refuse.

-- The dropped checks are strict subsets of the wider checks validated just
-- below, so no guarantee clients rely on is lost (Squawk ban-drop-constraint).
-- squawk-ignore ban-drop-constraint
ALTER TABLE admissions.status_history DROP CONSTRAINT status_history_entity_type_allowed;
-- squawk-ignore ban-drop-constraint
ALTER TABLE admissions.status_history DROP CONSTRAINT status_history_status_changes;
ALTER TABLE admissions.status_history VALIDATE CONSTRAINT status_history_entity_type_known_v3;
ALTER TABLE admissions.status_history VALIDATE CONSTRAINT status_history_status_changes_v2;
ALTER TABLE admissions.leads VALIDATE CONSTRAINT leads_key_destroyed_after_shred;
