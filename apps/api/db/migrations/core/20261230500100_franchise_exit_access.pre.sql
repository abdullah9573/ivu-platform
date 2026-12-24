-- Removing a franchise's access at exit (Milestone 1 task 51, go-live gate
-- (e); SRS FMS-10 "revoke local access on termination", TEN-04, TEN-09
-- (local access part; the tenant's keys, integrations and domains are task
-- 52); milestone Decisions 9, 32; database design D3 "SECURITY DEFINER
-- rules"; decision log 2026-12-24).
--
-- Decisions 32: a franchise's staff keep their access during a suspension;
-- termination revokes local access and identities at exit. Ending a
-- franchise is a two-person lifecycle step (task 15, Decisions 9); once the
-- franchise is `terminated` or `expired`, an HQ holder of
-- `franchise.exit.approve` (franchise_director) works the exit case (task
-- 51). These NEW definers end every franchise person's access, each owned
-- by the role that already writes those rows (task 12), so no owner gains a
-- new right:
--
--   core.franchise_has_ended(tenant) (fn_core_tenancy): a franchise (never a
--     master franchise, whose exit would reach the franchises below it)
--     that is terminated or expired.
--   core.exit_tenants(tenant) (fn_core_tenancy): the franchise and its
--     centres, nothing else; every bulk step acts on these tenants only.
--   core.caller_may_exit_franchise(tenant) (fn_core_identity): the signed-in
--     caller holds `franchise.exit.approve` on HQ through a standard grant
--     (never break-glass, core.holds_standard_permission(), TEN-05), has the
--     franchise in scope, and the franchise has ended. Every exit definer of
--     core, sis and franchise asks it.
--   core.end_franchise_memberships(tenant) (fn_core_memberships): ends every
--     live membership of those tenants (reason `franchise_exit`), closes the
--     staff person links and revokes their pending invitations, one audit
--     event each (as core.end_membership() does for one).
--   core.revoke_franchise_role_grants(tenant) (fn_core_grants): revokes every
--     approved grant of those tenants, one audit event each; grants are
--     never deleted (D16).
--   core.franchise_exit_members(tenant) (fn_core_memberships): the people
--     whose memberships this exit ended and who hold no live membership
--     anywhere.
--   core.revoke_franchise_tokens(tenant) (fn_core_identity): moves the token
--     cut-off of each of those people (their sessions end; IDN-4); someone
--     who still works for another tenant keeps their sessions.
--   core.franchise_live_staff(tenant) (fn_core_memberships): how many live
--     memberships those tenants still have, for the exit case's check.
--   core.refuse_access_under_ended_franchise() (fn_core_tenancy, a row
--     trigger on core.memberships, core.invitations and core.role_grants,
--     through core.tenant_under_ended_franchise()): no new membership,
--     invitation or grant under a terminated, expired or exited franchise,
--     so nobody gets access again after an exit.
--
-- A student is never a member (core.memberships holds staff, contractors
-- and owners only), so no student's access, record or learning is touched
-- (FMS-08, REG-06): students leave the franchise through the sis links
-- (20261230500200). Each call is safe to repeat.
--
-- migration-safety: allow GRANT, SECURITY_DEFINER, OWNER_TO -- reason: definers owned by the NOLOGIN fn_core_tenancy, fn_core_identity, fn_core_memberships and fn_core_grants (D3), executable only as FUNCTION_GRANTS lists

-- Whether a franchise has ended (terminated or expired): its lifecycle
-- functions' owner reads the status (fn_core_tenancy).
CREATE FUNCTION core.franchise_has_ended(p_tenant_id uuid)
  RETURNS boolean
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  RETURN EXISTS (SELECT 1 FROM core.tenants t
                  WHERE t.id = p_tenant_id AND t.type = 'franchise'
                    AND t.status IN ('terminated', 'expired'));
COMMENT ON FUNCTION core.franchise_has_ended(uuid) IS
  'Whether a franchise (never a master franchise) is terminated or expired (the exit checks, task 51).';

-- The tenants an exit acts on: the franchise and its centres, never any
-- other tenant type below it (security review: a master franchise's exit
-- must never reach a franchise below it, so only `franchise` exits here).
CREATE FUNCTION core.exit_tenants(p_tenant_id uuid)
  RETURNS uuid[]
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  RETURN (SELECT COALESCE(pg_catalog.array_agg(c.descendant_id), ARRAY[]::uuid[])
            FROM core.tenant_closure c
            JOIN core.tenants t ON t.id = c.descendant_id
           WHERE c.ancestor_id = p_tenant_id
             AND EXISTS (SELECT 1 FROM core.tenants f
                          WHERE f.id = p_tenant_id AND f.type = 'franchise')
             AND (c.descendant_id = p_tenant_id OR t.type = 'centre'));
COMMENT ON FUNCTION core.exit_tenants(uuid) IS
  'A franchise and its centres, nothing else (the exit of a franchise, task 51).';

-- Whether a tenant is, or is below, a franchise (never a master franchise,
-- whose franchises below may still run) that has ended: no new
-- membership, invitation or role grant there (after an exit nobody gets
-- access again, task 51 "Done when").
CREATE FUNCTION core.tenant_under_ended_franchise(p_tenant_id uuid)
  RETURNS boolean
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  RETURN EXISTS (SELECT 1 FROM core.tenant_closure c
                   JOIN core.tenants t ON t.id = c.ancestor_id
                  WHERE c.descendant_id = p_tenant_id
                    AND t.type = 'franchise'
                    AND t.status IN ('terminated', 'expired', 'exited'));
COMMENT ON FUNCTION core.tenant_under_ended_franchise(uuid) IS
  'Whether a tenant is or is below a terminated, expired or exited franchise, not a master franchise (task 51).';

-- Row trigger: no new membership, invitation or role grant under an ended
-- franchise, for every writer (the table owner too).
CREATE FUNCTION core.refuse_access_under_ended_franchise() RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF core.tenant_under_ended_franchise(NEW.tenant_id) THEN
    RAISE EXCEPTION 'core.tenant_ended: no new access under an ended franchise'
      USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION core.refuse_access_under_ended_franchise() IS
  'Row trigger: refuses a new membership, invitation or role grant under an ended franchise (task 51).';
CREATE TRIGGER refuse_under_ended_franchise BEFORE INSERT ON core.memberships
  FOR EACH ROW EXECUTE FUNCTION core.refuse_access_under_ended_franchise();
CREATE TRIGGER refuse_under_ended_franchise BEFORE INSERT ON core.invitations
  FOR EACH ROW EXECUTE FUNCTION core.refuse_access_under_ended_franchise();
CREATE TRIGGER refuse_under_ended_franchise BEFORE INSERT ON core.role_grants
  FOR EACH ROW EXECUTE FUNCTION core.refuse_access_under_ended_franchise();

CREATE FUNCTION core.caller_may_exit_franchise(p_tenant_id uuid)
  RETURNS boolean
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  RETURN p_tenant_id IS NOT NULL
    AND app.person_id() IS NOT NULL
    AND app.hq_tenant_id() = ANY ((SELECT app.tenant_ids())::uuid[])
    AND p_tenant_id = ANY ((SELECT app.tenant_ids())::uuid[])
    AND core.holds_standard_permission(app.person_id(), app.hq_tenant_id(),
                                       'franchise.exit.approve')
    AND core.franchise_has_ended(p_tenant_id);
COMMENT ON FUNCTION core.caller_may_exit_franchise(uuid) IS
  'The caller holds franchise.exit.approve on HQ (standard grant) and the franchise is terminated or expired (task 51).';

CREATE FUNCTION core.end_franchise_memberships(p_tenant_id uuid)
  RETURNS integer
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_member record;
  v_invitation record;
  v_count integer := 0;
BEGIN
  IF NOT core.caller_may_exit_franchise(p_tenant_id) THEN
    RAISE EXCEPTION 'core.permission_denied: the caller may not end this franchise''s access'
      USING ERRCODE = '42501';
  END IF;
  -- FOR UPDATE: the role-grant guard's FOR KEY SHARE waits, so no grant is
  -- approved on a membership while it ends (R3-8).
  FOR v_member IN
    SELECT m.tenant_id, m.id, m.person_id, m.origin
      FROM core.memberships m
     WHERE m.tenant_id = ANY (core.exit_tenants(p_tenant_id))
       AND m.status <> 'ended'
     ORDER BY m.tenant_id, m.id
       FOR UPDATE OF m
  LOOP
    UPDATE core.memberships m
       SET status = 'ended',
           valid_to = CASE WHEN m.valid_to IS NULL OR m.valid_to > pg_catalog.now()
                           THEN pg_catalog.now() ELSE m.valid_to END,
           ended_reason = 'franchise_exit',
           row_version = m.row_version + 1,
           updated_at = pg_catalog.now()
     WHERE m.tenant_id = v_member.tenant_id AND m.id = v_member.id;
    -- A seeded membership (the bootstrap runbook) has no person link.
    IF v_member.origin IN ('invitation', 'new_person') THEN
      PERFORM core.apply_person_link(v_member.tenant_id, v_member.person_id, 'staff',
                                     v_member.id, NULL, NULL, NULL);
    END IF;
    PERFORM core.write_identity_audit(v_member.tenant_id, 'admin', 'core.membership.ended',
                                      'core.membership', v_member.id, v_member.person_id,
                                      'franchise_exit');
    v_count := v_count + 1;
  END LOOP;
  FOR v_invitation IN
    UPDATE core.invitations i
       SET status = 'revoked', row_version = i.row_version + 1, updated_at = pg_catalog.now()
     WHERE i.tenant_id = ANY (core.exit_tenants(p_tenant_id))
       AND i.status = 'pending'
    RETURNING i.tenant_id, i.id
  LOOP
    PERFORM core.write_identity_audit(v_invitation.tenant_id, 'admin', 'core.invitation.revoked',
                                      'core.invitation', v_invitation.id, NULL, 'franchise_exit');
  END LOOP;
  RETURN v_count;
END
$fn$;
COMMENT ON FUNCTION core.end_franchise_memberships(uuid) IS
  'Ends every live membership of an ended franchise and its centres, closes their staff links and revokes their invitations (task 51).';

CREATE FUNCTION core.franchise_live_staff(p_tenant_id uuid)
  RETURNS integer
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  RETURN (SELECT pg_catalog.count(*)::integer FROM core.memberships m
           WHERE m.tenant_id = ANY (core.exit_tenants(p_tenant_id))
             AND m.status <> 'ended');
COMMENT ON FUNCTION core.franchise_live_staff(uuid) IS
  'How many memberships of a franchise and its centres are not ended (the exit check, task 51).';

CREATE FUNCTION core.revoke_franchise_role_grants(p_tenant_id uuid)
  RETURNS integer
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_grant record;
  v_count integer := 0;
BEGIN
  IF NOT core.caller_may_exit_franchise(p_tenant_id) THEN
    RAISE EXCEPTION 'core.permission_denied: the caller may not end this franchise''s access'
      USING ERRCODE = '42501';
  END IF;
  FOR v_grant IN
    UPDATE core.role_grants g
       SET status = 'revoked', revoked_at = pg_catalog.now(), revoked_by = app.person_id(),
           revoke_reason = 'franchise_exit', row_version = g.row_version + 1,
           updated_at = pg_catalog.now()
     WHERE g.tenant_id = ANY (core.exit_tenants(p_tenant_id))
       AND g.status = 'approved' AND g.revoked_at IS NULL
    RETURNING g.tenant_id, g.id, g.membership_id
  LOOP
    PERFORM core.write_identity_audit(v_grant.tenant_id, 'authorization',
                                      'core.role_grant.revoked', 'core.role_grant', v_grant.id,
                                      (SELECT m.person_id FROM core.memberships m
                                        WHERE m.tenant_id = v_grant.tenant_id
                                          AND m.id = v_grant.membership_id),
                                      'franchise_exit');
    v_count := v_count + 1;
  END LOOP;
  RETURN v_count;
END
$fn$;
COMMENT ON FUNCTION core.revoke_franchise_role_grants(uuid) IS
  'Revokes every approved role grant of an ended franchise and its centres (D16; task 51).';

-- The people whose memberships this exit ended and who hold no live
-- membership anywhere, with when their last membership ended.
CREATE FUNCTION core.franchise_exit_members(p_tenant_id uuid)
  RETURNS TABLE (person_id uuid, ended_at timestamptz)
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
  SELECT m.person_id, pg_catalog.max(m.valid_to)
    FROM core.memberships m
   WHERE m.tenant_id = ANY (core.exit_tenants(p_tenant_id))
     AND m.status = 'ended' AND m.ended_reason = 'franchise_exit'
     AND NOT EXISTS (SELECT 1 FROM core.memberships o
                      WHERE o.person_id = m.person_id AND o.status <> 'ended'
                        AND o.valid_from <= pg_catalog.now()
                        AND (o.valid_to IS NULL OR o.valid_to > pg_catalog.now()))
   GROUP BY m.person_id
$fn$;
COMMENT ON FUNCTION core.franchise_exit_members(uuid) IS
  'Former members of an exited franchise who hold no live membership anywhere (task 51).';

CREATE FUNCTION core.revoke_franchise_tokens(p_tenant_id uuid)
  RETURNS integer
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_member record;
  v_count integer := 0;
BEGIN
  IF NOT core.caller_may_exit_franchise(p_tenant_id) THEN
    RAISE EXCEPTION 'core.permission_denied: the caller may not end this franchise''s access'
      USING ERRCODE = '42501';
  END IF;
  -- Only the people this exit removed, and only those who work for no
  -- other tenant (their sessions end; someone working elsewhere keeps theirs).
  FOR v_member IN
    SELECT e.person_id, e.ended_at FROM core.franchise_exit_members(p_tenant_id) e
     ORDER BY e.person_id
  LOOP
    UPDATE core.accounts a
       SET tokens_revoked_before = pg_catalog.now(), row_version = a.row_version + 1,
           updated_at = pg_catalog.now()
     WHERE a.person_id = v_member.person_id
       AND (a.tokens_revoked_before IS NULL OR a.tokens_revoked_before < v_member.ended_at);
    IF FOUND THEN
      PERFORM core.write_identity_audit(app.hq_tenant_id(), 'account_change',
                                        'core.account.tokens_revoked', 'core.person',
                                        v_member.person_id, v_member.person_id,
                                        'franchise_exit');
      v_count := v_count + 1;
    END IF;
  END LOOP;
  RETURN v_count;
END
$fn$;
COMMENT ON FUNCTION core.revoke_franchise_tokens(uuid) IS
  'Ends the sessions of every former staff member of an ended franchise who works for no other tenant (IDN-4; task 51).';

-- Privileges first: the ACL moves with the ownership.
REVOKE ALL ON FUNCTION core.franchise_has_ended(uuid), core.tenant_under_ended_franchise(uuid),
  core.refuse_access_under_ended_franchise(), core.franchise_exit_members(uuid),
  core.caller_may_exit_franchise(uuid), core.end_franchise_memberships(uuid),
  core.exit_tenants(uuid), core.franchise_live_staff(uuid), core.revoke_franchise_role_grants(uuid),
  core.revoke_franchise_tokens(uuid)
  FROM PUBLIC;
GRANT USAGE ON SCHEMA core TO fn_franchise_exit, fn_sis_links;
GRANT EXECUTE ON FUNCTION core.franchise_has_ended(uuid) TO fn_core_identity;
GRANT EXECUTE ON FUNCTION core.caller_may_exit_franchise(uuid)
  TO fn_core_memberships, fn_core_grants, fn_core_identity, fn_sis_links, fn_franchise_exit,
  app_api;
GRANT EXECUTE ON FUNCTION core.exit_tenants(uuid)
  TO fn_core_memberships, fn_core_grants, fn_core_identity, fn_sis_links;
GRANT EXECUTE ON FUNCTION core.franchise_exit_members(uuid) TO fn_core_identity;
GRANT EXECUTE ON FUNCTION core.franchise_live_staff(uuid) TO fn_franchise_exit;
GRANT EXECUTE ON FUNCTION core.end_franchise_memberships(uuid), core.revoke_franchise_role_grants(uuid),
  core.revoke_franchise_tokens(uuid)
  TO app_api;

-- ALTER ... OWNER TO needs CREATE on the schema for the new owner; granted
-- only for the hand-over and revoked right after.
GRANT CREATE ON SCHEMA core TO fn_core_identity, fn_core_memberships, fn_core_grants,
  fn_core_tenancy;
ALTER FUNCTION core.franchise_has_ended(uuid) OWNER TO fn_core_tenancy;
ALTER FUNCTION core.exit_tenants(uuid) OWNER TO fn_core_tenancy;
ALTER FUNCTION core.tenant_under_ended_franchise(uuid) OWNER TO fn_core_tenancy;
ALTER FUNCTION core.refuse_access_under_ended_franchise() OWNER TO fn_core_tenancy;
ALTER FUNCTION core.caller_may_exit_franchise(uuid) OWNER TO fn_core_identity;
ALTER FUNCTION core.revoke_franchise_tokens(uuid) OWNER TO fn_core_identity;
ALTER FUNCTION core.end_franchise_memberships(uuid) OWNER TO fn_core_memberships;
ALTER FUNCTION core.franchise_live_staff(uuid) OWNER TO fn_core_memberships;
ALTER FUNCTION core.franchise_exit_members(uuid) OWNER TO fn_core_memberships;
ALTER FUNCTION core.revoke_franchise_role_grants(uuid) OWNER TO fn_core_grants;
REVOKE CREATE ON SCHEMA core FROM fn_core_identity, fn_core_memberships, fn_core_grants,
  fn_core_tenancy;
