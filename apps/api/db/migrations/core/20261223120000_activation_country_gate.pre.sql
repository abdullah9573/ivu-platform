-- The country launch gate of every transition to `active` (Milestone 1 task
-- 21 follow-up, push security review of PR #92; SRS REG-01 "Unapproved
-- country cannot activate franchise or accept enrollments"; decision log
-- 2026-12-23).
--
-- Activation (`onboarding -> active`) and reinstatement (`suspended ->
-- active`) are refused, when requested and again when the second person
-- approves, while the franchise's country may not launch:
-- compliance.country_launch_refusal() (task 21, the compliance module's one
-- definition) answers a code. A new row trigger on core.tenant_status_changes;
-- task 15's functions and the task 21 trigger are not replaced. Like the
-- task 21 trigger it runs as the lifecycle functions' owner, fn_core_tenancy,
-- which gets a read of the country policies (kind R reference data, readable
-- by every app role) and the check functions; writes without a signed-in
-- person (the function owner's own) and the table owner pass, as there.
--
-- migration-safety: allow GRANT, AUDIT_SCHEMA -- reason: no audit statement; the check reads the trigger's `UPDATE OF state` clause in a file that sets a search_path as an unqualified write target; fn_core_tenancy gets USAGE on compliance, SELECT on the kind R country policies and EXECUTE on the launch check and its four helpers, as the RLS manifest and FUNCTION_GRANTS list

CREATE FUNCTION core.check_country_launch() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_country text;
  v_refusal text;
BEGIN
  IF CURRENT_USER = (SELECT pg_catalog.pg_get_userbyid(c.relowner)
                       FROM pg_catalog.pg_class c WHERE c.oid = TG_RELID) THEN
    RETURN NEW;
  END IF;
  IF app.person_id() IS NULL THEN
    RETURN NEW;
  END IF;
  IF NOT (NEW.state IN ('pending', 'applied')
          AND (TG_OP = 'INSERT' OR OLD.state IS DISTINCT FROM NEW.state)
          AND NEW.to_status = 'active'
          AND NEW.from_status IN ('onboarding', 'suspended')) THEN
    RETURN NEW;
  END IF;
  SELECT t.country_code INTO v_country FROM core.tenants t WHERE t.id = NEW.tenant_id;
  v_refusal := compliance.country_launch_refusal(v_country);
  IF v_refusal IS NOT NULL THEN
    RAISE EXCEPTION '%: the franchise''s country may not launch', v_refusal
      USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION core.check_country_launch() IS
  'Row trigger: activation and reinstatement need the country''s launch approval (REG-01, task 21).';
REVOKE ALL ON FUNCTION core.check_country_launch() FROM PUBLIC;

CREATE TRIGGER check_country_launch
  BEFORE INSERT OR UPDATE OF state ON core.tenant_status_changes
  FOR EACH ROW EXECUTE FUNCTION core.check_country_launch();

GRANT USAGE ON SCHEMA compliance TO fn_core_tenancy;
GRANT SELECT ON compliance.country_policies TO fn_core_tenancy;
GRANT EXECUTE ON FUNCTION compliance.country_launch_refusal(text),
  compliance.legal_review_complete(jsonb), compliance.signoffs_complete(jsonb),
  compliance.legal_review_valid(jsonb), compliance.signoffs_valid(jsonb)
  TO fn_core_tenancy;
