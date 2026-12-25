-- The students a franchise bills, for the franchise view of the HQ book
-- (Milestone 2 task 8b; SRS CMS-FIN-06, OPS-01; Milestone 1 task 28b;
-- database design D3, D4).
--
-- sis.franchise_billing_students() answers the delivering, successor and
-- teach-out links of a franchise that began by the end of a period (the links that make
-- a student the franchise's to bill, task 28b; an exam or support centre
-- link does not), each with its own start and end, so finance counts an
-- invoice only for the franchise that held the student when it was issued
-- (task 8b reviews: a transferred student's invoices are never shown to the
-- other franchise). A link that ended before the period still counts: the
-- debt and later payments of the time the franchise held the student stay
-- in its view (task 8b domain review). The period end is read as a whole
-- UTC day. It answers ids
-- and times only, owned by fn_sis_links (which reads every link), and
-- only fn_finance_franchise_view may execute it, from inside
-- finance.franchise_hq_invoices(), which checks the caller's report
-- permission on the franchise first. So the student list never comes from
-- the application.
--
-- migration-safety: allow GRANT, SECURITY_DEFINER, OWNER_TO -- reason: a definer owned by the NOLOGIN fn_sis_links (D3), executable only by fn_finance_franchise_view as FUNCTION_GRANTS lists; it answers student ids of one franchise

CREATE FUNCTION sis.franchise_billing_students(p_franchise_id uuid, p_to date)
  RETURNS TABLE (student_id uuid, valid_from timestamptz, valid_to timestamptz)
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
  SELECT l.student_id, l.valid_from, l.valid_to
    FROM sis.student_tenant_links l
   WHERE l.tenant_id = p_franchise_id
     AND l.reason IN ('delivering', 'successor', 'teach_out')
     AND l.valid_from < (p_to + 1)::timestamp AT TIME ZONE 'UTC'
$fn$;
COMMENT ON FUNCTION sis.franchise_billing_students(uuid, date) IS
  'The delivering, successor and teach-out links of a franchise begun by the end of a period, with their times (Milestone 2 task 8b).';

REVOKE ALL ON FUNCTION sis.franchise_billing_students(uuid, date) FROM PUBLIC;
GRANT USAGE ON SCHEMA sis TO fn_finance_franchise_view;
GRANT EXECUTE ON FUNCTION sis.franchise_billing_students(uuid, date)
  TO fn_finance_franchise_view;

GRANT CREATE ON SCHEMA sis TO fn_sis_links;
ALTER FUNCTION sis.franchise_billing_students(uuid, date) OWNER TO fn_sis_links;
REVOKE CREATE ON SCHEMA sis FROM fn_sis_links;
