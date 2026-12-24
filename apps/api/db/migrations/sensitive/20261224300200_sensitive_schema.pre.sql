-- The sensitive schema (database design D9, D15; Milestone 1 task 45):
-- special-category data, each table owned by one module and envelope-
-- encrypted by the application. Its first tables, sensitive.case_notes and
-- sensitive.case_access of the safeguarding route, belong to the services
-- module and are created in services/20261224300500 with the tickets they
-- describe. No login role gets USAGE on this schema: every read and write
-- goes through a definer of the owning module's separate role, which also
-- writes the audit event (D15 "Access").

CREATE SCHEMA sensitive;
COMMENT ON SCHEMA sensitive IS
  'Special-category data (D15): each table owned by one module, envelope-encrypted, reached only through audited definers.';
