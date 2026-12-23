-- The NOLOGIN owner of the equivalence and transfer-credit definers of
-- Milestone 1 task 56 (database design D3 "SECURITY DEFINER rules", D8;
-- data model 2.6, 2.19; SRS CMS-ADM-06, HEF-02):
--
-- - fn_admissions_equivalence owns the only writers of the append-only
--   credit-transfer requests and decisions (admissions.request_credit_transfer(),
--   decide_credit_transfer(), the routing trigger of a foreign-credential
--   finding), the result finding an approved equivalence decision adds to
--   the eligibility checks, and the approver's document reader
--   (admissions.credit_transfer_document_file()), each checking the
--   caller's permission in the database.
--
-- Same idempotent pattern as fn_admissions_submit (20261223130000): an
-- existing role is accepted only when it cannot log in, has no dangerous
-- attribute and is a member of no role; createrole_self_grant gives
-- app_migrator SET (without INHERIT) only, to hand over function ownership.
--
-- migration-safety: allow DO_BLOCK, CREATE_ROLE -- reason: creates the NOLOGIN owner role of the equivalence definers (D3)
SET LOCAL createrole_self_grant = 'set';

DO $roles$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'fn_admissions_equivalence') THEN
    CREATE ROLE fn_admissions_equivalence NOLOGIN NOINHERIT NOCREATEDB NOCREATEROLE NOBYPASSRLS;
  ELSIF EXISTS (
    SELECT 1 FROM pg_catalog.pg_roles
     WHERE rolname = 'fn_admissions_equivalence'
       AND (rolcanlogin OR rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb
            OR rolreplication)
  ) OR EXISTS (
    SELECT 1
      FROM pg_catalog.pg_auth_members m
      JOIN pg_catalog.pg_roles r ON r.oid = m.member
     WHERE r.rolname = 'fn_admissions_equivalence'
  ) OR EXISTS (
    SELECT 1
      FROM pg_catalog.pg_auth_members m
      JOIN pg_catalog.pg_roles g ON g.oid = m.roleid
      JOIN pg_catalog.pg_roles r ON r.oid = m.member
     WHERE g.rolname = 'fn_admissions_equivalence'
       AND r.rolname <> 'app_migrator'
  ) THEN
    RAISE EXCEPTION 'role fn_admissions_equivalence already exists with unsafe attributes or memberships';
  END IF;
END
$roles$;
