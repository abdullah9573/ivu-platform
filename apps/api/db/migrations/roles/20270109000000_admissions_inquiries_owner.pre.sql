-- The NOLOGIN owner of the public website inquiry definer of Milestone 1
-- task 33 (database design D3 "SECURITY DEFINER rules"; SRS OPS-02,
-- CMS-AWARD-04; coordinator decision 2026-12-25, option A):
--
-- - fn_admissions_inquiries: owns admissions.create_inquiry_lead(), which
--   the public route POST /v1/inquiries runs without a signed-in person.
--   The lead and consent guards allow an insert without a person only for
--   this role (guard_lead_change_v2, check_consent_event_insert_v2).
--
-- Same idempotent pattern as fn_sis_courses (20261230400000).
--
-- migration-safety: allow DO_BLOCK, CREATE_ROLE -- reason: creates the NOLOGIN owner role of the public inquiry definer (D3)
SET LOCAL createrole_self_grant = 'set';

DO $roles$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'fn_admissions_inquiries') THEN
    CREATE ROLE fn_admissions_inquiries NOLOGIN NOINHERIT NOCREATEDB NOCREATEROLE NOBYPASSRLS;
  ELSIF EXISTS (
    SELECT 1 FROM pg_catalog.pg_roles
     WHERE rolname = 'fn_admissions_inquiries'
       AND (rolcanlogin OR rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb
            OR rolreplication)
  ) OR EXISTS (
    SELECT 1
      FROM pg_catalog.pg_auth_members m
      JOIN pg_catalog.pg_roles r ON r.oid = m.member
     WHERE r.rolname = 'fn_admissions_inquiries'
  ) OR EXISTS (
    SELECT 1
      FROM pg_catalog.pg_auth_members m
      JOIN pg_catalog.pg_roles g ON g.oid = m.roleid
      JOIN pg_catalog.pg_roles r ON r.oid = m.member
     WHERE g.rolname = 'fn_admissions_inquiries'
       AND r.rolname <> 'app_migrator'
  ) THEN
    RAISE EXCEPTION 'role fn_admissions_inquiries already exists with unsafe attributes or memberships';
  END IF;
END
$roles$;
