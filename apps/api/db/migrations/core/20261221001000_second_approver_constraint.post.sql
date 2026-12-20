-- Post-deploy half of 20261221000400 (database design D20; Milestone 1 task
-- 1, owner decision 2026-12-19 on franchise_director).
--
-- second_approver_only_break_glass allowed a second approver on break-glass
-- grants only. The trigger core.role_grants_catalog_guard() now
-- holds that rule, widened to the roles with grant_needs_second_approver,
-- so the constraint goes. Until this file runs, the constraint refuses
-- every approval of such a role (fail closed).

-- Squawk: the guarantee is not removed; core.role_grants_catalog_guard()
-- (20261221000400) enforces it, widened, for every writer.
-- squawk-ignore ban-drop-constraint
ALTER TABLE core.role_grants DROP CONSTRAINT second_approver_only_break_glass;
ALTER TABLE core.roles VALIDATE CONSTRAINT roles_second_approver_privileged;
