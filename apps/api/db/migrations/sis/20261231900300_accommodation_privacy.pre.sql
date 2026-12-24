-- Accommodations under erasure, retention and data-access exports
-- (Milestone 1 task 67c; SRS SEC-08, NFR-06; owner decision 2026-12-24;
-- database design D3, D12, D14, D15; decision log 2026-12-24, task 67c).
--
-- Each accommodation has its own data key (D15), which a person's erasure
-- does not destroy. These definers of the NOLOGIN fn_sis_accommodations let
-- the callers find and destroy those keys, one row per transaction: the
-- definer records the destruction (sensitive.accommodation_key_destructions)
-- and returns the key id, the caller destroys the key in the key store and
-- commits; a failed destruction rolls the record back, and a repeat finds
-- the row again (destroying a key twice is harmless).
-- - Erasure (app_api, the privacy officer's approved request):
--   sis.erasure_accommodation_keys() lists the person's rows not yet
--   destroyed, sis.destroy_accommodation_key() takes one; both ask privacy
--   (privacy.erasure_allows_sis(), which takes the privacy holds lock,
--   advisory key 24) whether a privacy officer's approved erasure without a
--   hold allows it, and a row a tenant hold keeps (as under retention) is
--   refused. Refusals use privacy's fixed codes, as only the privacy module
--   calls these steps.
-- - Retention (app_worker): rows that stopped applying (ended, or past
--   valid_to) before the cutoff of the published default rule
--   `accommodation` (privacy.retention_cutoff()) and not under a legal hold
--   of the student, the case's tenant, a tenant the student enrolled
--   through or any tenant the student was ever linked to
--   (privacy.retention_on_hold(), under the same lock).
-- - New rows (sis.guard_accommodation_insert(), a trigger): under the same
--   lock, no accommodation is recorded or corrected once an erasure of the
--   student is approved or completed (privacy.erasure_started()), so the
--   erasure never misses a key; a row whose key was destroyed is never
--   corrected (its details are gone).
-- - Export (app_api): sis.export_accommodations() lists the person's rows for
--   a data-access request in progress (privacy.export_allows_sis()); the read
--   is audited like every read of them.
-- Audit events carry codes and ids only (D12, D15).
--
-- migration-safety: allow GRANT, SECURITY_DEFINER, OWNER_TO, AUDIT_SCHEMA -- reason: definers owned by the NOLOGIN fn_sis_accommodations (D3), executable only by app_api or app_worker as FUNCTION_GRANTS lists; their audit events use the owner's insert policies on audit.events (20261230700600, 20261231900200); the owner reads the student's enrollment tenants (column grants and select policies on sis.program_enrollments and sis.student_tenant_links, as the RLS manifest lists)

-- The tenants whose legal holds keep an accommodation: its case's tenant,
-- every tenant the student enrolled through and every tenant the student
-- was ever linked to (a transfer's receiving franchise too, task 30).
CREATE FUNCTION sis.accommodation_hold_tenants(p_student_id uuid, p_case_tenant_id uuid)
  RETURNS uuid[]
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  RETURN (SELECT pg_catalog.array_agg(DISTINCT t)
            FROM (SELECT p_case_tenant_id AS t
                  UNION SELECT p.enrolled_via_tenant_id FROM sis.program_enrollments p
                         WHERE p.student_id = p_student_id
                  UNION SELECT l.tenant_id FROM sis.student_tenant_links l
                         WHERE l.student_id = p_student_id) tenants);
COMMENT ON FUNCTION sis.accommodation_hold_tenants(uuid, uuid) IS
  'The case tenant, enrollment tenants and every linked tenant whose holds keep an accommodation (task 67c; SEC-08).';

CREATE FUNCTION sis.erasure_accommodation_keys(p_person_id uuid, p_request_id uuid)
  RETURNS TABLE (accommodation_id uuid)
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF NOT privacy.erasure_allows_sis(p_person_id, p_request_id) THEN
    RAISE EXCEPTION 'privacy.permission_denied: no approved erasure allows this'
      USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
    SELECT a.id FROM sensitive.accommodations a
     WHERE a.student_id = p_person_id
       AND NOT EXISTS (SELECT 1 FROM sensitive.accommodation_key_destructions d
                        WHERE d.accommodation_id = a.id)
     ORDER BY a.id;
END
$fn$;
COMMENT ON FUNCTION sis.erasure_accommodation_keys(uuid, uuid) IS
  'The person''s accommodations whose key is not destroyed yet, for an approved erasure (task 67c; D14).';

CREATE FUNCTION sis.destroy_accommodation_key(p_accommodation_id uuid, p_person_id uuid,
                                              p_request_id uuid)
  RETURNS uuid
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_row record;
BEGIN
  IF NOT privacy.erasure_allows_sis(p_person_id, p_request_id) THEN
    RAISE EXCEPTION 'privacy.permission_denied: no approved erasure allows this'
      USING ERRCODE = '42501';
  END IF;
  SELECT a.dek_id, a.source_ticket_tenant_id INTO v_row FROM sensitive.accommodations a
   WHERE a.id = p_accommodation_id AND a.student_id = p_person_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'privacy.request_not_found: no such accommodation' USING ERRCODE = 'P0002';
  END IF;
  -- A hold of the case's tenant, an enrollment tenant or any tenant the
  -- student was ever linked to keeps the row, as
  -- under retention (the person's own hold is checked above; security
  -- review of task 67c); the erasure's key step stays pending.
  IF privacy.retention_on_hold(p_person_id,
                               sis.accommodation_hold_tenants(p_person_id,
                                                              v_row.source_ticket_tenant_id)) THEN
    RAISE EXCEPTION 'privacy.legal_hold_active: a legal hold keeps this accommodation'
      USING ERRCODE = 'check_violation';
  END IF;
  INSERT INTO sensitive.accommodation_key_destructions (accommodation_id, student_id, reason,
                                                        request_id)
  VALUES (p_accommodation_id, p_person_id, 'erasure', p_request_id)
  ON CONFLICT (accommodation_id) DO NOTHING;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;
  INSERT INTO audit.events (tenant_id, occurred_at, schema_version, category, action, outcome,
                            reason_code, severity, actor_type, actor_id, target_type, target_id,
                            target_tenant_id)
  VALUES (app.hq_tenant_id(), pg_catalog.now(), 1, 'academic', 'sis.accommodation.key_destroyed',
          'success', 'erasure', 'medium', 'person', app.person_id(), 'sis.accommodation',
          p_accommodation_id, app.hq_tenant_id());
  RETURN v_row.dek_id;
END
$fn$;
COMMENT ON FUNCTION sis.destroy_accommodation_key(uuid, uuid, uuid) IS
  'Records the erasure of one accommodation key and returns it for destruction, or NULL when done before (task 67c; D14).';

CREATE FUNCTION sis.retention_accommodation_keys(p_after uuid, p_limit integer)
  RETURNS TABLE (accommodation_id uuid)
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_cutoff timestamptz := privacy.retention_cutoff('accommodation');
BEGIN
  IF v_cutoff IS NULL OR p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 1000 THEN
    RETURN;
  END IF;
  RETURN QUERY
    SELECT a.id FROM sensitive.accommodations a
      LEFT JOIN sensitive.accommodation_endings e ON e.accommodation_id = a.id
     WHERE (p_after IS NULL OR a.id > p_after)
       AND LEAST(e.ended_at, a.valid_to) < v_cutoff
       AND NOT EXISTS (SELECT 1 FROM sensitive.accommodation_key_destructions d
                        WHERE d.accommodation_id = a.id)
     ORDER BY a.id
     LIMIT p_limit;
END
$fn$;
COMMENT ON FUNCTION sis.retention_accommodation_keys(uuid, integer) IS
  'Accommodations past the retention rule `accommodation` whose key is not destroyed yet (task 67c).';

CREATE FUNCTION sis.destroy_accommodation_key_for_retention(p_accommodation_id uuid)
  RETURNS uuid
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_cutoff timestamptz := privacy.retention_cutoff('accommodation');
  v_row record;
BEGIN
  SELECT a.student_id, a.dek_id, a.source_ticket_tenant_id INTO v_row
    FROM sensitive.accommodations a
    LEFT JOIN sensitive.accommodation_endings e ON e.accommodation_id = a.id
   WHERE a.id = p_accommodation_id AND LEAST(e.ended_at, a.valid_to) < v_cutoff;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;
  -- A legal hold covers the student, the case's tenant, an enrollment
  -- tenant or a linked tenant now: nothing is destroyed; the row waits for
  -- the release.
  IF privacy.retention_on_hold(v_row.student_id,
                               sis.accommodation_hold_tenants(v_row.student_id,
                                                              v_row.source_ticket_tenant_id)) THEN
    RETURN NULL;
  END IF;
  INSERT INTO sensitive.accommodation_key_destructions (accommodation_id, student_id, reason)
  VALUES (p_accommodation_id, v_row.student_id, 'retention')
  ON CONFLICT (accommodation_id) DO NOTHING;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;
  INSERT INTO audit.events (tenant_id, occurred_at, schema_version, category, action, outcome,
                            reason_code, severity, actor_type, actor_id, target_type, target_id,
                            target_tenant_id)
  VALUES (app.hq_tenant_id(), pg_catalog.now(), 1, 'academic', 'sis.accommodation.key_destroyed',
          'success', 'retention', 'medium', 'system', NULL, 'sis.accommodation',
          p_accommodation_id, app.hq_tenant_id());
  RETURN v_row.dek_id;
END
$fn$;
COMMENT ON FUNCTION sis.destroy_accommodation_key_for_retention(uuid) IS
  'Records the retention destruction of one accommodation key and returns it, or NULL (not due, held or done; task 67c).';

-- Every new accommodation row, by whichever definer (task 67's record and
-- task 67c's correction): refused once an erasure runs, or as a correction
-- of a row whose key is gone (commit review of task 67c).
CREATE FUNCTION sis.guard_accommodation_insert() RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF privacy.erasure_started(NEW.student_id) THEN
    RAISE EXCEPTION 'sis.student_erased: the student''s erasure is approved'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.replaces_id IS NOT NULL
     AND EXISTS (SELECT 1 FROM sensitive.accommodation_key_destructions d
                  WHERE d.accommodation_id = NEW.replaces_id) THEN
    RAISE EXCEPTION 'sis.accommodation_ended: the accommodation''s details are erased'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION sis.guard_accommodation_insert() IS
  'Refuses a new accommodation once the student''s erasure runs, or a correction of an erased row (task 67c; D14).';
CREATE TRIGGER guard_insert BEFORE INSERT ON sensitive.accommodations
  FOR EACH ROW EXECUTE FUNCTION sis.guard_accommodation_insert();

CREATE FUNCTION sis.export_accommodations(p_person_id uuid, p_request_id uuid)
  RETURNS TABLE (id uuid, accommodation_type text, label text, extra_time_bp integer,
                 dek_id uuid, details_enc bytea, valid_from timestamptz, valid_to timestamptz,
                 replaces_id uuid, ended_at timestamptz, end_reason text, key_destroyed boolean)
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
#variable_conflict use_column
BEGIN
  IF NOT privacy.export_allows_sis(p_person_id, p_request_id) THEN
    RAISE EXCEPTION 'privacy.permission_denied: no data-access request in progress allows this'
      USING ERRCODE = '42501';
  END IF;
  INSERT INTO audit.events (tenant_id, occurred_at, schema_version, category, action, outcome,
                            reason_code, severity, actor_type, actor_id, target_type, target_id,
                            target_tenant_id)
  VALUES (app.hq_tenant_id(), pg_catalog.now(), 1, 'academic', 'sis.accommodation.read',
          'success', 'privacy_export', 'medium', 'person', app.person_id(), 'sis.student',
          p_person_id, app.hq_tenant_id());
  RETURN QUERY
    SELECT a.id, a.accommodation_type, t.label, a.extra_time_bp, a.dek_id,
           CASE WHEN d.accommodation_id IS NULL THEN a.details_enc END,
           a.valid_from, a.valid_to, a.replaces_id, e.ended_at, e.reason_code,
           d.accommodation_id IS NOT NULL
      FROM sensitive.accommodations a
      LEFT JOIN ref.accommodation_types t ON t.code = a.accommodation_type
      LEFT JOIN sensitive.accommodation_endings e ON e.accommodation_id = a.id
      LEFT JOIN sensitive.accommodation_key_destructions d ON d.accommodation_id = a.id
     WHERE a.student_id = p_person_id
     ORDER BY a.valid_from, a.id;
END
$fn$;
COMMENT ON FUNCTION sis.export_accommodations(uuid, uuid) IS
  'The person''s accommodations for a data-access request in progress; the read is audited (task 67c; SEC-08).';

-- Privileges first: the ACL moves with the ownership.
REVOKE ALL ON FUNCTION sis.accommodation_hold_tenants(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION sis.erasure_accommodation_keys(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION sis.destroy_accommodation_key(uuid, uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION sis.retention_accommodation_keys(uuid, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION sis.destroy_accommodation_key_for_retention(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION sis.export_accommodations(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION sis.guard_accommodation_insert() FROM PUBLIC;
GRANT SELECT (student_id, enrolled_via_tenant_id) ON sis.program_enrollments
  TO fn_sis_accommodations;
CREATE POLICY accommodations_select ON sis.program_enrollments FOR SELECT
  TO fn_sis_accommodations USING (true);
GRANT SELECT (student_id, tenant_id) ON sis.student_tenant_links TO fn_sis_accommodations;
CREATE POLICY accommodations_select ON sis.student_tenant_links FOR SELECT
  TO fn_sis_accommodations USING (true);
GRANT EXECUTE ON FUNCTION sis.erasure_accommodation_keys(uuid, uuid),
  sis.destroy_accommodation_key(uuid, uuid, uuid), sis.export_accommodations(uuid, uuid)
  TO app_api;
GRANT EXECUTE ON FUNCTION sis.retention_accommodation_keys(uuid, integer),
  sis.destroy_accommodation_key_for_retention(uuid) TO app_worker;

-- ALTER ... OWNER TO needs CREATE on the schema for the new owner; granted
-- only for the hand-over and revoked right after.
GRANT CREATE ON SCHEMA sis TO fn_sis_accommodations;
ALTER FUNCTION sis.accommodation_hold_tenants(uuid, uuid) OWNER TO fn_sis_accommodations;
ALTER FUNCTION sis.erasure_accommodation_keys(uuid, uuid) OWNER TO fn_sis_accommodations;
ALTER FUNCTION sis.destroy_accommodation_key(uuid, uuid, uuid) OWNER TO fn_sis_accommodations;
ALTER FUNCTION sis.retention_accommodation_keys(uuid, integer) OWNER TO fn_sis_accommodations;
ALTER FUNCTION sis.destroy_accommodation_key_for_retention(uuid) OWNER TO fn_sis_accommodations;
ALTER FUNCTION sis.export_accommodations(uuid, uuid) OWNER TO fn_sis_accommodations;
ALTER FUNCTION sis.guard_accommodation_insert() OWNER TO fn_sis_accommodations;
REVOKE CREATE ON SCHEMA sis FROM fn_sis_accommodations;
