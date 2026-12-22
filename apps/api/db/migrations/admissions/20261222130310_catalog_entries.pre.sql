-- Catalog entries and the widening of the shared admissions timeline
-- (Milestone 1 task 22; CMS-ADM-01, HEF-03, REG-02; data model 2.6, 2.18;
-- database design D3, D8, D9, D13). The rules and readers are in
-- 20261222130300; the schema, idempotency keys and timeline come from task 23.
--
-- A catalog entry (kind T) belongs to the tenant that markets it; franchise
-- staff write it in their own scope (TEN-01). program_version_id and
-- intake_id are loose references (curriculum and sis, D9), checked by the
-- API, which takes the program version from the intake, never from the
-- caller. The entry also names the market (country and delivery mode) the
-- enrollment gate checked, and at publication the authorization the gate
-- returned: the public catalog shows recognition text only while the gate
-- still allows the sale under that same authorization (HEF-03). An entry
-- carries no text of its own: its title is the HQ-approved program name, so
-- a tenant publishes no claim of its own (Decisions 18, OPS-10).
--
-- Squawk: row versions are small bounded integers, not keys.
-- squawk-ignore-file prefer-bigint-over-int, prefer-bigint-over-smallint
--
-- migration-safety: allow GRANT, OWNER_TO -- reason: exact grants of the RLS manifest entries (app_api writes the declared columns in its tenant scope; fn_admissions_catalog reads published entries; fn_admissions_history inserts catalog timeline rows) and the hand-over of the timeline trigger to fn_admissions_history (D3, D8)

-- ---------------------------------------------------------------------------
-- status_history: one shared timeline for the module (task 23's table)
-- ---------------------------------------------------------------------------

-- Task 23 created admissions.status_history for leads. Catalog entries use
-- the same table (decision log 2026-12-22, one timeline per module, data
-- model 2.18), widened here: a nullable reason code (a withdrawal names
-- one) and correlation id, catalog entries as an entity type and every
-- actor type of the module timelines. The new checks are added NOT VALID;
-- 20261222130320 (post-deploy) drops task 23's narrower checks and
-- validates these. Pre-deploy files only add (D20; the migration safety
-- check refuses a DROP there), so between the two phases only lead rows
-- are accepted: catalog entry writes fail closed (the transaction rolls
-- back) until the post-deploy phase runs, right after the deploy (the
-- catalog routes are new in this release; leads, which since this release
-- name a published entry, wait for the first one). Append-only triggers
-- and RLS stay as task 23 set them.
ALTER TABLE admissions.status_history
  ADD COLUMN reason_code text
    CONSTRAINT status_history_reason_code_format CHECK (reason_code ~ '^[a-z0-9][a-z0-9_.:-]{0,63}$'),
  ADD COLUMN correlation_id uuid;
COMMENT ON COLUMN admissions.status_history.reason_code IS 'class=internal';
COMMENT ON COLUMN admissions.status_history.correlation_id IS 'class=internal';
ALTER TABLE admissions.status_history
  ADD CONSTRAINT status_history_entity_type_allowed
    CHECK (entity_type IN ('admissions.lead', 'admissions.catalog_entry')) NOT VALID;
ALTER TABLE admissions.status_history
  ADD CONSTRAINT status_history_actor_type_allowed
    CHECK (actor_type IN ('person', 'service', 'agent', 'system')) NOT VALID;

-- Each owner writes only its own entity's rows, whatever the wider table
-- checks allow (review of task 22): task 23's lead status trigger keeps to
-- lead rows by a person or the system. The policy changes its condition
-- only; no function changes.
ALTER POLICY dedupe_insert ON admissions.status_history
  WITH CHECK (entity_type = 'admissions.lead' AND actor_type IN ('person', 'system'));
COMMENT ON TABLE admissions.status_history IS
  'Append-only status timeline of admissions entities (D8, D9): lead rows by the lead status trigger, catalog entry rows by the catalog status trigger.';

-- Only the catalog status trigger (owner fn_admissions_history) inserts
-- catalog rows, with the caller as the actor (append-only history that
-- matters, AGENTS.md section 4).
CREATE POLICY catalog_history_insert ON admissions.status_history FOR INSERT
  TO fn_admissions_history
  WITH CHECK (entity_type = 'admissions.catalog_entry'
              AND actor_type = 'person' AND actor_id = (SELECT app.person_id()));

-- ---------------------------------------------------------------------------
-- catalog_entries (kind T): what a tenant markets (CMS-ADM-01)
-- ---------------------------------------------------------------------------

CREATE TABLE admissions.catalog_entries (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT app.uuidv7(),
  -- Loose references (D9): the intake (sis) and its program version
  -- (curriculum), copied from the intake by the API.
  program_version_id uuid NOT NULL,
  intake_id uuid NOT NULL,
  -- The market the gate checked (REG-01, REG-02): the country students are
  -- recruited in and the delivery mode.
  country_code text NOT NULL CONSTRAINT catalog_entries_country_format
    CHECK (country_code ~ '^[A-Z]{2}$'),
  delivery_mode text NOT NULL CONSTRAINT catalog_entries_mode_known
    CHECK (delivery_mode IN ('online', 'support_centre', 'hybrid')),
  -- The publication window (instants, D7).
  published_from timestamptz NOT NULL CONSTRAINT catalog_entries_from_range CHECK (
    pg_catalog.isfinite(published_from)
    AND published_from BETWEEN '2000-01-01T00:00:00Z' AND '2200-01-01T00:00:00Z'),
  published_to timestamptz CONSTRAINT catalog_entries_to_range CHECK (
    pg_catalog.isfinite(published_to)
    AND published_to BETWEEN '2000-01-01T00:00:00Z' AND '2200-01-01T00:00:00Z'),
  status text NOT NULL DEFAULT 'draft' CONSTRAINT catalog_entries_status_known
    CHECK (status IN ('draft', 'published', 'withdrawn')),
  -- Loose reference to compliance.program_authorizations (D9): the
  -- authorization the enrollment gate returned at publication (HEF-03).
  program_authorization_id uuid,
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  published_by uuid,
  published_at timestamptz,
  withdrawn_by uuid,
  withdrawn_at timestamptz,
  -- A fixed code (it reaches the timeline and the audit log, SEC-07).
  withdrawal_reason_code text CONSTRAINT catalog_entries_withdrawal_reason_known
    CHECK (withdrawal_reason_code IN ('replaced', 'intake_closed', 'no_longer_offered',
                                      'error', 'other')),
  row_version integer NOT NULL DEFAULT 1
    CONSTRAINT catalog_entries_row_version_positive CHECK (row_version > 0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  CONSTRAINT catalog_entries_window_order
    CHECK (published_to IS NULL OR published_to > published_from),
  CONSTRAINT catalog_entries_status_fields CHECK (
    (status = 'draft' AND published_at IS NULL AND withdrawn_at IS NULL)
    OR (status = 'published' AND published_at IS NOT NULL AND withdrawn_at IS NULL)
    OR (status = 'withdrawn' AND withdrawn_at IS NOT NULL)),
  -- A publication names who, when and under which authorization.
  CONSTRAINT catalog_entries_publication_record CHECK (
    (published_by IS NULL) = (published_at IS NULL)
    AND (published_at IS NULL) = (program_authorization_id IS NULL)),
  CONSTRAINT catalog_entries_withdrawal_record CHECK (
    (withdrawn_by IS NULL) = (withdrawn_at IS NULL)
    AND (withdrawn_at IS NULL) = (withdrawal_reason_code IS NULL))
);
COMMENT ON TABLE admissions.catalog_entries IS
  'What a tenant markets: an intake of a program version for a market, with its publication window (CMS-ADM-01).';
COMMENT ON COLUMN admissions.catalog_entries.tenant_id IS 'class=public';
COMMENT ON COLUMN admissions.catalog_entries.id IS 'class=public';
COMMENT ON COLUMN admissions.catalog_entries.program_version_id IS 'class=public';
COMMENT ON COLUMN admissions.catalog_entries.intake_id IS 'class=public';
COMMENT ON COLUMN admissions.catalog_entries.country_code IS 'class=public';
COMMENT ON COLUMN admissions.catalog_entries.delivery_mode IS 'class=public';
COMMENT ON COLUMN admissions.catalog_entries.published_from IS 'class=public';
COMMENT ON COLUMN admissions.catalog_entries.published_to IS 'class=public';
COMMENT ON COLUMN admissions.catalog_entries.status IS 'class=internal';
COMMENT ON COLUMN admissions.catalog_entries.program_authorization_id IS 'class=internal';
COMMENT ON COLUMN admissions.catalog_entries.created_by IS 'class=internal';
COMMENT ON COLUMN admissions.catalog_entries.created_at IS 'class=internal';
COMMENT ON COLUMN admissions.catalog_entries.published_by IS 'class=internal';
COMMENT ON COLUMN admissions.catalog_entries.published_at IS 'class=internal';
COMMENT ON COLUMN admissions.catalog_entries.withdrawn_by IS 'class=internal';
COMMENT ON COLUMN admissions.catalog_entries.withdrawn_at IS 'class=internal';
COMMENT ON COLUMN admissions.catalog_entries.withdrawal_reason_code IS 'class=internal';
COMMENT ON COLUMN admissions.catalog_entries.row_version IS 'class=internal';
COMMENT ON COLUMN admissions.catalog_entries.updated_at IS 'class=internal';

-- One live entry per intake and market in a tenant: a replacement is
-- published after the old one is withdrawn.
CREATE UNIQUE INDEX catalog_entries_one_live
  ON admissions.catalog_entries (tenant_id, intake_id, country_code, delivery_mode)
  WHERE status IN ('draft', 'published');

ALTER TABLE admissions.catalog_entries ENABLE ROW LEVEL SECURITY;
ALTER TABLE admissions.catalog_entries FORCE ROW LEVEL SECURITY;

CREATE POLICY catalog_entries_select ON admissions.catalog_entries FOR SELECT TO app_api
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY catalog_entries_insert ON admissions.catalog_entries FOR INSERT TO app_api
  WITH CHECK (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY catalog_entries_update ON admissions.catalog_entries FOR UPDATE TO app_api
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]))
  WITH CHECK (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
-- The public readers' owner sees published rows only (no tenant scope:
-- the public catalog spans every tenant, and only published rows are
-- public).
CREATE POLICY catalog_entries_public_select ON admissions.catalog_entries FOR SELECT
  TO fn_admissions_catalog
  USING (status = 'published');

CREATE TRIGGER keep_tenant_key BEFORE UPDATE ON admissions.catalog_entries
  FOR EACH ROW EXECUTE FUNCTION app.refuse_tenant_key_change();
CREATE TRIGGER check_catalog_entry_change BEFORE INSERT OR UPDATE ON admissions.catalog_entries
  FOR EACH ROW EXECUTE FUNCTION admissions.check_catalog_entry_change();
CREATE TRIGGER record_catalog_entry_status AFTER INSERT ON admissions.catalog_entries
  FOR EACH ROW EXECUTE FUNCTION admissions.record_catalog_entry_status();
CREATE TRIGGER record_catalog_entry_status_change AFTER UPDATE OF status ON admissions.catalog_entries
  FOR EACH ROW WHEN (OLD.status IS DISTINCT FROM NEW.status)
  EXECUTE FUNCTION admissions.record_catalog_entry_status();

-- ---------------------------------------------------------------------------
-- Grants (they must match apps/api/src/platform/db/checks/rls-manifest.ts)
-- ---------------------------------------------------------------------------

GRANT USAGE ON SCHEMA admissions TO fn_admissions_history, fn_admissions_catalog;
GRANT USAGE ON SCHEMA app TO fn_admissions_history;
GRANT EXECUTE ON FUNCTION app.person_id(), app.uuidv7() TO fn_admissions_history;
GRANT INSERT (tenant_id, entity_type, entity_id, from_status, to_status, reason_code, actor_type,
              actor_id, correlation_id)
  ON admissions.status_history TO fn_admissions_history;

GRANT SELECT ON admissions.catalog_entries TO app_api, fn_admissions_catalog;
-- Inserts name the content columns only; the status, actors and times come
-- from the defaults and the guard trigger.
GRANT INSERT (tenant_id, program_version_id, intake_id, country_code, delivery_mode,
              published_from, published_to),
      UPDATE (published_from, published_to, status, program_authorization_id,
              withdrawal_reason_code)
  ON admissions.catalog_entries TO app_api;

-- The timeline trigger runs as fn_admissions_history from now on.
GRANT CREATE ON SCHEMA admissions TO fn_admissions_history;
ALTER FUNCTION admissions.record_catalog_entry_status() OWNER TO fn_admissions_history;
REVOKE CREATE ON SCHEMA admissions FROM fn_admissions_history;
