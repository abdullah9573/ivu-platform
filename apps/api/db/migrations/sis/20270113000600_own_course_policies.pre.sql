-- The self policies of a student's own course changes (Milestone 1 task
-- 29b; SRS CMS-SIS-03; owner decision 2026-12-24; database design D3, D4).
--
-- The course definers' owner fn_sis_courses writes under per-command
-- policies (20261230400200) that refuse every course enrollment and
-- waitlist row of the acting person's own record: the second wall, after
-- sis.refuse_own_record(), against a registrar changing their own
-- registration (no self-approval; security review of task 29). Those
-- policies stay. The self steps of 20270113000300 to 20270113000500 write
-- the acting student's own rows, so four NEW permissive policies admit a
-- row only when
--   * it is the acting person's own (student_id = app.person_id()), and
--   * the transaction carries the self-step mark (`sis.own_step` = their
--     id), which sis.require_own_change() sets after checking the catalog
--     and each self step clears when done.
-- The mark is NOT a security boundary: any session can set a custom
-- setting itself. It only tells a self step apart from a registrar step.
-- The walls are elsewhere: every registrar definer calls
-- sis.refuse_own_record() before it writes (so a forged mark changes
-- nothing there, tested), the worker acts with no person (the comparison
-- is never true), and these WITH CHECKs admit only the self steps' shapes:
-- a new active enrollment or waiting place created by the person, an
-- active enrollment dropped or withdrawn, and a live place offered (the
-- queue's own move before a direct add), accepted or withdrawn. A future
-- fn_sis_courses definer that writes a person's own row must call
-- sis.refuse_own_record() unless it is a self step.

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
  WITH CHECK (status IN ('offered', 'accepted', 'withdrawn')
              AND student_id = (SELECT app.person_id())
              AND pg_catalog.current_setting('sis.own_step', true)
                  = (SELECT app.person_id())::text);
