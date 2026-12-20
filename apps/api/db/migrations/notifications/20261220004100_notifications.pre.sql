-- The notifications module (data model 2.15; database design D2, D3, D9,
-- D10, D13, D14; CMS-AWARD-05; Milestone 1 task 7).
--
-- notifications.templates          kind G: one row per message type (code,
--                                  channel, topic, whether it is mandatory).
-- notifications.template_versions  kind G: versioned template content. The
--                                  content lives in reviewed code
--                                  (modules/notifications/templates); the row
--                                  pins its SHA-256, so a changed text needs a
--                                  new version (decision log 2026-12-20).
-- notifications.preferences        kind Pn: a person's opt-outs per channel and
--                                  topic; mandatory messages ignore them.
-- notifications.deliveries         kind T, partitioned monthly by UUIDv7 id
--                                  (D10): one row per message and recipient.
--                                  IDs and codes only: no address, name or
--                                  body; the message is rendered at send time
--                                  and the address read and decrypted then.
-- notifications.delivery_keys      kind T, not partitioned, so the
--                                  exactly-once key holds across month
--                                  boundaries (D10); purged after 30 days.
--
-- Only the worker (app_worker) plans and sends deliveries, in a transaction
-- scoped to the job's tenant. No app role writes templates: reviewed
-- migrations add them (the table owner). Every name is qualified; no
-- search_path change (the delivery-key purge, a definer function with its
-- own search_path, is in the next file).

CREATE SCHEMA notifications;
COMMENT ON SCHEMA notifications IS 'Notification templates, preferences and deliveries (module notifications, D9).';

-- ---------------------------------------------------------------------------
-- Templates and versions (kind G)
-- ---------------------------------------------------------------------------

CREATE TABLE notifications.templates (
  id uuid PRIMARY KEY DEFAULT app.uuidv7(),
  code text NOT NULL
    CONSTRAINT templates_code_unique UNIQUE
    CONSTRAINT templates_code_format CHECK (code ~ '^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*){1,3}$'),
  channel text NOT NULL CONSTRAINT templates_channel_known CHECK (channel IN ('email')),
  -- The preference topic a person may switch off (data model 2.15).
  topic text NOT NULL CONSTRAINT templates_topic_format CHECK (topic ~ '^[a-z][a-z0-9_]{0,63}$'),
  -- Security and account messages are sent whatever the preferences say.
  mandatory boolean NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
COMMENT ON TABLE notifications.templates IS
  'Message types (data model 2.15). Written only by reviewed migrations.';
COMMENT ON COLUMN notifications.templates.id IS 'class=internal';
COMMENT ON COLUMN notifications.templates.code IS 'class=internal';
COMMENT ON COLUMN notifications.templates.channel IS 'class=internal';
COMMENT ON COLUMN notifications.templates.topic IS 'class=internal';
COMMENT ON COLUMN notifications.templates.mandatory IS 'class=internal';
COMMENT ON COLUMN notifications.templates.created_at IS 'class=internal';

CREATE TABLE notifications.template_versions (
  id uuid PRIMARY KEY DEFAULT app.uuidv7(),
  template_id uuid NOT NULL REFERENCES notifications.templates (id),
  -- Squawk: a small version counter, not a key.
  -- squawk-ignore prefer-bigint-over-int
  version_no integer NOT NULL CONSTRAINT template_versions_version_positive CHECK (version_no >= 1),
  locale text NOT NULL CONSTRAINT template_versions_locale_format CHECK (locale ~ '^[a-z]{2}(-[A-Z]{2})?$'),
  -- SHA-256 of the reviewed content in code (subject and text, canonical
  -- JSON); the sender refuses a version whose code no longer matches.
  body_sha256 bytea NOT NULL
    CONSTRAINT template_versions_hash_size CHECK (pg_catalog.length(body_sha256) = 32),
  status text NOT NULL CONSTRAINT template_versions_status_known
    CHECK (status IN ('active', 'retired')),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT template_versions_unique UNIQUE (template_id, locale, version_no)
);
-- One active version per template and locale: the one new deliveries use.
CREATE UNIQUE INDEX template_versions_one_active
  ON notifications.template_versions (template_id, locale) WHERE status = 'active';
COMMENT ON TABLE notifications.template_versions IS
  'Template versions (data model 2.15). The content is in reviewed code; body_sha256 pins it.';
COMMENT ON COLUMN notifications.template_versions.id IS 'class=internal';
COMMENT ON COLUMN notifications.template_versions.template_id IS 'class=internal';
COMMENT ON COLUMN notifications.template_versions.version_no IS 'class=internal';
COMMENT ON COLUMN notifications.template_versions.locale IS 'class=internal';
COMMENT ON COLUMN notifications.template_versions.body_sha256 IS 'class=internal';
COMMENT ON COLUMN notifications.template_versions.status IS 'class=internal';
COMMENT ON COLUMN notifications.template_versions.created_at IS 'class=internal';

-- ---------------------------------------------------------------------------
-- Preferences (kind Pn, self-scoped)
-- ---------------------------------------------------------------------------

CREATE TABLE notifications.preferences (
  -- Loose reference to core.persons (no foreign key across schemas, D9).
  person_id uuid NOT NULL,
  channel text NOT NULL CONSTRAINT preferences_channel_known CHECK (channel IN ('email', 'in_app', 'sms')),
  topic text NOT NULL CONSTRAINT preferences_topic_format CHECK (topic ~ '^[a-z][a-z0-9_]{0,63}$'),
  enabled boolean NOT NULL,
  -- Squawk: row_version is the D8 optimistic-lock counter, not a key.
  -- squawk-ignore prefer-bigint-over-int
  row_version integer NOT NULL DEFAULT 1 CONSTRAINT preferences_row_version_positive CHECK (row_version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (person_id, channel, topic)
);
COMMENT ON TABLE notifications.preferences IS
  'A person''s notification opt-outs per channel and topic (data model 2.15). Mandatory messages ignore them.';
COMMENT ON COLUMN notifications.preferences.person_id IS 'class=internal';
COMMENT ON COLUMN notifications.preferences.channel IS 'class=internal';
COMMENT ON COLUMN notifications.preferences.topic IS 'class=internal';
COMMENT ON COLUMN notifications.preferences.enabled IS 'class=internal';
COMMENT ON COLUMN notifications.preferences.row_version IS 'class=internal';
COMMENT ON COLUMN notifications.preferences.created_at IS 'class=internal';
COMMENT ON COLUMN notifications.preferences.updated_at IS 'class=internal';

-- ---------------------------------------------------------------------------
-- Deliveries (kind T, partitioned monthly) and delivery keys (kind T)
-- ---------------------------------------------------------------------------

CREATE TABLE notifications.deliveries (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT app.uuidv7(),
  template_version_id uuid NOT NULL REFERENCES notifications.template_versions (id),
  channel text NOT NULL CONSTRAINT deliveries_channel_known CHECK (channel IN ('email')),
  -- What the message is about, for example core.role_grant and the grant id
  -- (loose; IDs and codes only).
  subject_type text NOT NULL CONSTRAINT deliveries_subject_type_format
    CHECK (subject_type ~ '^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*){1,3}$'),
  subject_id uuid NOT NULL,
  -- The recipient person (loose reference to core.persons). NULL only when
  -- the recipient is not a person yet and the source module gives the
  -- address at send time (an invitation; decision log 2026-12-20).
  person_id uuid,
  status text NOT NULL DEFAULT 'pending' CONSTRAINT deliveries_status_known
    CHECK (status IN ('pending', 'sending', 'sent', 'failed', 'rejected', 'skipped')),
  -- The EmailSender that took the last attempt (ses or local-sink).
  provider_code text CONSTRAINT deliveries_provider_known CHECK (provider_code IN ('ses', 'local-sink')),
  -- The provider's message id once accepted (an id, never content).
  provider_ref text CONSTRAINT deliveries_provider_ref_format
    CHECK (provider_ref ~ '^[A-Za-z0-9_.:@+/=<>-]{1,255}$'),
  -- Squawk: a small attempt counter, not a key.
  -- squawk-ignore prefer-bigint-over-int
  attempts integer NOT NULL DEFAULT 0 CONSTRAINT deliveries_attempts_range CHECK (attempts BETWEEN 0 AND 1000),
  last_error_code text CONSTRAINT deliveries_error_code_format
    CHECK (last_error_code ~ '^[a-z][a-z0-9_]*(\.[a-z0-9_]+){1,3}$'),
  -- While a send is in progress: another attempt may take over only after
  -- this time (a crashed worker), never before.
  lease_expires_at timestamptz,
  sent_at timestamptz,
  -- Squawk: row_version is the D8 optimistic-lock counter, not a key.
  -- squawk-ignore prefer-bigint-over-int
  row_version integer NOT NULL DEFAULT 1 CONSTRAINT deliveries_row_version_positive CHECK (row_version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  CONSTRAINT deliveries_sent_fields CHECK ((status = 'sent') = (sent_at IS NOT NULL)),
  CONSTRAINT deliveries_lease_while_sending CHECK ((status = 'sending') = (lease_expires_at IS NOT NULL))
) PARTITION BY RANGE (id);
COMMENT ON TABLE notifications.deliveries IS
  'One message to one recipient (data model 2.15). IDs and codes only: rendered and addressed at send time.';
COMMENT ON COLUMN notifications.deliveries.tenant_id IS 'class=internal';
COMMENT ON COLUMN notifications.deliveries.id IS 'class=internal';
COMMENT ON COLUMN notifications.deliveries.template_version_id IS 'class=internal';
COMMENT ON COLUMN notifications.deliveries.channel IS 'class=internal';
COMMENT ON COLUMN notifications.deliveries.subject_type IS 'class=internal';
COMMENT ON COLUMN notifications.deliveries.subject_id IS 'class=internal';
COMMENT ON COLUMN notifications.deliveries.person_id IS 'class=internal';
COMMENT ON COLUMN notifications.deliveries.status IS 'class=internal';
COMMENT ON COLUMN notifications.deliveries.provider_code IS 'class=internal';
COMMENT ON COLUMN notifications.deliveries.provider_ref IS 'class=internal';
COMMENT ON COLUMN notifications.deliveries.attempts IS 'class=internal';
COMMENT ON COLUMN notifications.deliveries.last_error_code IS 'class=internal';
COMMENT ON COLUMN notifications.deliveries.lease_expires_at IS 'class=internal';
COMMENT ON COLUMN notifications.deliveries.sent_at IS 'class=internal';
COMMENT ON COLUMN notifications.deliveries.row_version IS 'class=internal';
COMMENT ON COLUMN notifications.deliveries.created_at IS 'class=internal';
COMMENT ON COLUMN notifications.deliveries.updated_at IS 'class=internal';

CREATE TABLE notifications.delivery_keys (
  tenant_id uuid NOT NULL,
  -- `<template code>:<subject type>:<subject id>:<recipient>`: IDs and codes only.
  idempotency_key text NOT NULL
    CONSTRAINT delivery_keys_key_format CHECK (idempotency_key ~ '^[a-z0-9_.:-]{1,255}$'),
  -- Loose: deliveries is partitioned, so no foreign key into it (D10).
  delivery_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, idempotency_key)
);
COMMENT ON TABLE notifications.delivery_keys IS
  'Exactly-once keys of deliveries (CMS-AWARD-05); not partitioned, purged after 30 days.';
COMMENT ON COLUMN notifications.delivery_keys.tenant_id IS 'class=internal';
COMMENT ON COLUMN notifications.delivery_keys.idempotency_key IS 'class=internal';
COMMENT ON COLUMN notifications.delivery_keys.delivery_id IS 'class=internal';
COMMENT ON COLUMN notifications.delivery_keys.created_at IS 'class=internal';

-- ---------------------------------------------------------------------------
-- Delivery status rules
-- ---------------------------------------------------------------------------

-- A delivery starts pending (or skipped, when the person switched the topic
-- off) with no attempt, and moves only along these steps:
--   pending  -> sending | skipped
--   sending  -> sent | failed | rejected, or sending again once its lease ran out
--   failed   -> sending | rejected
-- sent, rejected and skipped are final. The worker is the only writer; the
-- trigger holds the rule for any writer.
CREATE FUNCTION notifications.check_delivery_change() RETURNS trigger
  LANGUAGE plpgsql
AS $fn$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status NOT IN ('pending', 'skipped') OR NEW.attempts <> 0
       OR NEW.provider_ref IS NOT NULL OR NEW.sent_at IS NOT NULL THEN
      RAISE EXCEPTION 'notifications.delivery_start: a delivery starts pending or skipped'
        USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.template_version_id IS DISTINCT FROM OLD.template_version_id
     OR NEW.channel IS DISTINCT FROM OLD.channel
     OR NEW.subject_type IS DISTINCT FROM OLD.subject_type
     OR NEW.subject_id IS DISTINCT FROM OLD.subject_id
     OR NEW.person_id IS DISTINCT FROM OLD.person_id
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'notifications.delivery_fixed: what and to whom never change'
      USING ERRCODE = '23514';
  END IF;
  IF OLD.status IN ('sent', 'rejected', 'skipped') THEN
    RAISE EXCEPTION 'notifications.delivery_final: a % delivery never changes', OLD.status
      USING ERRCODE = '23514';
  END IF;
  IF NEW.status = OLD.status AND NEW.status <> 'sending' THEN
    RETURN NEW;
  END IF;
  IF NOT (
       (OLD.status = 'pending' AND NEW.status IN ('sending', 'skipped'))
    OR (OLD.status = 'sending' AND NEW.status IN ('sent', 'failed', 'rejected'))
    OR (OLD.status = 'sending' AND NEW.status = 'sending'
        AND OLD.lease_expires_at < pg_catalog.now())
    OR (OLD.status = 'failed' AND NEW.status IN ('sending', 'rejected'))
  ) THEN
    RAISE EXCEPTION 'notifications.delivery_transition: % -> % is not allowed', OLD.status, NEW.status
      USING ERRCODE = '23514';
  END IF;
  IF NEW.status = 'sending' AND NEW.attempts <> OLD.attempts + 1 THEN
    RAISE EXCEPTION 'notifications.delivery_attempts: each send attempt counts once'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION notifications.check_delivery_change() IS
  'BEFORE INSERT OR UPDATE trigger: the delivery status steps (data model 2.15).';
REVOKE ALL ON FUNCTION notifications.check_delivery_change() FROM PUBLIC;

CREATE TRIGGER check_delivery_change BEFORE INSERT OR UPDATE ON notifications.deliveries
  FOR EACH ROW EXECUTE FUNCTION notifications.check_delivery_change();
CREATE TRIGGER keep_tenant_key BEFORE UPDATE ON notifications.deliveries
  FOR EACH ROW EXECUTE FUNCTION app.refuse_tenant_key_change();

-- ---------------------------------------------------------------------------
-- Row-level security
-- ---------------------------------------------------------------------------

-- Preferences: the person themself (self scope, D4); the worker in a job's
-- tenant scope for persons linked to that tenant (D14, Pn kind).
ALTER TABLE notifications.preferences ENABLE ROW LEVEL SECURITY;
ALTER TABLE notifications.preferences FORCE ROW LEVEL SECURITY;
CREATE POLICY preferences_self_select ON notifications.preferences FOR SELECT TO app_api
  USING (person_id = (SELECT app.person_id()));
CREATE POLICY preferences_self_insert ON notifications.preferences FOR INSERT TO app_api
  WITH CHECK (person_id = (SELECT app.person_id()));
CREATE POLICY preferences_self_update ON notifications.preferences FOR UPDATE TO app_api
  USING (person_id = (SELECT app.person_id()))
  WITH CHECK (person_id = (SELECT app.person_id()));
CREATE POLICY preferences_worker_select ON notifications.preferences FOR SELECT TO app_worker
  USING (person_id IN (SELECT l.person_id FROM core.person_tenant_links l
                        WHERE l.tenant_id = ANY ((SELECT app.tenant_ids())::uuid[])
                          AND l.valid_from <= now()
                          AND (l.valid_to IS NULL OR l.valid_to > now())));

-- Deliveries and keys: the worker inside the job's tenant only (D3, D17).
ALTER TABLE notifications.deliveries ENABLE ROW LEVEL SECURITY;
ALTER TABLE notifications.deliveries FORCE ROW LEVEL SECURITY;
CREATE POLICY deliveries_worker_select ON notifications.deliveries FOR SELECT TO app_worker
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY deliveries_worker_insert ON notifications.deliveries FOR INSERT TO app_worker
  WITH CHECK (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY deliveries_worker_update ON notifications.deliveries FOR UPDATE TO app_worker
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]))
  WITH CHECK (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));

ALTER TABLE notifications.delivery_keys ENABLE ROW LEVEL SECURITY;
ALTER TABLE notifications.delivery_keys FORCE ROW LEVEL SECURITY;
CREATE POLICY delivery_keys_worker_select ON notifications.delivery_keys FOR SELECT TO app_worker
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY delivery_keys_worker_insert ON notifications.delivery_keys FOR INSERT TO app_worker
  WITH CHECK (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
-- The retention purge sees and deletes only keys past their 30 days.
CREATE POLICY delivery_keys_purge_select ON notifications.delivery_keys FOR SELECT
  TO fn_notifications_retention
  USING (created_at < now() - interval '30 days');
CREATE POLICY delivery_keys_purge_delete ON notifications.delivery_keys FOR DELETE
  TO fn_notifications_retention
  USING (created_at < now() - interval '30 days');

-- ---------------------------------------------------------------------------
-- Grants (they must match apps/api/src/platform/db/checks/rls-manifest.ts)
-- ---------------------------------------------------------------------------

-- migration-safety: allow GRANT -- reason: exact grants of the manifest entries: worker-only deliveries and keys, self-scoped preferences, the purge owner's read and delete of keys (D3)
GRANT USAGE ON SCHEMA notifications TO app_api, app_worker, fn_notifications_retention;

GRANT SELECT ON notifications.templates, notifications.template_versions TO app_worker;

GRANT SELECT ON notifications.preferences TO app_api, app_worker;
GRANT INSERT (person_id, channel, topic, enabled) ON notifications.preferences TO app_api;
GRANT UPDATE (enabled, row_version, updated_at) ON notifications.preferences TO app_api;

-- Insert without attempts, provider fields, lease and times: they start at
-- their defaults (the trigger checks it too). Update per column, never the
-- keys or what the message is about.
GRANT SELECT ON notifications.deliveries TO app_worker;
GRANT INSERT (tenant_id, id, template_version_id, channel, subject_type, subject_id, person_id,
              status, last_error_code)
  ON notifications.deliveries TO app_worker;
GRANT UPDATE (status, provider_code, provider_ref, attempts, last_error_code, lease_expires_at,
              sent_at, row_version, updated_at)
  ON notifications.deliveries TO app_worker;

GRANT SELECT ON notifications.delivery_keys TO app_worker;
GRANT INSERT (tenant_id, idempotency_key, delivery_id) ON notifications.delivery_keys TO app_worker;
GRANT SELECT, DELETE ON notifications.delivery_keys TO fn_notifications_retention;

-- ---------------------------------------------------------------------------
-- Partitions (D10): monthly by UUIDv7 id with pg_partman, 4 months ahead
-- ---------------------------------------------------------------------------

-- No default partition: an id outside every partition makes the insert fail
-- loudly; the partitions-ahead check alerts long before (D10). Children get
-- no privileges (pg_partman inherit_privileges is false by default, D3). No
-- pg_partman retention yet: the 13-month drop waits for the legal-hold check
-- (D10 drop rule 2; privacy retention jobs come later).
SELECT partman.create_parent(
  p_parent_table := 'notifications.deliveries',
  p_control := 'id',
  p_interval := '1 month',
  p_premake := 4,
  p_default_table := false,
  p_time_encoder := 'partman.uuid7_time_encoder',
  p_time_decoder := 'partman.uuid7_time_decoder'
);

-- Keeps the delivery partitions ahead. Run as the table owner by db:maintain
-- (pg_cron in AWS, Milestone 1 task 10). Not executable by app roles.
CREATE FUNCTION notifications.maintain_partitions() RETURNS void
  LANGUAGE plpgsql
AS $fn$
BEGIN
  PERFORM partman.run_maintenance(p_parent_table := 'notifications.deliveries');
END
$fn$;
REVOKE ALL ON FUNCTION notifications.maintain_partitions() FROM PUBLIC;

-- ---------------------------------------------------------------------------
-- The first template (Milestone 1 task 7): a role was added to a person's
-- account. Mandatory: an account-security notice (the content is in
-- modules/notifications/templates/domain/email-templates.ts).
-- ---------------------------------------------------------------------------

INSERT INTO notifications.templates (id, code, channel, topic, mandatory)
VALUES ('8356ef40-25e8-4268-b998-dfa821389c67', 'identity.role_granted', 'email',
        'account_security', true);
INSERT INTO notifications.template_versions (id, template_id, version_no, locale, body_sha256,
                                             status)
VALUES ('29c2a75e-5f0c-43e7-94b7-4f9b80821885', '8356ef40-25e8-4268-b998-dfa821389c67', 1, 'en',
        '\x22a2e2bded1d1ab693cc937724a3a178fbb9f9a24cd1ab6e97ce744ad9502fbf'::bytea, 'active');
