-- Post-deploy half of allowing provider statements as uploads (Milestone 1
-- task 32; pre-deploy half 20261223120000): the wider type check is
-- validated, then the narrower one goes. Every existing row holds one of
-- the three older types, so the validation finds nothing to refuse.
ALTER TABLE core.files VALIDATE CONSTRAINT files_content_type_allowed;
-- The dropped check is a strict subset of the one validated just above, so
-- no guarantee clients rely on is lost (Squawk ban-drop-constraint).
-- squawk-ignore ban-drop-constraint
ALTER TABLE core.files DROP CONSTRAINT files_content_type_known;
