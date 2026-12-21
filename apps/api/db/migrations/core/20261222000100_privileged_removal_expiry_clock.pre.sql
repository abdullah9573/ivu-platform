-- The 24-hour end of a removal request is checked against the clock at the
-- moment of the decision, not at the start of the transaction (Milestone 1
-- task 4, security review finding on PR #41's migration 20261221040000;
-- OPS-05, SEC-02; threat model TOP-5).
--
-- core.approve_privileged_removal(), core.reject_privileged_removal() and
-- core.confirm_privileged_removal_suspension() take the advisory lock
-- (738685, 12) and the request's row lock, then compare expires_at with
-- now(). now() is the transaction start, so a transaction that began
-- before the end and waited on a lock past it could still decide an
-- expired request.
--
-- Those definer functions cannot be replaced by a migration: their owner
-- fn_core_identity is NOINHERIT, app_migrator holds it with SET but not
-- INHERIT (20261219001000), and role switching is forbidden here (rule
-- forbidden-set-role), as in 20261220000400. So, like that migration, a
-- BEFORE UPDATE trigger enforces the boundary for every writer: a pending
-- request whose end is at or before clock_timestamp() is never approved,
-- refused by a decider, or confirmed for suspension. The three functions
-- write the request row only after both locks, so the trigger compares at
-- the right moment, and it raises the same `core.removal_expired` code
-- they raise (409 on the staff routes).
--
-- The boundary is one rule everywhere: a request is expired when
-- expires_at <= the time of the check. The sweeps
-- (core.expire_privileged_removals() and the one in
-- core.request_privileged_removal()), core.privileged_grants_suspended()
-- and the reads keep now(), which is never later than clock_timestamp(),
-- so they cannot disagree with this trigger in the unsafe direction: a
-- request a sweep marks expired is also expired here; a request just past
-- its end that a long transaction still reads as pending can no longer be
-- decided, and a suspension stays on (fail closed) until that transaction
-- ends.
--
-- Closing the open requests of a removed requester (decision_reason
-- `requester_removed`, no decider) and the sweeps' `expired` mark stay
-- allowed: neither acts on the request's authority.
--
-- The trigger function runs with the writer's rights and reads no table.
-- migration-safety: allow AUDIT_SCHEMA -- reason: the text gate reads the trigger's `UPDATE ON` as unqualified DML in a file whose function sets search_path (as in 20261220000400); the only table here is the schema-qualified core.privileged_removal_requests and no statement touches the audit schema

CREATE FUNCTION core.privileged_removal_expiry_guard() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF OLD.status = 'pending'
     AND OLD.expires_at <= pg_catalog.clock_timestamp()
     AND (NEW.decided_by IS NOT NULL
          OR NEW.suspension_confirmed_by IS DISTINCT FROM OLD.suspension_confirmed_by
          OR NEW.suspension_confirmed_at IS DISTINCT FROM OLD.suspension_confirmed_at) THEN
    RAISE EXCEPTION 'core.removal_expired: the request has expired' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION core.privileged_removal_expiry_guard() IS
  'Refuses a decision or suspension confirmation on a removal request past its end, by the clock at the write (Milestone 1 task 4).';
-- A trigger function: triggers run it without an EXECUTE check.
REVOKE ALL ON FUNCTION core.privileged_removal_expiry_guard() FROM PUBLIC;

CREATE TRIGGER privileged_removal_requests_expiry BEFORE UPDATE ON core.privileged_removal_requests
  FOR EACH ROW EXECUTE FUNCTION core.privileged_removal_expiry_guard();
