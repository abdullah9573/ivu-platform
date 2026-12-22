-- The NOLOGIN owner of the franchise agreement definers (database design
-- D3 "SECURITY DEFINER rules"; Milestone 1 task 20; FMS-02, FMS-03): the
-- territory-overlap trigger, which must see every franchise's territory
-- rights to refuse a conflicting exclusive right (FMS-03), and the
-- agreement half of the enrollment gate, which answers for any caller, an
-- applicant included, with a code only. No login role reads other
-- tenants' agreements; only these functions do, as this role.
--
-- Same idempotent pattern as fn_franchise_retention (20261222110000).
--
-- migration-safety: allow DO_BLOCK, CREATE_ROLE -- reason: creates the NOLOGIN owner role of the franchise agreement definers (D3)
SET LOCAL createrole_self_grant = 'set';

DO $roles$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'fn_franchise_agreements') THEN
    CREATE ROLE fn_franchise_agreements NOLOGIN NOINHERIT NOCREATEDB NOCREATEROLE NOBYPASSRLS;
  ELSIF EXISTS (
    SELECT 1 FROM pg_catalog.pg_roles
     WHERE rolname = 'fn_franchise_agreements'
       AND (rolcanlogin OR rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb
            OR rolreplication)
  ) OR EXISTS (
    SELECT 1
      FROM pg_catalog.pg_auth_members m
      JOIN pg_catalog.pg_roles r ON r.oid = m.member
     WHERE r.rolname = 'fn_franchise_agreements'
  ) OR EXISTS (
    SELECT 1
      FROM pg_catalog.pg_auth_members m
      JOIN pg_catalog.pg_roles g ON g.oid = m.roleid
      JOIN pg_catalog.pg_roles r ON r.oid = m.member
     WHERE g.rolname = 'fn_franchise_agreements'
       AND r.rolname <> 'app_migrator'
  ) THEN
    RAISE EXCEPTION 'role fn_franchise_agreements already exists with unsafe attributes or memberships';
  END IF;
END
$roles$;
