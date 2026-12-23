-- Post-deploy half of 20261222160000 (task 22b; D20): validate the subject
-- foreign key, and let HQ set the subject of a program that exists already,
-- once (`subject_code:once`; app.refuse_refdata_change() refuses any later
-- change, so a reclassification is a reviewed migration). The trigger is
-- dropped and created again in this one transaction, so the program rows are
-- never without their guard; the other arguments are the same as in
-- 20261221000500.
ALTER TABLE curriculum.programs VALIDATE CONSTRAINT programs_subject_fk;
DROP TRIGGER refdata_immutable ON curriculum.programs;
CREATE TRIGGER refdata_immutable BEFORE UPDATE OR DELETE ON curriculum.programs
  FOR EACH ROW EXECUTE FUNCTION app.refuse_refdata_change('name', 'subject_code:once');
