-- Student person links and the person's own emergency contact (Milestone 1
-- task 28; SRS CMS-SIS-01, TEN-02, IDN-12; database design D3 "Source reads
-- across schemas inside definer functions", D14; data model 2.19.3,
-- 2.19.10; decision log 2026-12-25).
--
-- Student person links. Staff of the tenant a student studies with need the
-- student's personal data (core.person_pii), which RLS shows through
-- core.person_tenant_links. core.apply_person_link() refuses student links
-- (it waits for an sis outbox event) and, owned by fn_core_person_links,
-- cannot be replaced (20261222110300); sis has no outbox. So, as for
-- applicants (core.link_applicant(), 20261223130300), a NEW definer owned
-- by the same fn_core_person_links takes its source from the sis record
-- itself: core.link_student(p_student_id) reads the student's
-- sis.student_tenant_links and keeps one person link (reason `student`)
-- per student link, with the same time range; the student link's id is the
-- person link's source event (UNIQUE, so one per student link), and a
-- closed student link closes its person link. Nothing comes from the caller
-- but the student id, so any call only brings the person links in line
-- with the record. Idempotent; audited like every link
-- (core.person_link.opened and .closed); serialised per person under
-- advisory key 37, the lock of the student record. The API calls it in a
-- core-only transaction (D9) after an enrollment, and the worker's repair
-- (core.reconcile_student_links()) catches any call a failure missed.
--
-- The own emergency contact. core.set_own_emergency_contact() (owner
-- fn_core_self_profile; app_api) changes only the signed-in person's own
-- emergency_contact_enc, with the row version the person read (D8). It is
-- the only personal field a person writes themself here; the email is
-- never self-updated (it comes from the identity provider's verified claim,
-- IDN-3, IDN-12). The value is the key-store envelope under the person's
-- own data key (the table's CHECK refuses anything else, D14).
--
-- migration-safety: allow GRANT, SECURITY_DEFINER, OWNER_TO -- reason: the student person link write path and its repair, definers owned by the NOLOGIN fn_core_person_links and executable only by app_api and app_worker (D3, D14), whose source read of sis.student_tenant_links has its grant and owner policy in 20261225000100; the own emergency contact definer owned by the NOLOGIN fn_core_self_profile with exact column grants and self-only policies on core.person_pii

-- ---------------------------------------------------------------------------
-- Student person links (owner fn_core_person_links)
-- ---------------------------------------------------------------------------

CREATE FUNCTION core.link_student(p_student_id uuid) RETURNS void
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_link record;
BEGIN
  IF p_student_id IS NULL THEN
    RETURN;
  END IF;
  -- The student record's lock (advisory key 37): an enrollment of this
  -- person and this call never interleave their reads and writes.
  PERFORM pg_catalog.pg_advisory_xact_lock(73868537, pg_catalog.hashtext(p_student_id::text));
  FOR v_link IN
    SELECT l.id, l.tenant_id, l.valid_from, l.valid_to
      FROM sis.student_tenant_links l
     WHERE l.student_id = p_student_id
     ORDER BY l.valid_from, l.id
  LOOP
    PERFORM 1 FROM core.person_tenant_links p WHERE p.source_event_id = v_link.id;
    IF NOT FOUND THEN
      -- A student link that ended before it was ever projected needs no
      -- person link.
      IF v_link.valid_to IS NULL OR v_link.valid_to > pg_catalog.now() THEN
        INSERT INTO core.person_tenant_links (tenant_id, person_id, reason, source_ref_id,
                                              source_event_id, valid_from, valid_to)
        VALUES (v_link.tenant_id, p_student_id, 'student', p_student_id, v_link.id,
                v_link.valid_from, v_link.valid_to)
        ON CONFLICT (source_event_id) DO NOTHING;
        IF FOUND THEN
          PERFORM core.write_identity_audit(v_link.tenant_id, 'authorization',
                                            'core.person_link.opened', 'sis.student',
                                            p_student_id, p_student_id, 'student');
        END IF;
      END IF;
    ELSIF v_link.valid_to IS NOT NULL THEN
      UPDATE core.person_tenant_links p
         SET valid_to = v_link.valid_to
       WHERE p.source_event_id = v_link.id AND p.reason = 'student'
         AND (p.valid_to IS NULL OR p.valid_to > v_link.valid_to);
      IF FOUND THEN
        PERFORM core.write_identity_audit(v_link.tenant_id, 'authorization',
                                          'core.person_link.closed', 'sis.student',
                                          p_student_id, p_student_id, 'student');
      END IF;
    END IF;
  END LOOP;
END
$fn$;
COMMENT ON FUNCTION core.link_student(uuid) IS
  'Brings a student''s person links in line with their sis.student_tenant_links (task 28): source read from the sis record.';

-- The periodic repair: every student whose links and person links differ
-- (a student link without its person link while it is open, or a closed
-- student link whose person link is still open), at most p_limit students
-- per call, each through core.link_student(). Returns how many it repaired.
-- The worker runs it.
CREATE FUNCTION core.reconcile_student_links(p_limit integer) RETURNS integer
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_student uuid;
  v_count integer := 0;
BEGIN
  -- One advisory lock per student is held to commit: a small cap keeps the
  -- shared lock table safe.
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 1000 THEN
    RAISE EXCEPTION 'core.reconcile_limit: the batch size is 1 to 1000'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  FOR v_student IN
    SELECT DISTINCT l.student_id
      FROM sis.student_tenant_links l
      LEFT JOIN core.person_tenant_links p ON p.source_event_id = l.id
     WHERE (p.source_event_id IS NULL
            AND (l.valid_to IS NULL OR l.valid_to > pg_catalog.now()))
        OR (p.source_event_id IS NOT NULL AND l.valid_to IS NOT NULL
            AND (p.valid_to IS NULL OR p.valid_to > l.valid_to))
     ORDER BY l.student_id
     LIMIT p_limit
  LOOP
    PERFORM core.link_student(v_student);
    v_count := v_count + 1;
  END LOOP;
  RETURN v_count;
END
$fn$;
COMMENT ON FUNCTION core.reconcile_student_links(integer) IS
  'Repairs the student person links that differ from sis.student_tenant_links (task 28 repair job).';

-- ---------------------------------------------------------------------------
-- The own emergency contact (owner fn_core_self_profile)
-- ---------------------------------------------------------------------------

CREATE FUNCTION core.set_own_emergency_contact(p_envelope bytea, p_row_version integer)
  RETURNS integer
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_me uuid := app.person_id();
  v_version integer;
BEGIN
  IF v_me IS NULL THEN
    RAISE EXCEPTION 'core.person_not_found: no signed-in person' USING ERRCODE = 'P0002';
  END IF;
  UPDATE core.person_pii p
     SET emergency_contact_enc = p_envelope, row_version = p.row_version + 1,
         updated_at = pg_catalog.now()
   WHERE p.person_id = v_me AND p.row_version = p_row_version
  RETURNING p.row_version INTO v_version;
  IF NOT FOUND THEN
    PERFORM 1 FROM core.person_pii p WHERE p.person_id = v_me;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'core.person_not_found: no personal record' USING ERRCODE = 'P0002';
    END IF;
    RAISE EXCEPTION 'core.row_version_conflict: the record changed since it was read'
      USING ERRCODE = 'serialization_failure';
  END IF;
  RETURN v_version;
END
$fn$;
COMMENT ON FUNCTION core.set_own_emergency_contact(bytea, integer) IS
  'The signed-in person sets or clears their own emergency contact (an envelope under their key) with the row version read (CMS-SIS-01; task 28).';

GRANT USAGE ON SCHEMA core, app TO fn_core_self_profile;
GRANT EXECUTE ON FUNCTION app.person_id() TO fn_core_self_profile;
GRANT SELECT (person_id, row_version),
      UPDATE (emergency_contact_enc, row_version, updated_at)
  ON core.person_pii TO fn_core_self_profile;
CREATE POLICY person_pii_self_profile_select ON core.person_pii FOR SELECT
  TO fn_core_self_profile USING (person_id = (SELECT app.person_id()));
CREATE POLICY person_pii_self_profile_update ON core.person_pii FOR UPDATE
  TO fn_core_self_profile
  USING (person_id = (SELECT app.person_id()))
  WITH CHECK (person_id = (SELECT app.person_id()));

-- ---------------------------------------------------------------------------
-- Privileges and hand-overs
-- ---------------------------------------------------------------------------

-- Privileges first: the ACL moves with the ownership.
REVOKE ALL ON FUNCTION core.link_student(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION core.reconcile_student_links(integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION core.set_own_emergency_contact(bytea, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION core.link_student(uuid) TO app_api, app_worker;
GRANT EXECUTE ON FUNCTION core.reconcile_student_links(integer) TO app_worker;
GRANT EXECUTE ON FUNCTION core.set_own_emergency_contact(bytea, integer) TO app_api;

-- ALTER ... OWNER TO needs CREATE on the schema for the new owner; granted
-- only for the hand-over and revoked right after.
GRANT CREATE ON SCHEMA core TO fn_core_person_links, fn_core_self_profile;
ALTER FUNCTION core.link_student(uuid) OWNER TO fn_core_person_links;
ALTER FUNCTION core.reconcile_student_links(integer) OWNER TO fn_core_person_links;
ALTER FUNCTION core.set_own_emergency_contact(bytea, integer) OWNER TO fn_core_self_profile;
REVOKE CREATE ON SCHEMA core FROM fn_core_person_links, fn_core_self_profile;
