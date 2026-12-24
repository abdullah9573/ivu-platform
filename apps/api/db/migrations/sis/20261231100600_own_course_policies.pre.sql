-- The self policies of a student's own course changes (Milestone 1 task
-- 29b; SRS CMS-SIS-03; owner decision 2026-12-24; database design D3, D4).
--
-- The course definers' owner fn_sis_courses writes under per-command
-- policies (20261230400200) that refuse every course enrollment and
-- waitlist row of the acting person's own record: the second wall, after
-- sis.refuse_own_record(), against a registrar changing their own
-- registration (no self-approval; security review of task 29). Those
-- policies stay. The self steps of 20261231100300 to 20261231100500 write
-- the acting student's own rows, so four NEW permissive policies admit a
-- row only when
--   * it is the acting person's own (student_id = app.person_id()), and
--   * the transaction is marked as that person's self step
--     (`sis.own_step` = their id), which only sis.require_own_change() sets
--     after checking the catalog, and each self step clears when done.
-- The registrar's definers never set the mark and still call
-- sis.refuse_own_record() first, so a registrar acting on their own record
-- stays refused whatever a session sets. The rows a self step may write are
-- exactly the registrar's shapes (a new active enrollment or waiting place
-- created by the person; an active enrollment ended; a live place moved on).

CREATE POLICY courses_own_insert ON sis.course_enrollments FOR INSERT TO fn_sis_courses
  WITH CHECK (status = 'enrolled' AND row_version = 1
              AND student_id = (SELECT app.person_id())
              AND created_by = (SELECT app.person_id())
              AND pg_catalog.current_setting('sis.own_step', true)
                  = (SELECT app.person_id())::text);
CREATE POLICY courses_own_update ON sis.course_enrollments FOR UPDATE TO fn_sis_courses
  USING (status = 'enrolled' AND student_id = (SELECT app.person_id())
         AND pg_catalog.current_setting('sis.own_step', true) = (SELECT app.person_id())::text)
  WITH CHECK (status IN ('dropped', 'withdrawn') AND student_id = (SELECT app.person_id())
              AND pg_catalog.current_setting('sis.own_step', true)
                  = (SELECT app.person_id())::text);
CREATE POLICY courses_own_insert ON sis.waitlist_entries FOR INSERT TO fn_sis_courses
  WITH CHECK (status = 'waiting' AND row_version = 1
              AND student_id = (SELECT app.person_id())
              AND created_by = (SELECT app.person_id())
              AND pg_catalog.current_setting('sis.own_step', true)
                  = (SELECT app.person_id())::text);
CREATE POLICY courses_own_update ON sis.waitlist_entries FOR UPDATE TO fn_sis_courses
  USING (status IN ('waiting', 'offered') AND student_id = (SELECT app.person_id())
         AND pg_catalog.current_setting('sis.own_step', true) = (SELECT app.person_id())::text)
  WITH CHECK (status IN ('accepted', 'withdrawn') AND student_id = (SELECT app.person_id())
              AND pg_catalog.current_setting('sis.own_step', true)
                  = (SELECT app.person_id())::text);
