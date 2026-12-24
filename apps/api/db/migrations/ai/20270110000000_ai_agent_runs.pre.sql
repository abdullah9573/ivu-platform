-- The ai schema and its first table, ai.agent_runs (Milestone 2 task 17;
-- data model 2.10, 2.19.9; database design D2, D8, D10; SRS §18, §19
-- "model gateway with timeout, version pinning, redaction and audit";
-- AI-ASSESS-08 rule: AI decision records are append-only).
--
-- One row per call that reached the AI gateway (apps/ai-gateway): metadata
-- only. The prompt that went to the provider (after redaction) and the
-- answer are S3 objects named by key and SHA-256; no core.files rows (D11).
-- Refused calls (no approved agent configuration, over quota) get a row
-- too, without payloads, so every call leaves a record.
--
-- The gateway's login role app_ai_gateway inserts rows and nothing else:
-- no SELECT, no UPDATE, no DELETE, and no write grant outside the ai schema
-- ("AI proposes, services decide"; the manifest check refuses one). Readers
-- (AI governance, task 44; monitoring, task 45) add their own grants.
--
-- The gateway policy is stricter than the data model's first form (2.19.9):
-- every row must name a tenant in the caller's scope, and a student run is
-- allowed only for the student's own session (student_id = app.person_id()).
-- Staff runs about a student (advising, summaries) add the academic-scope
-- branch with their tasks (41, 42).
--
-- migration-safety: allow GRANT -- reason: exact grants of the RLS manifest entry: app_ai_gateway may only insert agent runs (data model 2.19.9)
-- migration-safety: allow AUDIT_SCHEMA -- reason: the text gate cannot read the run-time target of ai.add_truncate_guards() (CREATE TRIGGER ... ON %s); it guards only ai.agent_runs partitions and never names the audit schema

CREATE SCHEMA ai;
COMMENT ON SCHEMA ai IS
  'AI agents, runs and retrieval (data model 2.10). Written only by the AI service roles (Milestone 2 task 17).';

CREATE TABLE ai.agent_runs (
  tenant_id uuid NOT NULL,
  -- Made by the gateway (UUIDv7), so the payload keys can name the run
  -- before the row exists; the partition key (D10).
  id uuid NOT NULL DEFAULT app.uuidv7(),
  -- The student the run is about (NULL for runs about no student). A run
  -- about a student must name the student (DM-6).
  student_id uuid,
  -- The person whose session caused the call; NULL for service work.
  person_id uuid,
  -- Loose references: ai.conversations comes with the tutor (task 35),
  -- ai.agent_config_versions with the registry (task 18).
  conversation_id uuid,
  agent_config_version_id uuid NOT NULL,
  purpose text NOT NULL CONSTRAINT agent_runs_purpose_known
    CHECK (purpose IN ('tutoring', 'advising', 'grading', 'admissions_summary', 'lesson_draft',
                       'evaluation')),
  -- The internal service that called the gateway (its Keycloak client id).
  caller_client_id text NOT NULL CONSTRAINT agent_runs_caller_format
    CHECK (caller_client_id ~ '^[a-z][a-z0-9-]{1,63}$'),
  outcome text NOT NULL CONSTRAINT agent_runs_outcome_known
    CHECK (outcome IN ('succeeded', 'failed', 'refused')),
  -- Why a call was refused or failed: a fixed code, never provider text.
  error_code text CONSTRAINT agent_runs_error_code_format
    CHECK (error_code ~ '^[a-z][a-z0-9_]{1,63}$'),
  -- What actually ran (it can differ from the configuration during a
  -- fallback, data model 3.3). NULL when the call was refused first.
  provider text CONSTRAINT agent_runs_provider_format CHECK (provider ~ '^[a-z][a-z0-9-]{1,31}$'),
  model_id text CONSTRAINT agent_runs_model_format CHECK (model_id ~ '^[A-Za-z0-9._:/-]{1,200}$'),
  inference_profile text
    CONSTRAINT agent_runs_profile_format CHECK (inference_profile ~ '^[A-Za-z0-9._:/-]{1,200}$'),
  inference_geo text CONSTRAINT agent_runs_geo_format CHECK (inference_geo ~ '^[a-z0-9-]{1,32}$'),
  input_s3_key text CONSTRAINT agent_runs_input_key_format
    CHECK (input_s3_key ~ '^ai-runs/[0-9a-f-]{36}/[0-9a-f-]{36}/input\.json$'),
  input_sha256 bytea CONSTRAINT agent_runs_input_hash_size CHECK (pg_catalog.length(input_sha256) = 32),
  input_bytes bigint CONSTRAINT agent_runs_input_bytes_range CHECK (input_bytes >= 0),
  output_s3_key text CONSTRAINT agent_runs_output_key_format
    CHECK (output_s3_key ~ '^ai-runs/[0-9a-f-]{36}/[0-9a-f-]{36}/output\.json$'),
  output_sha256 bytea
    CONSTRAINT agent_runs_output_hash_size CHECK (pg_catalog.length(output_sha256) = 32),
  output_bytes bigint CONSTRAINT agent_runs_output_bytes_range CHECK (output_bytes >= 0),
  input_tokens bigint CONSTRAINT agent_runs_input_tokens_range CHECK (input_tokens >= 0),
  output_tokens bigint CONSTRAINT agent_runs_output_tokens_range CHECK (output_tokens >= 0),
  -- Squawk: small counters, not keys.
  -- squawk-ignore prefer-bigint-over-int
  attempts integer NOT NULL CONSTRAINT agent_runs_attempts_range CHECK (attempts BETWEEN 0 AND 10),
  -- squawk-ignore prefer-bigint-over-int
  latency_ms integer NOT NULL CONSTRAINT agent_runs_latency_range CHECK (latency_ms >= 0),
  correlation_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (id),
  CONSTRAINT agent_runs_student_purposes
    CHECK (purpose NOT IN ('tutoring', 'grading', 'advising') OR student_id IS NOT NULL),
  -- The payload pairs come and go together.
  CONSTRAINT agent_runs_input_triple
    CHECK ((input_s3_key IS NULL) = (input_sha256 IS NULL)
           AND (input_s3_key IS NULL) = (input_bytes IS NULL)),
  CONSTRAINT agent_runs_output_triple
    CHECK ((output_s3_key IS NULL) = (output_sha256 IS NULL)
           AND (output_s3_key IS NULL) = (output_bytes IS NULL)),
  -- A refused call never reached the provider: no payloads, no tokens.
  CONSTRAINT agent_runs_refused_shape
    CHECK (outcome <> 'refused'
           OR (error_code IS NOT NULL AND input_s3_key IS NULL AND output_s3_key IS NULL
               AND input_tokens IS NULL AND output_tokens IS NULL AND attempts = 0)),
  CONSTRAINT agent_runs_failed_shape
    CHECK (outcome <> 'failed' OR (error_code IS NOT NULL AND output_s3_key IS NULL)),
  CONSTRAINT agent_runs_succeeded_shape
    CHECK (outcome <> 'succeeded'
           OR (error_code IS NULL AND provider IS NOT NULL AND model_id IS NOT NULL
               AND input_s3_key IS NOT NULL AND output_s3_key IS NOT NULL
               AND input_tokens IS NOT NULL AND output_tokens IS NOT NULL AND attempts >= 1))
) PARTITION BY RANGE (id);
COMMENT ON TABLE ai.agent_runs IS
  'One row per call to the AI gateway: metadata only, payloads in S3 by key and hash; append-only, 13 months hot (data model 2.10, AI-ASSESS-08).';
COMMENT ON COLUMN ai.agent_runs.tenant_id IS 'class=internal';
COMMENT ON COLUMN ai.agent_runs.id IS 'class=internal';
COMMENT ON COLUMN ai.agent_runs.student_id IS 'class=internal';
COMMENT ON COLUMN ai.agent_runs.person_id IS 'class=internal';
COMMENT ON COLUMN ai.agent_runs.conversation_id IS 'class=internal';
COMMENT ON COLUMN ai.agent_runs.agent_config_version_id IS 'class=internal';
COMMENT ON COLUMN ai.agent_runs.purpose IS 'class=internal';
COMMENT ON COLUMN ai.agent_runs.caller_client_id IS 'class=internal';
COMMENT ON COLUMN ai.agent_runs.outcome IS 'class=internal';
COMMENT ON COLUMN ai.agent_runs.error_code IS 'class=internal';
COMMENT ON COLUMN ai.agent_runs.provider IS 'class=internal';
COMMENT ON COLUMN ai.agent_runs.model_id IS 'class=internal';
COMMENT ON COLUMN ai.agent_runs.inference_profile IS 'class=internal';
COMMENT ON COLUMN ai.agent_runs.inference_geo IS 'class=internal';
COMMENT ON COLUMN ai.agent_runs.input_s3_key IS 'class=internal';
COMMENT ON COLUMN ai.agent_runs.input_sha256 IS 'class=internal';
COMMENT ON COLUMN ai.agent_runs.input_bytes IS 'class=internal';
COMMENT ON COLUMN ai.agent_runs.output_s3_key IS 'class=internal';
COMMENT ON COLUMN ai.agent_runs.output_sha256 IS 'class=internal';
COMMENT ON COLUMN ai.agent_runs.output_bytes IS 'class=internal';
COMMENT ON COLUMN ai.agent_runs.input_tokens IS 'class=internal';
COMMENT ON COLUMN ai.agent_runs.output_tokens IS 'class=internal';
COMMENT ON COLUMN ai.agent_runs.attempts IS 'class=internal';
COMMENT ON COLUMN ai.agent_runs.latency_ms IS 'class=internal';
COMMENT ON COLUMN ai.agent_runs.correlation_id IS 'class=internal';
COMMENT ON COLUMN ai.agent_runs.created_at IS 'class=internal';

-- The tenant branch and the student branch of the readers' policies (DM-6)
-- each need an index that leads with their column.
CREATE INDEX agent_runs_tenant_idx ON ai.agent_runs (tenant_id, id);
CREATE INDEX agent_runs_student_idx ON ai.agent_runs (student_id, id);

-- Append-only (D8): no change and no delete, by any role, the owner
-- included. The row trigger is cloned to every partition; the TRUNCATE
-- guard is not, so ai.maintain_partitions() adds it to each new child.
CREATE TRIGGER append_only_row BEFORE UPDATE OR DELETE ON ai.agent_runs
  FOR EACH ROW EXECUTE FUNCTION app.refuse_append_only_change();
CREATE TRIGGER append_only_truncate BEFORE TRUNCATE ON ai.agent_runs
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();

ALTER TABLE ai.agent_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai.agent_runs FORCE ROW LEVEL SECURITY;

-- The gateway writes a run only in the tenant scope it set from the
-- verified caller, bound to the acting person (NULL for service work), and
-- a student run only for the student's own session (see the header).
CREATE POLICY gw_insert ON ai.agent_runs FOR INSERT TO app_ai_gateway
  WITH CHECK (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[])
              AND person_id IS NOT DISTINCT FROM (SELECT app.person_id())
              AND (student_id IS NULL OR student_id = (SELECT app.person_id())));

-- ---------------------------------------------------------------------------
-- Grants (they must match apps/api/src/platform/db/checks/rls-manifest.ts)
-- ---------------------------------------------------------------------------

GRANT USAGE ON SCHEMA ai TO app_ai_gateway;
-- Without created_at: the record time is the database's, not the caller's.
GRANT INSERT (tenant_id, id, student_id, person_id, conversation_id, agent_config_version_id,
              purpose, caller_client_id, outcome, error_code, provider, model_id,
              inference_profile, inference_geo, input_s3_key, input_sha256, input_bytes,
              output_s3_key, output_sha256, output_bytes, input_tokens, output_tokens, attempts,
              latency_ms, correlation_id)
  ON ai.agent_runs TO app_ai_gateway;

-- ---------------------------------------------------------------------------
-- Partitions (D10): monthly by UUIDv7 id with pg_partman, 4 months ahead
-- ---------------------------------------------------------------------------

-- No default partition: an id outside every partition makes the insert fail
-- loudly; the partitions-ahead check alerts long before (D10). Children get
-- no privileges (pg_partman inherit_privileges is false by default, D3). No
-- pg_partman retention yet: the 13-month drop waits for the legal-hold check
-- (D10 drop rule 2), like notifications.deliveries.
SELECT partman.create_parent(
  p_parent_table := 'ai.agent_runs',
  p_control := 'id',
  p_interval := '1 month',
  p_premake := 4,
  p_default_table := false,
  p_time_encoder := 'partman.uuid7_time_encoder',
  p_time_decoder := 'partman.uuid7_time_decoder'
);

-- Adds the TRUNCATE guard to every child partition that lacks it and
-- returns how many it added (the same guard the security log partitions get).
CREATE FUNCTION ai.add_truncate_guards() RETURNS integer
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  child regclass;
  added integer := 0;
BEGIN
  FOR child IN
    SELECT i.inhrelid::regclass
      FROM pg_catalog.pg_inherits i
     WHERE i.inhparent = 'ai.agent_runs'::regclass
       AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger t
                        WHERE t.tgrelid = i.inhrelid AND t.tgname = 'append_only_truncate')
     ORDER BY 1
  LOOP
    EXECUTE pg_catalog.format(
      'CREATE TRIGGER append_only_truncate BEFORE TRUNCATE ON %s '
      'FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change()', child);
    added := added + 1;
  END LOOP;
  RETURN added;
END
$fn$;
REVOKE ALL ON FUNCTION ai.add_truncate_guards() FROM PUBLIC;

-- Keeps the run partitions ahead and guards new ones. Run as the table
-- owner by db:maintain (pg_cron in AWS, Milestone 1 task 10). Not
-- executable by app roles.
CREATE FUNCTION ai.maintain_partitions() RETURNS integer
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  PERFORM partman.run_maintenance(p_parent_table := 'ai.agent_runs');
  RETURN ai.add_truncate_guards();
END
$fn$;
REVOKE ALL ON FUNCTION ai.maintain_partitions() FROM PUBLIC;

SELECT ai.add_truncate_guards();
