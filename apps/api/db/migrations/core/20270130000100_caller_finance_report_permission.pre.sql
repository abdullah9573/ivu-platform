-- The caller's report permission on one tenant, for the franchise view of
-- the HQ book (Milestone 2 task 8b; SRS CMS-FIN-06, OPS-01; database design
-- D3 "SECURITY DEFINER rules").
--
-- The route checks `finance.report.read` on the franchise through OpenFGA;
-- finance.franchise_hq_invoices() checks the same code again in the
-- database, so a route bug cannot show the HQ book's figures to someone
-- without a franchise finance role. This NEW definer, owned by
-- fn_core_identity like the other caller checks, answers one boolean about
-- the signed-in caller (app.person_id(), never a person from a parameter)
-- on one tenant, for exactly `finance.report.read`. Only standard grants
-- count, never break-glass: emergency access is for the incident, not for
-- reading the HQ book (TEN-05). Only fn_finance_franchise_view may execute it.
--
-- migration-safety: allow GRANT, SECURITY_DEFINER, OWNER_TO -- reason: a definer owned by the NOLOGIN fn_core_identity (D3), executable only by fn_finance_franchise_view as FUNCTION_GRANTS lists; it answers one boolean about the caller's own report permission on one tenant

CREATE FUNCTION core.caller_holds_finance_report_permission(p_tenant_id uuid)
  RETURNS boolean
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  RETURN p_tenant_id IS NOT NULL
    AND app.person_id() IS NOT NULL
    AND core.has_permission(app.person_id(), p_tenant_id, 'finance.report.read')
    AND core.holds_standard_permission(app.person_id(), p_tenant_id, 'finance.report.read');
COMMENT ON FUNCTION core.caller_holds_finance_report_permission(uuid) IS
  'The signed-in caller holds finance.report.read on the tenant by a standard grant (Milestone 2 task 8b).';

-- Privileges first: the ACL moves with the ownership.
REVOKE ALL ON FUNCTION core.caller_holds_finance_report_permission(uuid) FROM PUBLIC;
GRANT USAGE ON SCHEMA core TO fn_finance_franchise_view;
GRANT EXECUTE ON FUNCTION core.caller_holds_finance_report_permission(uuid)
  TO fn_finance_franchise_view;

-- ALTER ... OWNER TO needs CREATE on the schema for the new owner; granted
-- only for the hand-over and revoked right after.
GRANT CREATE ON SCHEMA core TO fn_core_identity;
ALTER FUNCTION core.caller_holds_finance_report_permission(uuid) OWNER TO fn_core_identity;
REVOKE CREATE ON SCHEMA core FROM fn_core_identity;
