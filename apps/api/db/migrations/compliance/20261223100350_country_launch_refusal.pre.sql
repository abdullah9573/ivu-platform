-- The country launch check of a franchise's activation (Milestone 1 task
-- 21, domain review; SRS REG-01 "Unapproved country cannot activate
-- franchise or accept enrollments"; decision log 2026-12-22).
--
-- One definition owned by the compliance module: the country's latest
-- policy version in effect today (UTC) is approved, with all eight REG-01
-- areas cleared and five distinct signatories, the same test
-- compliance.enrollment_refusal() makes for each country (task 16; that
-- function is not replaced). Returns NULL when the country may launch, else
-- a fixed code. Invoker rights: kind R tables are readable by every app
-- role, and the answer is a code only.
--
-- migration-safety: allow GRANT -- reason: EXECUTE for the app roles that run the activation check, as FUNCTION_GRANTS lists

CREATE FUNCTION compliance.country_launch_refusal(p_country_code text) RETURNS text
  LANGUAGE plpgsql
  STABLE
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_status text;
  v_review jsonb;
  v_signoffs jsonb;
BEGIN
  IF p_country_code IS NULL OR p_country_code !~ '^[A-Z]{2}$' THEN
    RETURN 'compliance.country_not_approved';
  END IF;
  SELECT p.launch_status, p.legal_review, p.signoffs
    INTO v_status, v_review, v_signoffs
    FROM compliance.country_policies p
   WHERE p.country_code = p_country_code
     AND p.effective_from <= (pg_catalog.now() AT TIME ZONE 'UTC')::date
   ORDER BY p.version_no DESC
   LIMIT 1;
  IF v_status IS DISTINCT FROM 'approved' THEN
    RETURN 'compliance.country_not_approved';
  END IF;
  IF NOT compliance.legal_review_complete(v_review) THEN
    RETURN 'compliance.country_review_incomplete';
  END IF;
  IF NOT compliance.signoffs_complete(v_signoffs) THEN
    RETURN 'compliance.country_signoffs_incomplete';
  END IF;
  RETURN NULL;
END
$fn$;
COMMENT ON FUNCTION compliance.country_launch_refusal(text) IS
  'NULL when the country may launch (approved policy, full legal review, five signatories), else a code (REG-01, task 21).';

REVOKE ALL ON FUNCTION compliance.country_launch_refusal(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION compliance.country_launch_refusal(text) TO app_api, app_api_hq, app_worker;
