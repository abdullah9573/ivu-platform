-- Pre-deploy half of allowing provider statements as uploads (Milestone 1
-- task 32; data model 2.2 `files`; database design D20; FINF-05): a
-- provider statement file is plain CSV text, so `text/csv` joins the
-- declared types. The wider check starts NOT VALID here; the post-deploy
-- half (20261223190010) validates it and drops the narrower one. Until then
-- the narrower check still refuses `text/csv` (fail closed).
ALTER TABLE core.files
  ADD CONSTRAINT files_content_type_allowed
    CHECK (content_type IN ('application/pdf', 'image/png', 'image/jpeg', 'text/csv')) NOT VALID;
