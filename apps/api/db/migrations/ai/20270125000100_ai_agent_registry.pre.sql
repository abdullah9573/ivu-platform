-- The AI agent registry and its lifecycle (Milestone 2 task 18a; data model
-- 2.10; SRS 18 "draft, evaluated, approved, retired"; AI-TEACH-01, OPS-07;
-- Q-14; database design D2 kind G, D8 versions and append-only facts).
--
-- Kind G (global, HQ-operational): agent configurations, their versions,
-- tools, approved sources, evaluations and approvals. The rules hold in the
-- database whoever writes, the table owner included:
-- - a version starts as a draft; its content (provider, model, prompt
--   template, tools, sources) changes only while it is a draft;
-- - every content change of a draft bumps its content_revision; an
--   evaluation records the revision it ran on (refused when the content
--   changed since its run started) and gets a sequence number under the
--   version's lock;
-- - draft -> evaluated needs the latest evaluation of the current revision
--   to have passed, and evaluated -> approved needs it again plus two
--   approvals, one academic reviewer and one AI governance lead, two
--   different people, neither of them the version's preparer (Q-14);
-- - an approved version never changes again; it can only be retired, and a
--   retired version never comes back;
-- - evaluations and approvals are append-only; nothing is deleted.
-- No app role writes these tables in task 18a: the HQ routes and their
-- definers come in task 18b, after the Milestone 2 role catalog (task 12).
--
-- The gateway reads the registry only through ai.callable_agent_version()
-- (owner fn_ai_registry, 20270125000000): for one version, purpose and
-- tenant it answers with the pinned provider and model, or with nothing.
-- An approved version may be called for its agent's purpose; a draft or
-- evaluated version only for an evaluation run on the HQ tenant (synthetic
-- data, SRS 18), which is how the passed evaluation of the lifecycle is
-- produced (task 43).
--
-- migration-safety: allow GRANT, OWNER_TO, SECURITY_DEFINER -- reason: the registry definer owned by fn_ai_registry (fixed search_path, PUBLIC revoked, EXECUTE for app_ai_gateway only, read-only), with the owner's column read grants of the manifest (D3)
-- migration-safety: allow AUDIT_SCHEMA -- reason: the text gate reads the trigger events "BEFORE UPDATE OR DELETE ON ai.<table>" as unqualified targets next to the functions' fixed search_path; nothing here names the audit schema

CREATE TABLE ai.agent_configs (
  id uuid NOT NULL DEFAULT app.uuidv7() PRIMARY KEY,
  -- What the agent does; it decides the purposes its approved versions may
  -- be called for (ai.callable_agent_version()).
  kind text NOT NULL CONSTRAINT agent_configs_kind_known
    CHECK (kind IN ('tutor', 'adviser', 'admissions_summary', 'lesson_author', 'lab', 'grader')),
  -- Loose: the curriculum course version this agent teaches, if any.
  course_version_id uuid,
  name text NOT NULL CONSTRAINT agent_configs_name_length
    CHECK (pg_catalog.length(name) BETWEEN 1 AND 200),
  created_by uuid NOT NULL,
  -- Squawk: the D8 optimistic-lock counter, not a key.
  -- squawk-ignore prefer-bigint-over-int
  row_version integer NOT NULL DEFAULT 1 CONSTRAINT agent_configs_row_version_positive CHECK (row_version > 0),
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now()
);
COMMENT ON TABLE ai.agent_configs IS
  'AI agents (data model 2.10): what each one does and which course it serves; kind G.';
COMMENT ON COLUMN ai.agent_configs.id IS 'class=internal';
COMMENT ON COLUMN ai.agent_configs.kind IS 'class=internal';
COMMENT ON COLUMN ai.agent_configs.course_version_id IS 'class=internal';
COMMENT ON COLUMN ai.agent_configs.name IS 'class=internal';
COMMENT ON COLUMN ai.agent_configs.created_by IS 'class=internal';
COMMENT ON COLUMN ai.agent_configs.row_version IS 'class=internal';
COMMENT ON COLUMN ai.agent_configs.created_at IS 'class=internal';

CREATE TABLE ai.agent_config_versions (
  id uuid NOT NULL DEFAULT app.uuidv7() PRIMARY KEY,
  agent_config_id uuid NOT NULL REFERENCES ai.agent_configs (id),
  -- Squawk: a small version counter, not a key.
  -- squawk-ignore prefer-bigint-over-int
  version_no integer NOT NULL CONSTRAINT agent_config_versions_no_positive CHECK (version_no > 0),
  provider text NOT NULL CONSTRAINT agent_config_versions_provider_format
    CHECK (provider ~ '^[a-z][a-z0-9-]{1,31}$'),
  model_id text NOT NULL CONSTRAINT agent_config_versions_model_format
    CHECK (model_id ~ '^[A-Za-z0-9._:/-]{1,200}$'),
  -- Loose: the reviewed prompt template file, pinned by its hash.
  prompt_template_file_id uuid,
  prompt_template_sha256 bytea NOT NULL
    CONSTRAINT agent_config_versions_prompt_hash_size
    CHECK (pg_catalog.length(prompt_template_sha256) = 32),
  status text NOT NULL DEFAULT 'draft' CONSTRAINT agent_config_versions_status_known
    CHECK (status IN ('draft', 'evaluated', 'approved', 'retired')),
  prepared_by uuid NOT NULL,
  -- Bumped by the triggers on every content change of a draft (its model,
  -- prompt, tools or sources), so an evaluation names the exact content it
  -- passed (commit review of task 18a).
  -- squawk-ignore prefer-bigint-over-int
  content_revision integer NOT NULL DEFAULT 1
    CONSTRAINT agent_config_versions_revision_positive CHECK (content_revision > 0),
  evaluated_at timestamptz,
  approved_at timestamptz,
  retired_at timestamptz,
  -- Squawk: the D8 optimistic-lock counter, not a key.
  -- squawk-ignore prefer-bigint-over-int
  row_version integer NOT NULL DEFAULT 1
    CONSTRAINT agent_config_versions_row_version_positive CHECK (row_version > 0),
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  UNIQUE (agent_config_id, version_no),
  -- The lifecycle times, set only by ai.guard_version_update().
  CONSTRAINT agent_config_versions_draft_times
    CHECK (status <> 'draft' OR (evaluated_at IS NULL AND approved_at IS NULL)),
  CONSTRAINT agent_config_versions_evaluated_time
    CHECK (status NOT IN ('evaluated', 'approved') OR evaluated_at IS NOT NULL),
  CONSTRAINT agent_config_versions_approved_time CHECK (status <> 'approved' OR approved_at IS NOT NULL),
  CONSTRAINT agent_config_versions_retired_time CHECK ((status = 'retired') = (retired_at IS NOT NULL))
);
COMMENT ON TABLE ai.agent_config_versions IS
  'Versions of an AI agent: the pinned provider, model and prompt template, with the SRS 18 lifecycle; immutable once approved (D8, AI-TEACH-01).';
COMMENT ON COLUMN ai.agent_config_versions.id IS 'class=internal';
COMMENT ON COLUMN ai.agent_config_versions.agent_config_id IS 'class=internal';
COMMENT ON COLUMN ai.agent_config_versions.version_no IS 'class=internal';
COMMENT ON COLUMN ai.agent_config_versions.provider IS 'class=internal';
COMMENT ON COLUMN ai.agent_config_versions.model_id IS 'class=internal';
COMMENT ON COLUMN ai.agent_config_versions.prompt_template_file_id IS 'class=internal';
COMMENT ON COLUMN ai.agent_config_versions.prompt_template_sha256 IS 'class=internal';
COMMENT ON COLUMN ai.agent_config_versions.status IS 'class=internal';
COMMENT ON COLUMN ai.agent_config_versions.prepared_by IS 'class=internal';
COMMENT ON COLUMN ai.agent_config_versions.content_revision IS 'class=internal';
COMMENT ON COLUMN ai.agent_config_versions.evaluated_at IS 'class=internal';
COMMENT ON COLUMN ai.agent_config_versions.approved_at IS 'class=internal';
COMMENT ON COLUMN ai.agent_config_versions.retired_at IS 'class=internal';
COMMENT ON COLUMN ai.agent_config_versions.row_version IS 'class=internal';
COMMENT ON COLUMN ai.agent_config_versions.created_at IS 'class=internal';

CREATE TABLE ai.agent_config_tools (
  agent_config_version_id uuid NOT NULL REFERENCES ai.agent_config_versions (id),
  tool_code text NOT NULL CONSTRAINT agent_config_tools_code_format
    CHECK (tool_code ~ '^[a-z][a-z0-9_.]{1,63}$'),
  requires_approval boolean NOT NULL,
  PRIMARY KEY (agent_config_version_id, tool_code)
);
COMMENT ON TABLE ai.agent_config_tools IS
  'The tools a version may call, each marked when a human must approve the call (SEC-10).';
COMMENT ON COLUMN ai.agent_config_tools.agent_config_version_id IS 'class=internal';
COMMENT ON COLUMN ai.agent_config_tools.tool_code IS 'class=internal';
COMMENT ON COLUMN ai.agent_config_tools.requires_approval IS 'class=internal';

CREATE TABLE ai.agent_config_sources (
  agent_config_version_id uuid NOT NULL REFERENCES ai.agent_config_versions (id),
  -- Loose: a curriculum content asset the version may retrieve from.
  content_asset_id uuid NOT NULL,
  approved_by uuid NOT NULL,
  PRIMARY KEY (agent_config_version_id, content_asset_id)
);
COMMENT ON TABLE ai.agent_config_sources IS
  'The approved retrieval sources of a version (TEN-03, OPS-07); local staff cannot add one.';
COMMENT ON COLUMN ai.agent_config_sources.agent_config_version_id IS 'class=internal';
COMMENT ON COLUMN ai.agent_config_sources.content_asset_id IS 'class=internal';
COMMENT ON COLUMN ai.agent_config_sources.approved_by IS 'class=internal';

CREATE TABLE ai.evaluations (
  id uuid NOT NULL DEFAULT app.uuidv7() PRIMARY KEY,
  agent_config_version_id uuid NOT NULL REFERENCES ai.agent_config_versions (id),
  dataset_version text NOT NULL CONSTRAINT evaluations_dataset_format
    CHECK (dataset_version ~ '^[A-Za-z0-9._:-]{1,100}$'),
  -- Scores only (factuality, citations, injection, probes); never prompts,
  -- answers or personal data: the datasets are synthetic (SRS 18).
  metrics jsonb NOT NULL CONSTRAINT evaluations_metrics_object
    CHECK (pg_catalog.jsonb_typeof(metrics) = 'object' AND pg_catalog.length(metrics::text) <= 20000),
  report_file_id uuid,
  passed boolean NOT NULL,
  -- The content revision the evaluation ran on, as the evaluator read it
  -- when the run started (ai.callable_agent_version() returns it); the
  -- trigger refuses it when the content changed since (commit review).
  -- squawk-ignore prefer-bigint-over-int
  content_revision integer NOT NULL,
  -- The evaluation's place among its version's evaluations, assigned by the
  -- trigger under the version row's lock; the gates take the latest by it.
  sequence_no bigint NOT NULL,
  recorded_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now()
);
CREATE UNIQUE INDEX evaluations_version_seq_idx ON ai.evaluations (agent_config_version_id, sequence_no);
COMMENT ON TABLE ai.evaluations IS
  'Offline evaluation results of a version (SRS 18, task 43); append-only.';
COMMENT ON COLUMN ai.evaluations.id IS 'class=internal';
COMMENT ON COLUMN ai.evaluations.agent_config_version_id IS 'class=internal';
COMMENT ON COLUMN ai.evaluations.dataset_version IS 'class=internal';
COMMENT ON COLUMN ai.evaluations.metrics IS 'class=internal';
COMMENT ON COLUMN ai.evaluations.report_file_id IS 'class=internal';
COMMENT ON COLUMN ai.evaluations.passed IS 'class=internal';
COMMENT ON COLUMN ai.evaluations.content_revision IS 'class=internal';
COMMENT ON COLUMN ai.evaluations.sequence_no IS 'class=internal';
COMMENT ON COLUMN ai.evaluations.recorded_by IS 'class=internal';
COMMENT ON COLUMN ai.evaluations.created_at IS 'class=internal';

CREATE TABLE ai.agent_version_approvals (
  agent_config_version_id uuid NOT NULL REFERENCES ai.agent_config_versions (id),
  -- Q-14: one academic reviewer and one AI governance lead.
  approver_role text NOT NULL CONSTRAINT agent_version_approvals_role_known
    CHECK (approver_role IN ('academic_reviewer', 'ai_governance_lead')),
  approved_by uuid NOT NULL,
  approved_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (agent_config_version_id, approver_role),
  -- Two different people.
  UNIQUE (agent_config_version_id, approved_by)
);
COMMENT ON TABLE ai.agent_version_approvals IS
  'The two approvals of a version (Q-14): one per approver role, two different people, never the preparer; append-only.';
COMMENT ON COLUMN ai.agent_version_approvals.agent_config_version_id IS 'class=internal';
COMMENT ON COLUMN ai.agent_version_approvals.approver_role IS 'class=internal';
COMMENT ON COLUMN ai.agent_version_approvals.approved_by IS 'class=internal';
COMMENT ON COLUMN ai.agent_version_approvals.approved_at IS 'class=internal';

-- ---------------------------------------------------------------------------
-- Lifecycle rules (triggers: they bind every writer, the owner included)
-- ---------------------------------------------------------------------------

-- Agent configurations: the id, kind (it decides the purposes of every
-- version), course and creator never change, and nothing is deleted.
CREATE FUNCTION ai.guard_agent_config() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'ai.registry_immutable: an agent configuration is never deleted'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  -- The course an agent serves is part of what its versions were approved
  -- for, so it never changes either; the name is a label.
  IF NEW.id IS DISTINCT FROM OLD.id OR NEW.kind IS DISTINCT FROM OLD.kind
     OR NEW.course_version_id IS DISTINCT FROM OLD.course_version_id
     OR NEW.created_by IS DISTINCT FROM OLD.created_by THEN
    RAISE EXCEPTION 'ai.registry_immutable: id, kind, course and creator never change'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END
$fn$;
REVOKE ALL ON FUNCTION ai.guard_agent_config() FROM PUBLIC;
CREATE TRIGGER guard_agent_config BEFORE UPDATE OR DELETE ON ai.agent_configs
  FOR EACH ROW EXECUTE FUNCTION ai.guard_agent_config();

-- A new version is always a draft without lifecycle times.
CREATE FUNCTION ai.guard_version_insert() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF NEW.status <> 'draft' OR NEW.evaluated_at IS NOT NULL OR NEW.approved_at IS NOT NULL
     OR NEW.retired_at IS NOT NULL THEN
    RAISE EXCEPTION 'ai.version_state: a version starts as a draft'
      USING ERRCODE = 'check_violation';
  END IF;
  NEW.content_revision := 1;
  RETURN NEW;
END
$fn$;
REVOKE ALL ON FUNCTION ai.guard_version_insert() FROM PUBLIC;
CREATE TRIGGER guard_version_insert BEFORE INSERT ON ai.agent_config_versions
  FOR EACH ROW EXECUTE FUNCTION ai.guard_version_insert();

-- The status machine and the content freeze of a version. Its checks of
-- evaluations and approvals read the tables directly: the trigger runs as
-- the writer, and only the owner and the task 18b definers write here.
CREATE FUNCTION ai.guard_version_update() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'ai.registry_immutable: a version is never deleted'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF (NEW.id, NEW.agent_config_id, NEW.version_no, NEW.prepared_by, NEW.created_at)
     IS DISTINCT FROM (OLD.id, OLD.agent_config_id, OLD.version_no, OLD.prepared_by, OLD.created_at) THEN
    RAISE EXCEPTION 'ai.registry_immutable: a version keeps its identity and preparer'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  -- Content changes only while the version is a draft, and not together
  -- with a status change.
  IF (NEW.provider, NEW.model_id, NEW.prompt_template_file_id, NEW.prompt_template_sha256)
     IS DISTINCT FROM (OLD.provider, OLD.model_id, OLD.prompt_template_file_id, OLD.prompt_template_sha256)
     AND (OLD.status <> 'draft' OR NEW.status <> 'draft') THEN
    RAISE EXCEPTION 'ai.version_frozen: only a draft version changes its content'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  -- The revision moves only on a draft: with its own content change, or by
  -- one when a tool or source changes (ai.guard_version_part()).
  IF (NEW.provider, NEW.model_id, NEW.prompt_template_file_id, NEW.prompt_template_sha256)
     IS DISTINCT FROM (OLD.provider, OLD.model_id, OLD.prompt_template_file_id, OLD.prompt_template_sha256) THEN
    NEW.content_revision := OLD.content_revision + 1;
  ELSIF NEW.content_revision IS DISTINCT FROM OLD.content_revision
        AND NOT (OLD.status = 'draft' AND NEW.status = 'draft'
                 AND NEW.content_revision = OLD.content_revision + 1) THEN
    RAISE EXCEPTION 'ai.version_frozen: the content revision moves only with a draft change'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NEW.status = OLD.status THEN
    IF (NEW.evaluated_at, NEW.approved_at, NEW.retired_at)
       IS DISTINCT FROM (OLD.evaluated_at, OLD.approved_at, OLD.retired_at) THEN
      RAISE EXCEPTION 'ai.version_state: lifecycle times change only with the status'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    RETURN NEW;
  END IF;
  IF NOT ((OLD.status, NEW.status) IN (('draft', 'evaluated'), ('evaluated', 'approved'),
                                      ('draft', 'retired'), ('evaluated', 'retired'),
                                      ('approved', 'retired'))) THEN
    RAISE EXCEPTION 'ai.version_state: % -> % is not a lifecycle step', OLD.status, NEW.status
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NEW.status = 'evaluated' THEN
    -- The latest evaluation of the current content must have passed: an
    -- evaluation of an earlier draft, or a pass followed by a failure,
    -- does not count.
    IF NOT COALESCE((SELECT e.passed FROM ai.evaluations e
                      WHERE e.agent_config_version_id = NEW.id
                        AND e.content_revision = NEW.content_revision
                      ORDER BY e.sequence_no DESC
                      LIMIT 1), false) THEN
      RAISE EXCEPTION 'ai.evaluation_missing: the latest evaluation of the current content must have passed'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    NEW.evaluated_at := pg_catalog.now();
  ELSIF NEW.status = 'approved' THEN
    IF (SELECT pg_catalog.count(*) FROM ai.agent_version_approvals a
         WHERE a.agent_config_version_id = NEW.id) <> 2 THEN
      RAISE EXCEPTION 'ai.approval_missing: a version needs both approvals (Q-14)'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    -- A later failed evaluation (a regression run) blocks the approval too.
    IF NOT COALESCE((SELECT e.passed FROM ai.evaluations e
                      WHERE e.agent_config_version_id = NEW.id
                        AND e.content_revision = NEW.content_revision
                      ORDER BY e.sequence_no DESC
                      LIMIT 1), false) THEN
      RAISE EXCEPTION 'ai.evaluation_missing: the latest evaluation of the current content must have passed'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    NEW.approved_at := pg_catalog.now();
  ELSE
    NEW.retired_at := pg_catalog.now();
  END IF;
  -- Times set by this trigger only, never by the writer.
  IF NEW.status <> 'evaluated' THEN NEW.evaluated_at := OLD.evaluated_at; END IF;
  IF NEW.status <> 'approved' THEN NEW.approved_at := OLD.approved_at; END IF;
  RETURN NEW;
END
$fn$;
REVOKE ALL ON FUNCTION ai.guard_version_update() FROM PUBLIC;
CREATE TRIGGER guard_version_update BEFORE UPDATE OR DELETE ON ai.agent_config_versions
  FOR EACH ROW EXECUTE FUNCTION ai.guard_version_update();

-- Tools and sources belong to the content: they change only while their
-- version is a draft (OPS-07: no source or tool is added after approval).
CREATE FUNCTION ai.guard_version_part() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_version uuid := CASE WHEN TG_OP = 'DELETE' THEN OLD.agent_config_version_id
                         ELSE NEW.agent_config_version_id END;
  v_status text;
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.agent_config_version_id IS DISTINCT FROM OLD.agent_config_version_id THEN
    RAISE EXCEPTION 'ai.version_frozen: a tool or source never moves to another version'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  -- The version row is locked first, so a concurrent status change waits
  -- (commit review of task 18a); then the change bumps its revision.
  SELECT v.status INTO v_status FROM ai.agent_config_versions v
   WHERE v.id = v_version FOR UPDATE;
  IF v_status IS DISTINCT FROM 'draft' THEN
    RAISE EXCEPTION 'ai.version_frozen: tools and sources change only on a draft version'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  UPDATE ai.agent_config_versions SET content_revision = content_revision + 1
   WHERE id = v_version;
  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END
$fn$;
REVOKE ALL ON FUNCTION ai.guard_version_part() FROM PUBLIC;
CREATE TRIGGER guard_version_part BEFORE INSERT OR UPDATE OR DELETE ON ai.agent_config_tools
  FOR EACH ROW EXECUTE FUNCTION ai.guard_version_part();
CREATE TRIGGER guard_version_part BEFORE INSERT OR UPDATE OR DELETE ON ai.agent_config_sources
  FOR EACH ROW EXECUTE FUNCTION ai.guard_version_part();

-- An evaluation is recorded for a version that is not retired; an approval
-- only for an evaluated version, never by its preparer (Q-14).
CREATE FUNCTION ai.guard_version_fact() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_status text;
  v_preparer uuid;
  v_revision integer;
BEGIN
  -- The version row is locked against a concurrent status or content
  -- change (commit review of task 18a): for an evaluation exclusively, so
  -- its sequence number is assigned in order.
  IF TG_TABLE_NAME = 'evaluations' THEN
    SELECT v.status, v.prepared_by, v.content_revision INTO v_status, v_preparer, v_revision
      FROM ai.agent_config_versions v WHERE v.id = NEW.agent_config_version_id FOR UPDATE;
  ELSE
    SELECT v.status, v.prepared_by, v.content_revision INTO v_status, v_preparer, v_revision
      FROM ai.agent_config_versions v WHERE v.id = NEW.agent_config_version_id FOR SHARE;
  END IF;
  IF TG_TABLE_NAME = 'evaluations' THEN
    IF v_status IS NULL OR v_status = 'retired' THEN
      RAISE EXCEPTION 'ai.version_state: a retired version is not evaluated'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF NEW.content_revision IS DISTINCT FROM v_revision THEN
      RAISE EXCEPTION 'ai.evaluation_stale: the content changed since the evaluation started'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    NEW.sequence_no := COALESCE((SELECT pg_catalog.max(e.sequence_no) FROM ai.evaluations e
                                  WHERE e.agent_config_version_id = NEW.agent_config_version_id), 0) + 1;
    -- The record time is the database's, never the writer's.
    NEW.created_at := pg_catalog.clock_timestamp();
  ELSE
    IF v_status IS DISTINCT FROM 'evaluated' THEN
      RAISE EXCEPTION 'ai.version_state: only an evaluated version is approved'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF NEW.approved_by = v_preparer THEN
      RAISE EXCEPTION 'ai.approver_is_preparer: the preparer never approves (Q-14)'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
  END IF;
  RETURN NEW;
END
$fn$;
REVOKE ALL ON FUNCTION ai.guard_version_fact() FROM PUBLIC;
CREATE TRIGGER guard_version_fact BEFORE INSERT ON ai.evaluations
  FOR EACH ROW EXECUTE FUNCTION ai.guard_version_fact();
CREATE TRIGGER guard_version_fact BEFORE INSERT ON ai.agent_version_approvals
  FOR EACH ROW EXECUTE FUNCTION ai.guard_version_fact();

-- Evaluations and approvals are facts (D8).
CREATE TRIGGER append_only_row BEFORE UPDATE OR DELETE ON ai.evaluations
  FOR EACH ROW EXECUTE FUNCTION app.refuse_append_only_change();
CREATE TRIGGER append_only_truncate BEFORE TRUNCATE ON ai.evaluations
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();
CREATE TRIGGER append_only_row BEFORE UPDATE OR DELETE ON ai.agent_version_approvals
  FOR EACH ROW EXECUTE FUNCTION app.refuse_append_only_change();
CREATE TRIGGER append_only_truncate BEFORE TRUNCATE ON ai.agent_version_approvals
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();
-- No registry row is ever truncated either.
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON ai.agent_configs
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON ai.agent_config_versions
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON ai.agent_config_tools
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON ai.agent_config_sources
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();

-- ---------------------------------------------------------------------------
-- The gateway's one read (owner fn_ai_registry)
-- ---------------------------------------------------------------------------

-- For one version, purpose and tenant: the pinned provider and model,
-- whether the purpose is allowed and the content revision (an evaluation
-- run records it, ai.evaluations), or no row when the version may not be
-- called at all (unknown, retired, or not approved outside an HQ
-- evaluation). The purposes of each kind: tutor -> tutoring, adviser ->
-- advising, admissions_summary -> admissions_summary, lesson_author ->
-- lesson_draft; lab and grader have no gateway purpose yet. An evaluation
-- runs only on the HQ tenant, whatever the status (synthetic data, never
-- a franchise's students). The tenant is a parameter, not app.tenant_ids()
-- (an exception to D3 rule 4, decision log 2026-12-25): the gateway passes
-- the tenant of the verified scope token, the function only reads, and the
-- answer reveals nothing about any tenant's data.
CREATE FUNCTION ai.callable_agent_version(p_version_id uuid, p_purpose text, p_tenant_id uuid)
  RETURNS TABLE (provider text, model_id text, purpose_allowed boolean, content_revision integer)
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
  SELECT v.provider, v.model_id,
         CASE p_purpose
           WHEN 'evaluation' THEN c.kind <> 'grader' AND p_tenant_id = (SELECT app.hq_tenant_id())
           WHEN 'tutoring' THEN c.kind = 'tutor'
           WHEN 'advising' THEN c.kind = 'adviser'
           WHEN 'admissions_summary' THEN c.kind = 'admissions_summary'
           WHEN 'lesson_draft' THEN c.kind = 'lesson_author'
           ELSE false
         END,
         v.content_revision
    FROM ai.agent_config_versions v
    JOIN ai.agent_configs c ON c.id = v.agent_config_id
   WHERE v.id = p_version_id
     AND (v.status = 'approved'
          OR (p_purpose = 'evaluation' AND v.status IN ('draft', 'evaluated')
              AND p_tenant_id = (SELECT app.hq_tenant_id())))
$fn$;
COMMENT ON FUNCTION ai.callable_agent_version(uuid, text, uuid) IS
  'The gateway''s one registry read (task 18a): the pinned provider and model of a callable version, and whether the purpose fits its agent.';

-- ---------------------------------------------------------------------------
-- Grants (they must match apps/api/src/platform/db/checks/rls-manifest.ts)
-- ---------------------------------------------------------------------------

GRANT USAGE ON SCHEMA ai TO fn_ai_registry;
GRANT USAGE ON SCHEMA app TO fn_ai_registry;
GRANT EXECUTE ON FUNCTION app.hq_tenant_id() TO fn_ai_registry;
GRANT SELECT (id, kind) ON ai.agent_configs TO fn_ai_registry;
GRANT SELECT (id, agent_config_id, provider, model_id, status, content_revision)
  ON ai.agent_config_versions TO fn_ai_registry;

-- Privileges first: the ACL moves with the ownership.
REVOKE ALL ON FUNCTION ai.callable_agent_version(uuid, text, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ai.callable_agent_version(uuid, text, uuid) TO app_ai_gateway;
-- ALTER ... OWNER TO needs CREATE on the schema for the new owner; granted
-- only for the hand-over and revoked right after.
GRANT CREATE ON SCHEMA ai TO fn_ai_registry;
ALTER FUNCTION ai.callable_agent_version(uuid, text, uuid) OWNER TO fn_ai_registry;
REVOKE CREATE ON SCHEMA ai FROM fn_ai_registry;
