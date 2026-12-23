-- The NOLOGIN owner of the offer, waitlist and appeal definers of Milestone 1
-- task 27 (database design D3 "SECURITY DEFINER rules", D8; data model 2.6,
-- 2.19; SRS CMS-ADM-04):
--
-- - fn_admissions_offers owns the only writers of the staff decisions on an
--   application (review, waitlist, rejection), offers and their conditions,
--   decision appeals and the applicant notices, and the steps that change an
--   application's status after its submission. Each checks the caller's
--   permission again in the database.
--
-- Same idempotent pattern as fn_admissions_eligibility (20261224110000): an
-- existing role is accepted only when it cannot log in, has no dangerous
-- attribute and is a member of no role; createrole_self_grant gives
-- app_migrator SET (without INHERIT) only, to hand over function ownership.
--
-- migration-safety: allow DO_BLOCK, CREATE_ROLE -- reason: creates the NOLOGIN owner role of the offer definers (D3)
SET LOCAL createrole_self_grant = 'set';

DO $roles$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'fn_admissions_offers') THEN
    CREATE ROLE fn_admissions_offers NOLOGIN NOINHERIT NOCREATEDB NOCREATEROLE NOBYPASSRLS;
  ELSIF EXISTS (
    SELECT 1 FROM pg_catalog.pg_roles
     WHERE rolname = 'fn_admissions_offers'
       AND (rolcanlogin OR rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb
            OR rolreplication)
  ) OR EXISTS (
    SELECT 1
      FROM pg_catalog.pg_auth_members m
      JOIN pg_catalog.pg_roles r ON r.oid = m.member
     WHERE r.rolname = 'fn_admissions_offers'
  ) OR EXISTS (
    SELECT 1
      FROM pg_catalog.pg_auth_members m
      JOIN pg_catalog.pg_roles g ON g.oid = m.roleid
      JOIN pg_catalog.pg_roles r ON r.oid = m.member
     WHERE g.rolname = 'fn_admissions_offers'
       AND r.rolname <> 'app_migrator'
  ) THEN
    RAISE EXCEPTION 'role fn_admissions_offers already exists with unsafe attributes or memberships';
  END IF;
END
$roles$;
