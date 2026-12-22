-- The public fee reader of the catalog (Milestone 1 task 22; CMS-ADM-01
-- "publish program catalog with ... fees"; CMS-FIN-01, DM-2; database design
-- D3 "SECURITY DEFINER rules", D9). The public catalog shows, for a catalog
-- entry, the student-facing prices of the approved fee version in force:
-- the marketing tenant's own (local tuition, approved by HQ) when it has
-- one for the program, otherwise HQ's default. Fee tables are tenant-owned
-- (kind T) and an anonymous caller has no tenant scope, so the read runs as
-- the NOLOGIN fn_finance_catalog, whose policies see only approved versions
-- of program schedules and only student-facing items; the function returns
-- prices and labels, never an actor or a draft.
--
-- migration-safety: allow GRANT, SECURITY_DEFINER, OWNER_TO -- reason: the reader is a definer owned by the NOLOGIN fn_finance_catalog and executable only by app_api (D3); the grants give that owner the fee tables it reads and app.hq_tenant_id()

CREATE POLICY fee_schedules_catalog_select ON finance.fee_schedules FOR SELECT
  TO fn_finance_catalog
  USING (program_id IS NOT NULL);
CREATE POLICY fee_schedule_versions_catalog_select ON finance.fee_schedule_versions FOR SELECT
  TO fn_finance_catalog
  USING (status = 'approved');
CREATE POLICY fee_items_catalog_select ON finance.fee_items FOR SELECT
  TO fn_finance_catalog
  USING (kind IN ('tuition', 'application', 'service'));

-- Prices of a program for a tenant's catalog entry on a day: per schedule
-- of the program, the approved version in force on p_on (the latest start
-- on or before it, CMS-FIN-01); the tenant's own schedules when it has any
-- in force, otherwise HQ's `hq_default` ones (DM-2). Items tied to another
-- intake are left out (fees by cohort).
CREATE FUNCTION finance.catalog_fee_items(p_tenant_id uuid, p_program_id uuid, p_intake_id uuid,
                                          p_on date)
  RETURNS TABLE (fee_tenant_id uuid, fee_schedule_version_id uuid, currency text, kind text,
                 code text, description text, amount_minor bigint)
  LANGUAGE plpgsql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_hq uuid := app.hq_tenant_id();
BEGIN
  IF p_tenant_id IS NULL OR p_program_id IS NULL OR p_on IS NULL THEN
    RAISE EXCEPTION 'finance.request_invalid: tenant, program and day are required'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  RETURN QUERY
    WITH in_force AS (
      SELECT DISTINCT ON (s.tenant_id, s.id)
             s.tenant_id AS t_id, v.id AS v_id, v.currency AS v_currency
        FROM finance.fee_schedules s
        JOIN finance.fee_schedule_versions v
          ON v.tenant_id = s.tenant_id AND v.fee_schedule_id = s.id
       WHERE s.program_id = p_program_id
         AND (s.tenant_id = p_tenant_id OR (s.tenant_id = v_hq AND s.scope = 'hq_default'))
         AND v.status = 'approved'
         AND v.effective_from <= p_on
       ORDER BY s.tenant_id, s.id, v.effective_from DESC
    ), chosen AS (
      SELECT f.t_id, f.v_id, f.v_currency
        FROM in_force f
       WHERE f.t_id = CASE WHEN EXISTS (SELECT 1 FROM in_force o WHERE o.t_id = p_tenant_id)
                           THEN p_tenant_id ELSE v_hq END
    )
    SELECT c.t_id, c.v_id, c.v_currency, i.kind, i.code, i.description, i.amount_minor
      FROM chosen c
      JOIN finance.fee_items i
        ON i.tenant_id = c.t_id AND i.fee_schedule_version_id = c.v_id
     WHERE i.intake_id IS NULL OR i.intake_id = p_intake_id
     ORDER BY i.kind, i.code, c.v_id;
END
$fn$;
COMMENT ON FUNCTION finance.catalog_fee_items(uuid, uuid, uuid, date) IS
  'Public catalog: student-facing prices of the approved fee version in force (CMS-ADM-01; task 22).';

REVOKE ALL ON FUNCTION finance.catalog_fee_items(uuid, uuid, uuid, date) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION finance.catalog_fee_items(uuid, uuid, uuid, date) TO app_api;

GRANT USAGE ON SCHEMA finance, app TO fn_finance_catalog;
GRANT EXECUTE ON FUNCTION app.hq_tenant_id() TO fn_finance_catalog;
GRANT SELECT ON finance.fee_schedules, finance.fee_schedule_versions, finance.fee_items
  TO fn_finance_catalog;

-- ALTER ... OWNER TO needs CREATE on the schema for the new owner; granted
-- only for the hand-over and revoked right after.
GRANT CREATE ON SCHEMA finance TO fn_finance_catalog;
ALTER FUNCTION finance.catalog_fee_items(uuid, uuid, uuid, date) OWNER TO fn_finance_catalog;
REVOKE CREATE ON SCHEMA finance FROM fn_finance_catalog;
