-- Program subjects (database design D2 kind R, D20, D23; data model 2.5;
-- CMS-ADM-01; Milestone 1 task 22b, the catalogue's "Subject" filter of the
-- design "2. Public site and sign-in", page 04).
--
-- A subject groups programs for search ("Computer Science", "Education").
-- HQ owns it like the rest of the curriculum (FMS-09): subjects and each
-- program's subject come from the reviewed file
-- apps/api/refdata/curriculum.json, written only by app_refdata_sync, and
-- the owner approves every change on its pull request (owner decision
-- 2026-12-19). A subject is a label for search, never a claim about the
-- award or its recognition (HEF-03 keeps that to the authorization).
--
-- programs.subject_code is nullable: programs that exist before this
-- release have none until HQ sets it, once (the immutability trigger gets
-- `subject_code:once` in the post-deploy file 20261222160040, because a
-- pre-deploy file may not drop the old trigger, D20). The foreign key stays
-- inside the curriculum schema (D9) and is validated after the deploy.
--
-- migration-safety: allow GRANT -- reason: the kind R grants of the RLS manifest for the new table (app roles read, app_refdata_sync writes without DELETE)

CREATE TABLE curriculum.subjects (
  code text PRIMARY KEY
    CONSTRAINT subjects_code_format CHECK (code ~ '^[a-z][a-z0-9_]{0,39}$'),
  name text NOT NULL
    CONSTRAINT subjects_name_shape CHECK (char_length(name) BETWEEN 1 AND 200 AND name !~ '[[:cntrl:]]'),
  created_at timestamptz NOT NULL DEFAULT now()
);
COMMENT ON TABLE curriculum.subjects IS 'Subjects that group programs for catalog search (task 22b, CMS-ADM-01).';
COMMENT ON COLUMN curriculum.subjects.code IS 'class=public';
COMMENT ON COLUMN curriculum.subjects.name IS 'class=public';
COMMENT ON COLUMN curriculum.subjects.created_at IS 'class=internal';

-- A subject is renamed, never deleted (D23).
CREATE TRIGGER refdata_immutable BEFORE UPDATE OR DELETE ON curriculum.subjects
  FOR EACH ROW EXECUTE FUNCTION app.refuse_refdata_change('name');
CREATE TRIGGER refdata_no_truncate BEFORE TRUNCATE ON curriculum.subjects
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_refdata_change();

ALTER TABLE curriculum.programs ADD COLUMN subject_code text;
COMMENT ON COLUMN curriculum.programs.subject_code IS 'class=public';
ALTER TABLE curriculum.programs
  ADD CONSTRAINT programs_subject_fk FOREIGN KEY (subject_code)
    REFERENCES curriculum.subjects (code) NOT VALID;

-- Kind R (D2): app roles read; only app_refdata_sync writes, without DELETE.
GRANT SELECT ON curriculum.subjects TO app_api, app_api_hq, app_worker;
GRANT SELECT, INSERT, UPDATE ON curriculum.subjects TO app_refdata_sync;
