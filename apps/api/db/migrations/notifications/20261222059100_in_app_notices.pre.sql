-- In-app notifications (Milestone 1 task 59; CMS-AWARD-05; data model 2.15;
-- database design D2, D3, D9, D10, D13; decision log 2026-12-22).
--
-- notifications.in_app_template_versions  kind G: the in-app text of a
--                                         message type, versioned like the
--                                         email text; the content lives in
--                                         reviewed code
--                                         (templates/domain/in-app-templates.ts)
--                                         and the row pins its SHA-256.
-- notifications.in_app_notices            kind Pn, partitioned monthly by
--                                         UUIDv7 id (D10): one notice to one
--                                         person. The worker writes it inside
--                                         the job's tenant; the person reads
--                                         and marks read only their own. It
--                                         holds the template version and
--                                         typed values (IDs, counts, flags,
--                                         catalog names), never a rendered
--                                         text or personal data; the API
--                                         renders it on read.
-- notifications.idempotency_keys          kind T: the keys of the person's own
--                                         notification routes (data model
--                                         2.18; one transaction may not touch
--                                         two module schemas, D9). Self scope
--                                         only: the HQ tenant and the caller.
--
-- Exactly once: an in-app notice is planned through the same
-- notifications.delivery_keys as email (`in_app:<template>:<subject type>:
-- <subject id>:<person>`), so a redelivered event never adds a second
-- notice. The person also sees the status of the email planned for the same
-- event: a self-scoped read of four delivery columns.
--
-- Retention: like deliveries, 13 months; the partition drop waits for the
-- legal-hold check (D10 drop rule 2; Milestone 1 "Left for later").
--
-- migration-safety: allow GRANT -- reason: exact grants of the RLS manifest entries: the worker writes notices in the job's tenant, the person reads and marks read their own, reads their own delivery status and keys, the purge owner sees expired keys only (D3)

-- ---------------------------------------------------------------------------
-- In-app template versions (kind G)
-- ---------------------------------------------------------------------------

CREATE TABLE notifications.in_app_template_versions (
  id uuid PRIMARY KEY DEFAULT app.uuidv7(),
  -- The message type: its topic and mandatory flag are the email's, so one
  -- preference topic covers both channels.
  template_id uuid NOT NULL REFERENCES notifications.templates (id),
  -- Squawk: a small version counter, not a key.
  -- squawk-ignore prefer-bigint-over-int
  version_no integer NOT NULL CONSTRAINT in_app_template_versions_version_positive
    CHECK (version_no >= 1),
  locale text NOT NULL CONSTRAINT in_app_template_versions_locale_format
    CHECK (locale ~ '^[a-z]{2}(-[A-Z]{2})?$'),
  -- SHA-256 of the reviewed content in code (title and text, canonical
  -- JSON); the API refuses to render a version whose code no longer matches.
  body_sha256 bytea NOT NULL
    CONSTRAINT in_app_template_versions_hash_size CHECK (pg_catalog.length(body_sha256) = 32),
  status text NOT NULL CONSTRAINT in_app_template_versions_status_known
    CHECK (status IN ('active', 'retired')),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT in_app_template_versions_unique UNIQUE (template_id, locale, version_no)
);
-- One active version per template and locale: the one new notices use.
CREATE UNIQUE INDEX in_app_template_versions_one_active
  ON notifications.in_app_template_versions (template_id, locale) WHERE status = 'active';
COMMENT ON TABLE notifications.in_app_template_versions IS
  'In-app text versions of a message type (data model 2.15). The content is in reviewed code; body_sha256 pins it.';
COMMENT ON COLUMN notifications.in_app_template_versions.id IS 'class=internal';
COMMENT ON COLUMN notifications.in_app_template_versions.template_id IS 'class=internal';
COMMENT ON COLUMN notifications.in_app_template_versions.version_no IS 'class=internal';
COMMENT ON COLUMN notifications.in_app_template_versions.locale IS 'class=internal';
COMMENT ON COLUMN notifications.in_app_template_versions.body_sha256 IS 'class=internal';
COMMENT ON COLUMN notifications.in_app_template_versions.status IS 'class=internal';
COMMENT ON COLUMN notifications.in_app_template_versions.created_at IS 'class=internal';

-- The in-app texts of the two message types of this release.
INSERT INTO notifications.in_app_template_versions (id, template_id, version_no, locale,
                                                    body_sha256, status)
VALUES ('019b4520-5910-7000-8000-000000000001', '8356ef40-25e8-4268-b998-dfa821389c67', 1, 'en',
        '\x48713e39099f404bfc32fa2eb1ca2d2a4cf0e4e6d7429e0e5032d67f09202315'::bytea, 'active'),
       ('019b4520-5910-7000-8000-000000000002', '81c4cf3d-83b1-41d9-8e6d-6037110bb966', 1, 'en',
        '\xf359abc0294deb1993d9426e2805abbeda03a0afaa1fb98753f1e4a42c3e46c7'::bytea, 'active');

-- ---------------------------------------------------------------------------
-- In-app notices (kind Pn, partitioned monthly)
-- ---------------------------------------------------------------------------

CREATE TABLE notifications.in_app_notices (
  -- The tenant whose event made the notice; the worker writes only inside it.
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT app.uuidv7(),
  -- The recipient (loose reference to core.persons, D9): the only reader.
  person_id uuid NOT NULL,
  template_version_id uuid NOT NULL REFERENCES notifications.in_app_template_versions (id),
  -- What the notice is about (IDs and codes only), for the screen's link.
  subject_type text NOT NULL CONSTRAINT in_app_notices_subject_type_format
    CHECK (subject_type ~ '^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*){1,3}$'),
  subject_id uuid NOT NULL,
  -- The template's typed values (IDs, counts, yes/no, catalog names), checked
  -- against the template in code before the insert; never a rendered text.
  variables jsonb NOT NULL
    CONSTRAINT in_app_notices_variables_object CHECK (jsonb_typeof(variables) = 'object')
    CONSTRAINT in_app_notices_variables_size CHECK (pg_catalog.pg_column_size(variables) <= 2048),
  -- The email delivery of the same event and person, if one was planned
  -- (loose: deliveries is partitioned, D10).
  email_delivery_id uuid,
  -- Set once when the person marks it read; never unset.
  read_at timestamptz,
  -- Squawk: row_version is the D8 optimistic-lock counter, not a key.
  -- squawk-ignore prefer-bigint-over-int
  row_version integer NOT NULL DEFAULT 1 CONSTRAINT in_app_notices_row_version_positive
    CHECK (row_version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id)
) PARTITION BY RANGE (id);
-- The person's list, newest first, and the unread count.
CREATE INDEX in_app_notices_person_idx ON notifications.in_app_notices (person_id, id);
CREATE INDEX in_app_notices_person_unread_idx ON notifications.in_app_notices (person_id, id)
  WHERE read_at IS NULL;
COMMENT ON TABLE notifications.in_app_notices IS
  'One in-app notice to one person (data model 2.15). Template version and typed values only; rendered on read.';
COMMENT ON COLUMN notifications.in_app_notices.tenant_id IS 'class=internal';
COMMENT ON COLUMN notifications.in_app_notices.id IS 'class=internal';
COMMENT ON COLUMN notifications.in_app_notices.person_id IS 'class=internal';
COMMENT ON COLUMN notifications.in_app_notices.template_version_id IS 'class=internal';
COMMENT ON COLUMN notifications.in_app_notices.subject_type IS 'class=internal';
COMMENT ON COLUMN notifications.in_app_notices.subject_id IS 'class=internal';
COMMENT ON COLUMN notifications.in_app_notices.variables IS 'class=internal';
COMMENT ON COLUMN notifications.in_app_notices.email_delivery_id IS 'class=internal';
COMMENT ON COLUMN notifications.in_app_notices.read_at IS 'class=internal';
COMMENT ON COLUMN notifications.in_app_notices.row_version IS 'class=internal';
COMMENT ON COLUMN notifications.in_app_notices.created_at IS 'class=internal';
COMMENT ON COLUMN notifications.in_app_notices.updated_at IS 'class=internal';

-- A notice starts unread; afterwards only its read time may be set, once.
-- What it says and to whom never changes (the column grants say the same;
-- the trigger holds the rule for any writer).
CREATE FUNCTION notifications.check_in_app_notice_change() RETURNS trigger
  LANGUAGE plpgsql
AS $fn$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.read_at IS NOT NULL THEN
      RAISE EXCEPTION 'notifications.notice_start: a notice starts unread'
        USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.person_id IS DISTINCT FROM OLD.person_id
     OR NEW.template_version_id IS DISTINCT FROM OLD.template_version_id
     OR NEW.subject_type IS DISTINCT FROM OLD.subject_type
     OR NEW.subject_id IS DISTINCT FROM OLD.subject_id
     OR NEW.variables IS DISTINCT FROM OLD.variables
     OR NEW.email_delivery_id IS DISTINCT FROM OLD.email_delivery_id
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'notifications.notice_fixed: what a notice says and to whom never changes'
      USING ERRCODE = '23514';
  END IF;
  IF OLD.read_at IS NOT NULL AND NEW.read_at IS DISTINCT FROM OLD.read_at THEN
    RAISE EXCEPTION 'notifications.notice_read_once: a read time is set once'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION notifications.check_in_app_notice_change() IS
  'BEFORE INSERT OR UPDATE trigger: a notice starts unread and only its read time is set, once (data model 2.15).';
REVOKE ALL ON FUNCTION notifications.check_in_app_notice_change() FROM PUBLIC;

CREATE TRIGGER check_in_app_notice_change BEFORE INSERT OR UPDATE ON notifications.in_app_notices
  FOR EACH ROW EXECUTE FUNCTION notifications.check_in_app_notice_change();
CREATE TRIGGER keep_tenant_key BEFORE UPDATE ON notifications.in_app_notices
  FOR EACH ROW EXECUTE FUNCTION app.refuse_tenant_key_change();

-- The worker inside the job's tenant only (D3); the person only their own
-- notices (self scope, D4), from whichever tenant wrote them.
ALTER TABLE notifications.in_app_notices ENABLE ROW LEVEL SECURITY;
ALTER TABLE notifications.in_app_notices FORCE ROW LEVEL SECURITY;
CREATE POLICY in_app_notices_worker_select ON notifications.in_app_notices FOR SELECT TO app_worker
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY in_app_notices_worker_insert ON notifications.in_app_notices FOR INSERT TO app_worker
  WITH CHECK (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY in_app_notices_self_select ON notifications.in_app_notices FOR SELECT TO app_api
  USING (person_id = (SELECT app.person_id()));
CREATE POLICY in_app_notices_self_update ON notifications.in_app_notices FOR UPDATE TO app_api
  USING (person_id = (SELECT app.person_id()))
  WITH CHECK (person_id = (SELECT app.person_id()));

GRANT SELECT ON notifications.in_app_template_versions TO app_api, app_worker;
GRANT SELECT ON notifications.in_app_notices TO app_api, app_worker;
GRANT INSERT (tenant_id, id, person_id, template_version_id, subject_type, subject_id, variables,
              email_delivery_id)
  ON notifications.in_app_notices TO app_worker;
GRANT UPDATE (read_at, row_version, updated_at) ON notifications.in_app_notices TO app_api;
-- The API renders a notice with its message type's code, topic and flag.
GRANT SELECT ON notifications.templates TO app_api;

-- No default partition and no pg_partman retention yet, as for deliveries
-- (D10; the 13-month drop waits for the legal-hold check).
SELECT partman.create_parent(
  p_parent_table := 'notifications.in_app_notices',
  p_control := 'id',
  p_interval := '1 month',
  p_premake := 4,
  p_default_table := false,
  p_time_encoder := 'partman.uuid7_time_encoder',
  p_time_decoder := 'partman.uuid7_time_decoder'
);

-- Keeps the partitions of both partitioned tables ahead (db:maintain, as
-- the table owner; pg_cron in AWS, Milestone 1 task 10).
CREATE OR REPLACE FUNCTION notifications.maintain_partitions() RETURNS void
  LANGUAGE plpgsql
AS $fn$
BEGIN
  PERFORM partman.run_maintenance(p_parent_table := 'notifications.deliveries');
  PERFORM partman.run_maintenance(p_parent_table := 'notifications.in_app_notices');
END
$fn$;

-- ---------------------------------------------------------------------------
-- The person's own delivery status ("delivery status is visible to the
-- person", task 59): four columns of their own deliveries, nothing else.
-- ---------------------------------------------------------------------------

CREATE POLICY deliveries_self_select ON notifications.deliveries FOR SELECT TO app_api
  USING (person_id = (SELECT app.person_id()));
GRANT SELECT (tenant_id, id, person_id, status) ON notifications.deliveries TO app_api;

-- ---------------------------------------------------------------------------
-- Idempotency keys of the person's notification routes (kind T, self scope)
-- ---------------------------------------------------------------------------

CREATE TABLE notifications.idempotency_keys (
  tenant_id uuid NOT NULL,
  principal_id uuid NOT NULL,
  key text NOT NULL,
  route text NOT NULL,
  request_hash bytea NOT NULL,
  -- Squawk: an HTTP status code (data model 2.18), not a key or a counter.
  -- squawk-ignore prefer-bigint-over-smallint
  status_code smallint NOT NULL,
  resource_type text,
  resource_id uuid,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  -- The retention period (threat model OBX-6): set only by this default.
  expires_at timestamptz NOT NULL DEFAULT pg_catalog.now() + interval '24 hours',
  PRIMARY KEY (tenant_id, principal_id, key),
  -- Client keys are opaque tokens such as UUIDs: no spaces and no '@', so a
  -- key cannot carry personal data.
  CONSTRAINT idempotency_keys_key_format CHECK (key ~ '^[A-Za-z0-9_.:-]{8,128}$'),
  CONSTRAINT idempotency_keys_route_format
    CHECK (route ~ '^(POST|PUT|PATCH|DELETE) /[A-Za-z0-9_/:{}.-]{0,199}$'),
  CONSTRAINT idempotency_keys_hash_size CHECK (pg_catalog.length(request_hash) = 32),
  CONSTRAINT idempotency_keys_status_success CHECK (status_code BETWEEN 200 AND 299),
  CONSTRAINT idempotency_keys_resource_type_format
    CHECK (resource_type ~ '^[a-z][a-z0-9_.]{0,63}$'),
  CONSTRAINT idempotency_keys_resource_pair CHECK ((resource_type IS NULL) = (resource_id IS NULL)),
  CONSTRAINT idempotency_keys_retention
    CHECK (expires_at > created_at AND expires_at <= created_at + interval '7 days')
);
COMMENT ON TABLE notifications.idempotency_keys IS
  'Idempotency keys of the person''s notification routes, scoped by (tenant, principal, key); no response body (D13, SRS §19).';
COMMENT ON COLUMN notifications.idempotency_keys.tenant_id IS 'class=internal';
COMMENT ON COLUMN notifications.idempotency_keys.principal_id IS 'class=internal';
COMMENT ON COLUMN notifications.idempotency_keys.key IS 'class=internal';
COMMENT ON COLUMN notifications.idempotency_keys.route IS 'class=internal';
COMMENT ON COLUMN notifications.idempotency_keys.request_hash IS 'class=internal';
COMMENT ON COLUMN notifications.idempotency_keys.status_code IS 'class=internal';
COMMENT ON COLUMN notifications.idempotency_keys.resource_type IS 'class=internal';
COMMENT ON COLUMN notifications.idempotency_keys.resource_id IS 'class=internal';
COMMENT ON COLUMN notifications.idempotency_keys.created_at IS 'class=internal';
COMMENT ON COLUMN notifications.idempotency_keys.expires_at IS 'class=internal';

-- The retention purge reads expired rows across tenants.
CREATE INDEX idempotency_keys_expiry_idx ON notifications.idempotency_keys (tenant_id, expires_at);

ALTER TABLE notifications.idempotency_keys ENABLE ROW LEVEL SECURITY;
ALTER TABLE notifications.idempotency_keys FORCE ROW LEVEL SECURITY;
-- Self scope only (data model 2.18): the HQ tenant and the caller, so one
-- person can never read or block another person's key (OBX-5).
CREATE POLICY idempotency_keys_select_self ON notifications.idempotency_keys FOR SELECT TO app_api
  USING (tenant_id = app.hq_tenant_id() AND principal_id = (SELECT app.person_id()));
CREATE POLICY idempotency_keys_insert_self ON notifications.idempotency_keys FOR INSERT TO app_api
  WITH CHECK (tenant_id = app.hq_tenant_id() AND principal_id = (SELECT app.person_id()));
-- The purge function's owner sees and deletes expired rows only.
CREATE POLICY idempotency_keys_purge_select ON notifications.idempotency_keys FOR SELECT
  TO fn_notifications_retention
  USING (expires_at < pg_catalog.now());
CREATE POLICY idempotency_keys_purge_delete ON notifications.idempotency_keys FOR DELETE
  TO fn_notifications_retention
  USING (expires_at < pg_catalog.now());

GRANT SELECT ON notifications.idempotency_keys TO app_api;
GRANT INSERT (tenant_id, principal_id, key, route, request_hash, status_code, resource_type,
              resource_id)
  ON notifications.idempotency_keys TO app_api;
GRANT SELECT, DELETE ON notifications.idempotency_keys TO fn_notifications_retention;
