-- The only write paths of the ledger (database design D3 "SECURITY DEFINER
-- rules", D5, D6, D8, D13; data model 2.11; CMS-FIN-02, FINF-04;
-- Milestone 1 task 17):
--
-- finance.open_ledger_account()          a new account (one currency) and,
--                                        for enforce_balance, its balance row;
-- finance.open_accounting_period()       a new open period, starting the
--                                        day after the book's latest period
--                                        (the first one is free);
-- finance.set_accounting_period_status() open -> closing -> closed (closing
--                                        back to open); closing writes the
--                                        closing balances;
-- finance.post_journal_entry()           one balanced entry, idempotent on
--                                        (tenant, key) with a request hash;
-- finance.reverse_journal_entry()        the correction: an entry with every
--                                        line negated, never an edit.
--
-- Every function follows the five D3 definer rules: the NOLOGIN owner
-- fn_finance_ledger; SET search_path = pg_catalog, pg_temp and qualified
-- names; EXECUTE revoked from PUBLIC and granted only to the roles in
-- FUNCTION_GRANTS (platform/db/checks/rls-manifest.ts); the tenant and the
-- actor come from app.tenant_ids(), app.person_id() and
-- app.service_principal_id(), never from a parameter (the tenant parameter
-- names the book and must be in that scope); one audit event per write, in
-- the same transaction, with codes and IDs only.
--
-- Who may post is decided before the call: the route's permission (OpenFGA)
-- or the job's source row. The database holds the money rules for every
-- caller: tenant walls, one currency per account, balance per currency,
-- open periods, sealed entries, enforced balances and retries.
--
-- Periods change under one per-book lock (advisory key 16, a keyed class:
-- first key 73868516, second hashtext(tenant id); advisory-locks.ts), so
-- an open can never slip a period in front of a close running at the same
-- time (task 17 review B1).
--
-- The correlation ID parameter is the request's or job's correlation ID,
-- recorded on audit events and status history for tracing; it is never a
-- scope value.
--
-- Error messages start with a fixed code (`finance.<code>: ...`) that the
-- application maps; they never echo a value.
--
-- Squawk: line counts are small bounded integers, not keys.
-- squawk-ignore-file prefer-bigint-over-int
--
-- migration-safety: allow AUDIT_SCHEMA, GRANT, SECURITY_DEFINER, OWNER_TO -- reason: the ledger write functions, owned by the NOLOGIN fn_finance_ledger (D3), each writing its audit event; the owner gets the context functions, ref.currencies, the audit writer column grants and an insert policy limited to its own finance actions in the caller's tenant scope

-- ---------------------------------------------------------------------------
-- Context, reference and audit rights of the owner
-- ---------------------------------------------------------------------------

GRANT USAGE ON SCHEMA app TO fn_finance_ledger;
GRANT EXECUTE ON FUNCTION app.tenant_ids(), app.person_id(), app.service_principal_id(),
  app.uuidv7()
  TO fn_finance_ledger;
GRANT USAGE ON SCHEMA ref TO fn_finance_ledger;
GRANT SELECT ON ref.currencies TO fn_finance_ledger;

GRANT USAGE ON SCHEMA audit TO fn_finance_ledger;
GRANT INSERT (tenant_id, occurred_at, schema_version, category, action, outcome, reason_code,
              severity, actor_type, actor_id, actor_session_id, auth_method, mfa_level,
              role_grant_id, on_behalf_of_actor_id, agent_config_version_id, agent_run_id,
              target_type, target_id, target_tenant_id, acting_scope_tenant_id, request_id,
              correlation_id, route, context_key_id, src_ip_enc, user_agent_enc,
              subject_person_id, details_dek_id, details)
  ON audit.events TO fn_finance_ledger;
-- Only its own finance actions, only on the stream of a book in the
-- caller's scope (the book's tenant is the stream, D12).
CREATE POLICY events_insert_finance_ledger ON audit.events FOR INSERT TO fn_finance_ledger
  WITH CHECK (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[])
              AND category = 'finance'
              AND action IN ('finance.ledger_account.opened', 'finance.accounting_period.opened',
                             'finance.accounting_period.status_changed',
                             'finance.journal_entry.posted', 'finance.journal_entry.reversed'));

-- ---------------------------------------------------------------------------
-- Shared helpers (run only as the owner, from the functions below)
-- ---------------------------------------------------------------------------

-- The acting person, service principal or (the worker only) the system.
-- Refuses a session with no actor on any other role.
CREATE FUNCTION finance.ledger_actor(OUT actor_type text, OUT actor_id uuid)
  LANGUAGE plpgsql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  actor_id := app.person_id();
  IF actor_id IS NOT NULL THEN
    actor_type := 'person';
    RETURN;
  END IF;
  actor_id := app.service_principal_id();
  IF actor_id IS NOT NULL THEN
    actor_type := 'service';
    RETURN;
  END IF;
  IF SESSION_USER = 'app_worker'::name THEN
    actor_type := 'system';
    RETURN;
  END IF;
  RAISE EXCEPTION 'finance.actor_required: a ledger write needs an acting person or service'
    USING ERRCODE = 'insufficient_privilege';
END
$fn$;
COMMENT ON FUNCTION finance.ledger_actor() IS
  'The actor of a ledger write from the transaction context (D3 rule 4); helper of the ledger functions.';

-- The book must be in the caller's tenant scope (D3 rule 4).
CREATE FUNCTION finance.require_book_in_scope(p_tenant_id uuid) RETURNS void
  LANGUAGE plpgsql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF p_tenant_id IS NULL OR NOT (p_tenant_id = ANY (app.tenant_ids())) THEN
    RAISE EXCEPTION 'finance.tenant_out_of_scope: the book is not in the caller''s scope'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
END
$fn$;
COMMENT ON FUNCTION finance.require_book_in_scope(uuid) IS
  'Refuses a book outside the caller''s tenant scope (D3 rule 4); helper of the ledger functions.';

-- One audit event of a ledger write, on the book's stream, as the actor.
CREATE FUNCTION finance.write_ledger_audit(
  p_tenant_id uuid,
  p_action text,
  p_reason_code text,
  p_target_type text,
  p_target_id uuid,
  p_correlation_id uuid
) RETURNS void
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_actor record;
BEGIN
  SELECT * INTO v_actor FROM finance.ledger_actor();
  INSERT INTO audit.events (tenant_id, occurred_at, schema_version, category, action, outcome,
                            reason_code, actor_type, actor_id, target_type, target_id,
                            target_tenant_id, correlation_id)
  VALUES (p_tenant_id, pg_catalog.now(), 1, 'finance', p_action, 'success', p_reason_code,
          v_actor.actor_type, v_actor.actor_id, p_target_type, p_target_id, p_tenant_id,
          p_correlation_id);
END
$fn$;
COMMENT ON FUNCTION finance.write_ledger_audit(uuid, text, text, text, uuid, uuid) IS
  'Writes the audit event of a ledger write in the same transaction (D3 rule 5, D12).';

-- The per-book period lock (advisory key 16, keyed class 73868516): every
-- period open and status change of one book runs one at a time.
CREATE FUNCTION finance.lock_book_periods(p_tenant_id uuid) RETURNS void
  LANGUAGE sql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  RETURN pg_catalog.pg_advisory_xact_lock(73868516, pg_catalog.hashtext(p_tenant_id::text));
COMMENT ON FUNCTION finance.lock_book_periods(uuid) IS
  'Takes the per-book period lock (advisory key 16, task 17 review B1); helper of the period functions.';

-- ---------------------------------------------------------------------------
-- Accounts
-- ---------------------------------------------------------------------------

CREATE FUNCTION finance.open_ledger_account(
  p_tenant_id uuid,
  p_code text,
  p_name text,
  p_type text,
  p_currency text,
  p_normal_side text,
  p_holder_type text,
  p_holder_id uuid,
  p_enforce_balance boolean,
  p_correlation_id uuid
) RETURNS uuid
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_id uuid;
BEGIN
  PERFORM finance.require_book_in_scope(p_tenant_id);
  PERFORM finance.ledger_actor();
  IF NOT EXISTS (SELECT 1 FROM ref.currencies c WHERE c.code = p_currency) THEN
    RAISE EXCEPTION 'finance.currency_unknown: the currency is not in ref.currencies'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  BEGIN
    INSERT INTO finance.ledger_accounts (tenant_id, code, name, type, currency, holder_type,
                                         holder_id, normal_side, enforce_balance)
    VALUES (p_tenant_id, p_code, p_name, p_type, p_currency, coalesce(p_holder_type, 'none'),
            p_holder_id, p_normal_side, coalesce(p_enforce_balance, false))
    RETURNING id INTO v_id;
  EXCEPTION WHEN unique_violation THEN
    RAISE EXCEPTION 'finance.account_exists: the book already has this code in this currency'
      USING ERRCODE = 'unique_violation';
  END;
  IF coalesce(p_enforce_balance, false) THEN
    INSERT INTO finance.account_balances (tenant_id, account_id, currency)
    VALUES (p_tenant_id, v_id, p_currency);
  END IF;
  PERFORM finance.write_ledger_audit(p_tenant_id, 'finance.ledger_account.opened', NULL,
                                     'finance.ledger_account', v_id, p_correlation_id);
  RETURN v_id;
END
$fn$;
COMMENT ON FUNCTION finance.open_ledger_account(uuid, text, text, text, text, text, text, uuid, boolean, uuid) IS
  'Opens a ledger account in one fixed currency; enforce_balance accounts get a balance row (D6).';

-- ---------------------------------------------------------------------------
-- Accounting periods
-- ---------------------------------------------------------------------------

CREATE FUNCTION finance.open_accounting_period(
  p_tenant_id uuid,
  p_period_start date,
  p_period_end date,
  p_correlation_id uuid
) RETURNS uuid
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_id uuid;
  v_actor record;
  v_latest_end date;
BEGIN
  PERFORM finance.require_book_in_scope(p_tenant_id);
  SELECT * INTO v_actor FROM finance.ledger_actor();
  PERFORM finance.lock_book_periods(p_tenant_id);
  -- Periods follow each other without gaps: a new period starts the day
  -- after the book's latest one, so no period can open before or between
  -- closed ones and take backdated postings (task 17 review B1).
  SELECT max(p.period_end) INTO v_latest_end
    FROM finance.accounting_periods p
   WHERE p.tenant_id = p_tenant_id;
  IF v_latest_end IS NOT NULL AND p_period_start IS DISTINCT FROM v_latest_end + 1 THEN
    RAISE EXCEPTION 'finance.period_not_next: a new period starts the day after the latest one'
      USING ERRCODE = 'check_violation';
  END IF;
  BEGIN
    INSERT INTO finance.accounting_periods (tenant_id, period_start, period_end)
    VALUES (p_tenant_id, p_period_start, p_period_end)
    RETURNING id INTO v_id;
  EXCEPTION WHEN exclusion_violation THEN
    RAISE EXCEPTION 'finance.period_overlap: the book already has a period on these dates'
      USING ERRCODE = 'exclusion_violation';
  END;
  INSERT INTO finance.status_history (tenant_id, entity_type, entity_id, from_status, to_status,
                                      effective_at, actor_type, actor_id, correlation_id)
  VALUES (p_tenant_id, 'finance.accounting_period', v_id, NULL, 'open', pg_catalog.now(),
          v_actor.actor_type, v_actor.actor_id, p_correlation_id);
  PERFORM finance.write_ledger_audit(p_tenant_id, 'finance.accounting_period.opened', NULL,
                                     'finance.accounting_period', v_id, p_correlation_id);
  RETURN v_id;
END
$fn$;
COMMENT ON FUNCTION finance.open_accounting_period(uuid, date, date, uuid) IS
  'Opens the next accounting period of the book, right after the latest one (D6, task 17 review B1).';

-- Moves a period along open -> closing -> closed (or closing back to open).
-- Callers change a period's status in a transaction of its own: a
-- transaction that posts (FOR SHARE on the period) and then changes that
-- period's status (FOR UPDATE) can deadlock with another posting (40P01,
-- retryable), so never combine the two.
-- Closing needs every earlier period closed, and writes each account's
-- closing balance up to the period's last day. The period row is locked
-- first, so a posting into it either commits before the close reads the
-- balances or sees the period closed (check_journal_entry_insert locks it
-- FOR SHARE).
CREATE FUNCTION finance.set_accounting_period_status(
  p_tenant_id uuid,
  p_period_id uuid,
  p_status text,
  p_reason_code text,
  p_correlation_id uuid
) RETURNS void
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_period record;
  v_actor record;
BEGIN
  PERFORM finance.require_book_in_scope(p_tenant_id);
  SELECT * INTO v_actor FROM finance.ledger_actor();
  IF p_reason_code IS NULL OR p_reason_code !~ '^[a-z0-9][a-z0-9_.:-]{0,63}$' THEN
    RAISE EXCEPTION 'finance.reason_invalid: a status change needs a reason code'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  PERFORM finance.lock_book_periods(p_tenant_id);
  SELECT p.status, p.period_start, p.period_end INTO v_period
    FROM finance.accounting_periods p
   WHERE p.tenant_id = p_tenant_id AND p.id = p_period_id
     FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'finance.period_not_found: no such period in this book'
      USING ERRCODE = 'no_data_found';
  END IF;
  IF p_status IS NULL OR NOT (
       (v_period.status = 'open' AND p_status = 'closing')
    OR (v_period.status = 'closing' AND p_status IN ('open', 'closed'))) THEN
    RAISE EXCEPTION 'finance.period_transition: this status change is not allowed'
      USING ERRCODE = 'check_violation';
  END IF;
  IF p_status = 'closed' THEN
    IF EXISTS (SELECT 1 FROM finance.accounting_periods p
                WHERE p.tenant_id = p_tenant_id AND p.period_end < v_period.period_start
                  AND p.status <> 'closed') THEN
      RAISE EXCEPTION 'finance.earlier_period_open: close the earlier periods first'
        USING ERRCODE = 'check_violation';
    END IF;
    -- Closing balances (+ debit, - credit) of every account with lines up to
    -- the last day; earlier periods are closed, so no line can join them later.
    INSERT INTO finance.account_balance_snapshots (tenant_id, account_id, period_id, currency,
                                                   closing_minor)
    SELECT l.tenant_id, l.account_id, p_period_id, l.currency, sum(l.amount_minor)::bigint
      FROM finance.journal_lines l
      JOIN finance.journal_entries e ON e.tenant_id = l.tenant_id AND e.id = l.entry_id
     WHERE l.tenant_id = p_tenant_id AND e.effective_on <= v_period.period_end
     GROUP BY l.tenant_id, l.account_id, l.currency;
  END IF;
  UPDATE finance.accounting_periods p
     SET status = p_status,
         closed_by = CASE WHEN p_status = 'closed' THEN v_actor.actor_id END,
         closed_at = CASE WHEN p_status = 'closed' THEN pg_catalog.now() END,
         row_version = p.row_version + 1,
         updated_at = pg_catalog.now()
   WHERE p.tenant_id = p_tenant_id AND p.id = p_period_id;
  INSERT INTO finance.status_history (tenant_id, entity_type, entity_id, from_status, to_status,
                                      effective_at, reason_code, actor_type, actor_id,
                                      correlation_id)
  VALUES (p_tenant_id, 'finance.accounting_period', p_period_id, v_period.status, p_status,
          pg_catalog.now(), p_reason_code, v_actor.actor_type, v_actor.actor_id, p_correlation_id);
  PERFORM finance.write_ledger_audit(p_tenant_id, 'finance.accounting_period.status_changed',
                                     p_reason_code, 'finance.accounting_period', p_period_id,
                                     p_correlation_id);
END
$fn$;
COMMENT ON FUNCTION finance.set_accounting_period_status(uuid, uuid, text, text, uuid) IS
  'Moves an accounting period open -> closing -> closed; closing writes closing balances (D6).';

-- ---------------------------------------------------------------------------
-- Posting (the only way a journal entry or line is written)
-- ---------------------------------------------------------------------------

-- One journal entry: replay, checks, enforced balances, entry, lines and
-- audit, in the caller's transaction. A reversal passes p_reverses_entry_id
-- and no lines: its lines are the original's, negated. Returns the entry and
-- whether this call was a replay of an earlier one with the same key.
CREATE FUNCTION finance.write_journal_entry(
  p_tenant_id uuid,
  p_idempotency_key text,
  p_effective_on date,
  p_kind text,
  p_description text,
  p_reason_code text,
  p_source_module text,
  p_source_type text,
  p_source_id uuid,
  p_reverses_entry_id uuid,
  p_line_accounts uuid[],
  p_line_currencies text[],
  p_line_amounts bigint[],
  p_line_memo_codes text[],
  p_correlation_id uuid
) RETURNS TABLE (entry_id uuid, replayed boolean)
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_actor record;
  v_constraint text;
  v_hash bytea;
  v_found record;
  v_original record;
  v_accounts uuid[] := p_line_accounts;
  v_currencies text[] := p_line_currencies;
  v_amounts bigint[] := p_line_amounts;
  v_memos text[] := p_line_memo_codes;
  v_count integer;
  v_period uuid;
  v_id uuid;
  v_balance record;
  v_delta bigint;
  v_version bigint;
  v_versions jsonb := '{}'::jsonb;
BEGIN
  PERFORM finance.require_book_in_scope(p_tenant_id);
  SELECT * INTO v_actor FROM finance.ledger_actor();
  IF p_idempotency_key IS NULL OR p_idempotency_key !~ '^[A-Za-z0-9_.:-]{8,128}$' THEN
    RAISE EXCEPTION 'finance.key_invalid: the idempotency key is 8 to 128 safe characters'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  -- The request hash covers everything the caller chose (FINF-04). Its
  -- input is deterministic: jsonb normalises key order and spacing, and the
  -- lines are an ordered array; amounts go in as text, never as numbers.
  v_hash := pg_catalog.sha256(pg_catalog.convert_to(pg_catalog.jsonb_build_object(
    'effective_on', p_effective_on,
    'kind', p_kind,
    'description', p_description,
    'reason_code', p_reason_code,
    'source_module', p_source_module,
    'source_type', p_source_type,
    'source_id', p_source_id,
    'reverses_entry_id', p_reverses_entry_id,
    'lines', (SELECT coalesce(pg_catalog.jsonb_agg(pg_catalog.jsonb_build_array(
                                x.account_id, x.currency, x.amount::text, x.memo) ORDER BY x.ord),
                              '[]'::jsonb)
                FROM unnest(p_line_accounts, p_line_currencies, p_line_amounts, p_line_memo_codes)
                     WITH ORDINALITY AS x(account_id, currency, amount, memo, ord))
  )::text, 'UTF8'));

  -- A retry with the same key returns the same entry; another request with
  -- that key is refused, never silently accepted (D6, D13).
  SELECT e.id, e.request_hash INTO v_found
    FROM finance.journal_entries e
   WHERE e.tenant_id = p_tenant_id AND e.idempotency_key = p_idempotency_key;
  IF FOUND THEN
    IF v_found.request_hash <> v_hash THEN
      RAISE EXCEPTION 'finance.idempotency_mismatch: the key was used for another request'
        USING ERRCODE = 'invalid_parameter_value';
    END IF;
    RETURN QUERY SELECT v_found.id, true;
    RETURN;
  END IF;

  IF p_reverses_entry_id IS NOT NULL THEN
    -- A correction is a new entry with every line negated (AGENTS.md
    -- section 4); a reversal is never reversed, and an entry only once.
    SELECT e.kind INTO v_original
      FROM finance.journal_entries e
     WHERE e.tenant_id = p_tenant_id AND e.id = p_reverses_entry_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'finance.entry_not_found: no such entry in this book'
        USING ERRCODE = 'no_data_found';
    END IF;
    IF v_original.kind = 'reversal' THEN
      RAISE EXCEPTION 'finance.reversal_of_reversal: post a new entry instead'
        USING ERRCODE = 'check_violation';
    END IF;
    IF EXISTS (SELECT 1 FROM finance.journal_entries e
                WHERE e.tenant_id = p_tenant_id AND e.reverses_entry_id = p_reverses_entry_id) THEN
      RAISE EXCEPTION 'finance.entry_already_reversed: the entry was reversed before'
        USING ERRCODE = 'unique_violation';
    END IF;
    SELECT array_agg(l.account_id ORDER BY l.line_no), array_agg(l.currency ORDER BY l.line_no),
           array_agg(-l.amount_minor ORDER BY l.line_no), array_agg(l.memo_code ORDER BY l.line_no)
      INTO v_accounts, v_currencies, v_amounts, v_memos
      FROM finance.journal_lines l
     WHERE l.tenant_id = p_tenant_id AND l.entry_id = p_reverses_entry_id;
  END IF;

  -- The lines: 2 to 500, nothing missing, never zero (D6).
  v_count := coalesce(pg_catalog.cardinality(v_accounts), 0);
  IF v_count < 2 OR v_count > 500 THEN
    RAISE EXCEPTION 'finance.entry_too_short: an entry has 2 to 500 lines'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF v_memos IS NULL THEN
    v_memos := pg_catalog.array_fill(NULL::text, ARRAY[v_count]);
  END IF;
  IF coalesce(pg_catalog.cardinality(v_currencies), 0) <> v_count
     OR coalesce(pg_catalog.cardinality(v_amounts), 0) <> v_count
     OR pg_catalog.cardinality(v_memos) <> v_count
     OR pg_catalog.array_position(v_accounts, NULL) IS NOT NULL
     OR pg_catalog.array_position(v_currencies, NULL) IS NOT NULL
     OR pg_catalog.array_position(v_amounts, NULL) IS NOT NULL
     OR 0::bigint = ANY (v_amounts) THEN
    RAISE EXCEPTION 'finance.lines_invalid: every line needs an account, a currency and a non-zero amount'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  -- Balanced per currency (D6). The deferred trigger holds this at commit
  -- for any writer; checking here gives the caller a clear refusal.
  IF EXISTS (SELECT 1 FROM unnest(v_currencies, v_amounts) AS x(currency, amount)
              GROUP BY x.currency HAVING sum(x.amount) <> 0) THEN
    RAISE EXCEPTION 'finance.entry_unbalanced: the lines must balance per currency'
      USING ERRCODE = 'check_violation';
  END IF;

  -- Every account is an active account of this book in the line's currency
  -- (the composite foreign key holds the currency rule too, D6).
  IF EXISTS (SELECT 1 FROM unnest(v_accounts, v_currencies) AS x(account_id, currency)
              WHERE NOT EXISTS (SELECT 1 FROM finance.ledger_accounts a
                                 WHERE a.tenant_id = p_tenant_id AND a.id = x.account_id)) THEN
    RAISE EXCEPTION 'finance.account_not_found: an account is not in this book'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF EXISTS (SELECT 1 FROM unnest(v_accounts, v_currencies) AS x(account_id, currency)
               JOIN finance.ledger_accounts a ON a.tenant_id = p_tenant_id AND a.id = x.account_id
              WHERE a.currency <> x.currency) THEN
    RAISE EXCEPTION 'finance.currency_mismatch: a line''s currency is not its account''s currency'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF EXISTS (SELECT 1 FROM unnest(v_accounts) AS x(account_id)
               JOIN finance.ledger_accounts a ON a.tenant_id = p_tenant_id AND a.id = x.account_id
              WHERE a.status <> 'active') THEN
    RAISE EXCEPTION 'finance.account_closed: an account is closed'
      USING ERRCODE = 'check_violation';
  END IF;

  -- The open period that holds the date (the insert trigger checks it again
  -- under a lock).
  SELECT p.id INTO v_period
    FROM finance.accounting_periods p
   WHERE p.tenant_id = p_tenant_id AND p.status = 'open'
     AND p_effective_on BETWEEN p.period_start AND p.period_end;
  IF v_period IS NULL THEN
    RAISE EXCEPTION 'finance.period_not_open: no open period holds this date'
      USING ERRCODE = 'check_violation';
  END IF;

  -- The entry first: a concurrent call with the same key waits on the
  -- unique index, and when that call commits first this one becomes its
  -- replay before it has moved any balance. The insert trigger locks the
  -- period until commit.
  -- A second reversal of the same entry racing this one (another key)
  -- fails on journal_entries_one_reversal: the same refusal as above.
  BEGIN
    INSERT INTO finance.journal_entries (tenant_id, period_id, effective_on, kind, description,
                                         reason_code, source_module, source_type, source_id,
                                         idempotency_key, request_hash, reverses_entry_id,
                                         posted_by_type, posted_by)
    VALUES (p_tenant_id, v_period, p_effective_on, p_kind, p_description, p_reason_code,
            p_source_module, p_source_type, p_source_id, p_idempotency_key, v_hash,
            p_reverses_entry_id, v_actor.actor_type, v_actor.actor_id)
    ON CONFLICT ON CONSTRAINT journal_entries_key_unique DO NOTHING
    RETURNING id INTO v_id;
  EXCEPTION WHEN unique_violation THEN
    GET STACKED DIAGNOSTICS v_constraint = CONSTRAINT_NAME;
    IF v_constraint = 'journal_entries_one_reversal' THEN
      RAISE EXCEPTION 'finance.entry_already_reversed: the entry was reversed before'
        USING ERRCODE = 'unique_violation';
    END IF;
    RAISE;
  END;
  IF v_id IS NULL THEN
    SELECT e.id, e.request_hash INTO v_found
      FROM finance.journal_entries e
     WHERE e.tenant_id = p_tenant_id AND e.idempotency_key = p_idempotency_key;
    IF v_found.request_hash IS DISTINCT FROM v_hash THEN
      RAISE EXCEPTION 'finance.idempotency_mismatch: the key was used for another request'
        USING ERRCODE = 'invalid_parameter_value';
    END IF;
    RETURN QUERY SELECT v_found.id, true;
    RETURN;
  END IF;

  -- Enforced balances (D6): rows locked in account order (no deadlock
  -- between two postings), each moved by its net amount on the normal side
  -- with an optimistic version check; a balance below zero is refused.
  FOR v_balance IN
    SELECT b.account_id, b.version, a.normal_side
      FROM finance.account_balances b
      JOIN finance.ledger_accounts a ON a.tenant_id = b.tenant_id AND a.id = b.account_id
     WHERE b.tenant_id = p_tenant_id AND b.account_id = ANY (v_accounts)
     ORDER BY b.account_id
       FOR UPDATE OF b
  LOOP
    SELECT sum(x.amount)::bigint INTO v_delta
      FROM unnest(v_accounts, v_amounts) AS x(account_id, amount)
     WHERE x.account_id = v_balance.account_id;
    IF v_balance.normal_side = 'credit' THEN
      v_delta := -v_delta;
    END IF;
    v_version := NULL;
    BEGIN
      UPDATE finance.account_balances b
         SET posted_minor = b.posted_minor + v_delta,
             version = b.version + 1,
             updated_at = pg_catalog.now()
       WHERE b.tenant_id = p_tenant_id AND b.account_id = v_balance.account_id
         AND b.version = v_balance.version
      RETURNING b.version INTO v_version;
    EXCEPTION WHEN check_violation THEN
      -- Only the no-negative limit is "insufficient"; any other check (the
      -- version guard) stays what it is (task 17 review N3).
      GET STACKED DIAGNOSTICS v_constraint = CONSTRAINT_NAME;
      IF v_constraint = 'account_balances_not_negative' THEN
        RAISE EXCEPTION 'finance.balance_insufficient: the posting would take an account below zero'
          USING ERRCODE = 'check_violation';
      END IF;
      RAISE;
    END;
    IF v_version IS NULL THEN
      RAISE EXCEPTION 'finance.balance_version_conflict: the balance changed; retry'
        USING ERRCODE = 'serialization_failure';
    END IF;
    v_versions := v_versions || pg_catalog.jsonb_build_object(v_balance.account_id::text, v_version);
  END LOOP;

  INSERT INTO finance.journal_lines (tenant_id, entry_id, line_no, account_id, currency,
                                     amount_minor, account_version, memo_code)
  SELECT p_tenant_id, v_id, x.ord::integer, x.account_id, x.currency, x.amount,
         (v_versions ->> x.account_id::text)::bigint, x.memo
    FROM unnest(v_accounts, v_currencies, v_amounts, v_memos)
         WITH ORDINALITY AS x(account_id, currency, amount, memo, ord);

  PERFORM finance.write_ledger_audit(
    p_tenant_id,
    CASE WHEN p_reverses_entry_id IS NULL THEN 'finance.journal_entry.posted'
         ELSE 'finance.journal_entry.reversed' END,
    -- The reason of a reversal; a posting has none (its kind is on the entry).
    p_reason_code,
    'finance.journal_entry', v_id, p_correlation_id);
  RETURN QUERY SELECT v_id, false;
END
$fn$;
COMMENT ON FUNCTION finance.write_journal_entry(uuid, text, date, text, text, text, text, text, uuid, uuid, uuid[], text[], bigint[], text[], uuid) IS
  'Writes one journal entry (posting or reversal): replay, checks, balances, lines, audit (D6).';

-- Posts one balanced entry. Amounts are bigint minor units (D5): a value
-- with a fraction does not even reach the function.
CREATE FUNCTION finance.post_journal_entry(
  p_tenant_id uuid,
  p_idempotency_key text,
  p_effective_on date,
  p_kind text,
  p_description text,
  p_source_module text,
  p_source_type text,
  p_source_id uuid,
  p_line_accounts uuid[],
  p_line_currencies text[],
  p_line_amounts bigint[],
  p_line_memo_codes text[],
  p_correlation_id uuid
) RETURNS TABLE (entry_id uuid, replayed boolean)
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF p_kind IS NULL OR p_kind = 'reversal' THEN
    RAISE EXCEPTION 'finance.kind_invalid: reversals go through finance.reverse_journal_entry()'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  RETURN QUERY SELECT w.entry_id, w.replayed
    FROM finance.write_journal_entry(p_tenant_id, p_idempotency_key, p_effective_on, p_kind,
                                     p_description, NULL, p_source_module, p_source_type,
                                     p_source_id, NULL, p_line_accounts, p_line_currencies,
                                     p_line_amounts, p_line_memo_codes, p_correlation_id) w;
END
$fn$;
COMMENT ON FUNCTION finance.post_journal_entry(uuid, text, date, text, text, text, text, uuid, uuid[], text[], bigint[], text[], uuid) IS
  'Posts one journal entry, balanced per currency, idempotent on (tenant, key) (D6, FINF-04).';

-- Reverses one entry: every line negated, dated in an open period, with a
-- reason code. The original is never changed (D8).
CREATE FUNCTION finance.reverse_journal_entry(
  p_tenant_id uuid,
  p_entry_id uuid,
  p_idempotency_key text,
  p_effective_on date,
  p_reason_code text,
  p_correlation_id uuid
) RETURNS TABLE (entry_id uuid, replayed boolean)
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF p_entry_id IS NULL THEN
    RAISE EXCEPTION 'finance.entry_not_found: no such entry in this book'
      USING ERRCODE = 'no_data_found';
  END IF;
  IF p_reason_code IS NULL OR p_reason_code !~ '^[a-z0-9][a-z0-9_.:-]{0,63}$' THEN
    RAISE EXCEPTION 'finance.reason_invalid: a reversal needs a reason code'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  RETURN QUERY SELECT w.entry_id, w.replayed
    FROM finance.write_journal_entry(p_tenant_id, p_idempotency_key, p_effective_on, 'reversal',
                                     NULL, p_reason_code, NULL, NULL, NULL, p_entry_id,
                                     NULL, NULL, NULL, NULL, p_correlation_id) w;
END
$fn$;
COMMENT ON FUNCTION finance.reverse_journal_entry(uuid, uuid, text, date, text, uuid) IS
  'Reverses one journal entry with a new entry of negated lines; never an edit (D6, D8).';

-- ---------------------------------------------------------------------------
-- Privileges and ownership
-- ---------------------------------------------------------------------------

-- Privileges first: the ACL moves with the ownership. The helpers and the
-- shared writer run only as the owner, from the functions below.
REVOKE ALL ON FUNCTION finance.ledger_actor() FROM PUBLIC;
REVOKE ALL ON FUNCTION finance.require_book_in_scope(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION finance.lock_book_periods(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION finance.write_ledger_audit(uuid, text, text, text, uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION finance.open_ledger_account(uuid, text, text, text, text, text, text, uuid, boolean, uuid)
  FROM PUBLIC;
REVOKE ALL ON FUNCTION finance.open_accounting_period(uuid, date, date, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION finance.set_accounting_period_status(uuid, uuid, text, text, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION finance.write_journal_entry(uuid, text, date, text, text, text, text, text, uuid, uuid, uuid[], text[], bigint[], text[], uuid)
  FROM PUBLIC;
REVOKE ALL ON FUNCTION finance.post_journal_entry(uuid, text, date, text, text, text, text, uuid, uuid[], text[], bigint[], text[], uuid)
  FROM PUBLIC;
REVOKE ALL ON FUNCTION finance.reverse_journal_entry(uuid, uuid, text, date, text, uuid) FROM PUBLIC;

-- The API (finance routes) and the worker (posting jobs, such as a payment
-- webhook in task 31) call the write functions in their own tenant scope.
GRANT EXECUTE ON FUNCTION
  finance.open_ledger_account(uuid, text, text, text, text, text, text, uuid, boolean, uuid),
  finance.open_accounting_period(uuid, date, date, uuid),
  finance.set_accounting_period_status(uuid, uuid, text, text, uuid),
  finance.post_journal_entry(uuid, text, date, text, text, text, text, uuid, uuid[], text[], bigint[], text[], uuid),
  finance.reverse_journal_entry(uuid, uuid, text, date, text, uuid)
  TO app_api, app_worker;

GRANT CREATE ON SCHEMA finance TO fn_finance_ledger;
ALTER FUNCTION finance.ledger_actor() OWNER TO fn_finance_ledger;
ALTER FUNCTION finance.require_book_in_scope(uuid) OWNER TO fn_finance_ledger;
ALTER FUNCTION finance.lock_book_periods(uuid) OWNER TO fn_finance_ledger;
ALTER FUNCTION finance.write_ledger_audit(uuid, text, text, text, uuid, uuid) OWNER TO fn_finance_ledger;
ALTER FUNCTION finance.open_ledger_account(uuid, text, text, text, text, text, text, uuid, boolean, uuid)
  OWNER TO fn_finance_ledger;
ALTER FUNCTION finance.open_accounting_period(uuid, date, date, uuid) OWNER TO fn_finance_ledger;
ALTER FUNCTION finance.set_accounting_period_status(uuid, uuid, text, text, uuid)
  OWNER TO fn_finance_ledger;
ALTER FUNCTION finance.write_journal_entry(uuid, text, date, text, text, text, text, text, uuid, uuid, uuid[], text[], bigint[], text[], uuid)
  OWNER TO fn_finance_ledger;
ALTER FUNCTION finance.post_journal_entry(uuid, text, date, text, text, text, text, uuid, uuid[], text[], bigint[], text[], uuid)
  OWNER TO fn_finance_ledger;
ALTER FUNCTION finance.reverse_journal_entry(uuid, uuid, text, date, text, uuid)
  OWNER TO fn_finance_ledger;
REVOKE CREATE ON SCHEMA finance FROM fn_finance_ledger;
