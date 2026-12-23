-- Who hears that an accepted applicant could not be enrolled yet (Milestone
-- 1 task 28; owner decision 2026-12-24): the handling franchise's
-- counsellors (`admissions.application.review` on that tenant) and HQ's
-- admissions officers (`admissions.duplicate_person.review` on the HQ
-- tenant: the officers who settle what holds an enrollment). Standard
-- grants only, never break-glass (core.holds_standard_permission(), task 57).
-- A new definer owned by fn_core_identity, which reads memberships and
-- grants for core.current_safeguarding_officers() already; executable only
-- by fn_sis_enrollment, which raises and re-checks the alerts. Ids only.
--
-- migration-safety: allow GRANT, SECURITY_DEFINER, OWNER_TO -- reason: a read definer owned by the NOLOGIN fn_core_identity (D3), executable only by fn_sis_enrollment as FUNCTION_GRANTS lists

CREATE FUNCTION core.enrollment_alert_recipients(p_tenant_id uuid)
  RETURNS TABLE (tenant_id uuid, person_id uuid)
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
  SELECT DISTINCT m.tenant_id, m.person_id
    FROM core.memberships m
   WHERE p_tenant_id IS NOT NULL
     AND m.status = 'active'
     AND ((m.tenant_id = p_tenant_id AND p_tenant_id <> app.hq_tenant_id()
           AND core.holds_standard_permission(m.person_id, p_tenant_id,
                                              'admissions.application.review'))
          OR (m.tenant_id = app.hq_tenant_id()
              AND core.holds_standard_permission(m.person_id, app.hq_tenant_id(),
                                                 'admissions.duplicate_person.review')))
$fn$;
COMMENT ON FUNCTION core.enrollment_alert_recipients(uuid) IS
  'The counsellors of a franchise and HQ''s admissions officers, through standard grants, for the enrollment-on-hold alert (task 28).';

REVOKE ALL ON FUNCTION core.enrollment_alert_recipients(uuid) FROM PUBLIC;
GRANT USAGE ON SCHEMA core TO fn_sis_enrollment;
GRANT EXECUTE ON FUNCTION core.enrollment_alert_recipients(uuid) TO fn_sis_enrollment;

-- ALTER ... OWNER TO needs CREATE on the schema for the new owner; granted
-- only for the hand-over and revoked right after.
GRANT CREATE ON SCHEMA core TO fn_core_identity;
ALTER FUNCTION core.enrollment_alert_recipients(uuid) OWNER TO fn_core_identity;
REVOKE CREATE ON SCHEMA core FROM fn_core_identity;
