--
-- PostgreSQL database dump
--

SET statement_timeout = 0;
SET lock_timeout = 0;
SET idle_in_transaction_session_timeout = 0;
SET transaction_timeout = 0;
SET client_encoding = 'UTF8';
SET standard_conforming_strings = on;
SELECT pg_catalog.set_config('search_path', '', false);
SET check_function_bodies = false;
SET xmloption = content;
SET client_min_messages = warning;
SET row_security = off;

--
-- Name: app; Type: SCHEMA; Schema: -; Owner: app_migrator
--

CREATE SCHEMA app;

ALTER SCHEMA app OWNER TO app_migrator;

--
-- Name: SCHEMA app; Type: COMMENT; Schema: -; Owner: app_migrator
--

COMMENT ON SCHEMA app IS 'Context functions and shared views (database design D9). No tables.';

--
-- Name: schema_migrations; Type: SCHEMA; Schema: -; Owner: app_migrator
--

CREATE SCHEMA schema_migrations;

ALTER SCHEMA schema_migrations OWNER TO app_migrator;

--
-- Name: SCHEMA schema_migrations; Type: COMMENT; Schema: -; Owner: app_migrator
--

COMMENT ON SCHEMA schema_migrations IS 'Migration history (D20). No grants to application roles.';

--
-- Name: btree_gist; Type: EXTENSION; Schema: -; Owner: -
--

CREATE EXTENSION IF NOT EXISTS btree_gist WITH SCHEMA public;

--
-- Name: EXTENSION btree_gist; Type: COMMENT; Schema: -; Owner: 
--

COMMENT ON EXTENSION btree_gist IS 'support for indexing common datatypes in GiST';

--
-- Name: pg_partman; Type: EXTENSION; Schema: -; Owner: -
--

CREATE EXTENSION IF NOT EXISTS pg_partman WITH SCHEMA partman;

--
-- Name: EXTENSION pg_partman; Type: COMMENT; Schema: -; Owner: 
--

COMMENT ON EXTENSION pg_partman IS 'Extension to manage partitioned tables by time or ID';

--
-- Name: vector; Type: EXTENSION; Schema: -; Owner: -
--

CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA public;

--
-- Name: EXTENSION vector; Type: COMMENT; Schema: -; Owner: 
--

COMMENT ON EXTENSION vector IS 'vector data type and ivfflat and hnsw access methods';

--
-- Name: uuidv7(); Type: FUNCTION; Schema: app; Owner: app_migrator
--

CREATE FUNCTION app.uuidv7() RETURNS uuid
    LANGUAGE sql PARALLEL SAFE
    RETURN uuidv7();

ALTER FUNCTION app.uuidv7() OWNER TO app_migrator;

--
-- Name: FUNCTION uuidv7(); Type: COMMENT; Schema: app; Owner: app_migrator
--

COMMENT ON FUNCTION app.uuidv7() IS 'UUIDv7 key generator (D1): wrapper over the PostgreSQL 18 built-in.';

SET default_table_access_method = heap;

--
-- Name: applied; Type: TABLE; Schema: schema_migrations; Owner: app_migrator
--

CREATE TABLE schema_migrations.applied (
    version text NOT NULL,
    name text NOT NULL,
    folder text NOT NULL,
    phase text NOT NULL,
    checksum text NOT NULL,
    applied_at timestamp with time zone DEFAULT now() NOT NULL,
    applied_by text DEFAULT CURRENT_USER NOT NULL,
    CONSTRAINT applied_phase_check CHECK ((phase = ANY (ARRAY['pre'::text, 'post'::text])))
);

ALTER TABLE schema_migrations.applied OWNER TO app_migrator;

--
-- Name: applied applied_pkey; Type: CONSTRAINT; Schema: schema_migrations; Owner: app_migrator
--

ALTER TABLE ONLY schema_migrations.applied
    ADD CONSTRAINT applied_pkey PRIMARY KEY (version);

--
-- Name: SCHEMA app; Type: ACL; Schema: -; Owner: app_migrator
--

GRANT USAGE ON SCHEMA app TO app_api;
GRANT USAGE ON SCHEMA app TO app_api_hq;
GRANT USAGE ON SCHEMA app TO app_worker;
GRANT USAGE ON SCHEMA app TO app_ai_gateway;
GRANT USAGE ON SCHEMA app TO app_ai_tutor;
GRANT USAGE ON SCHEMA app TO app_ai_grader;
GRANT USAGE ON SCHEMA app TO app_scoring;
GRANT USAGE ON SCHEMA app TO app_ai_ingest;
GRANT USAGE ON SCHEMA app TO app_outbox_relay;
GRANT USAGE ON SCHEMA app TO app_audit_sealer;
GRANT USAGE ON SCHEMA app TO app_audit_reader;
GRANT USAGE ON SCHEMA app TO app_reporting;
GRANT USAGE ON SCHEMA app TO app_consistency;
GRANT USAGE ON SCHEMA app TO app_refdata_sync;

--
-- Name: FUNCTION uuidv7(); Type: ACL; Schema: app; Owner: app_migrator
--

REVOKE ALL ON FUNCTION app.uuidv7() FROM PUBLIC;
GRANT ALL ON FUNCTION app.uuidv7() TO app_api;
GRANT ALL ON FUNCTION app.uuidv7() TO app_api_hq;
GRANT ALL ON FUNCTION app.uuidv7() TO app_worker;
GRANT ALL ON FUNCTION app.uuidv7() TO app_ai_gateway;
GRANT ALL ON FUNCTION app.uuidv7() TO app_ai_tutor;
GRANT ALL ON FUNCTION app.uuidv7() TO app_ai_grader;
GRANT ALL ON FUNCTION app.uuidv7() TO app_scoring;
GRANT ALL ON FUNCTION app.uuidv7() TO app_ai_ingest;
GRANT ALL ON FUNCTION app.uuidv7() TO app_outbox_relay;
GRANT ALL ON FUNCTION app.uuidv7() TO app_audit_sealer;
GRANT ALL ON FUNCTION app.uuidv7() TO app_audit_reader;
GRANT ALL ON FUNCTION app.uuidv7() TO app_reporting;
GRANT ALL ON FUNCTION app.uuidv7() TO app_consistency;
GRANT ALL ON FUNCTION app.uuidv7() TO app_refdata_sync;

--
-- Cluster roles (not part of pg_dump), app_* and fn_* only
--

-- app_ai_gateway LOGIN SET idle_in_transaction_session_timeout=60s, statement_timeout=15s, transaction_timeout=60s
-- app_ai_grader LOGIN SET idle_in_transaction_session_timeout=60s, statement_timeout=60s, transaction_timeout=300s
-- app_ai_ingest LOGIN SET idle_in_transaction_session_timeout=60s, statement_timeout=60s, transaction_timeout=300s
-- app_ai_tutor LOGIN SET idle_in_transaction_session_timeout=60s, statement_timeout=15s, transaction_timeout=60s
-- app_api LOGIN SET idle_in_transaction_session_timeout=60s, statement_timeout=15s, transaction_timeout=60s
-- app_api_hq LOGIN SET idle_in_transaction_session_timeout=60s, statement_timeout=15s, transaction_timeout=60s
-- app_audit_reader LOGIN SET idle_in_transaction_session_timeout=60s, statement_timeout=60s, transaction_timeout=300s
-- app_audit_sealer LOGIN SET idle_in_transaction_session_timeout=60s, statement_timeout=60s, transaction_timeout=300s
-- app_consistency LOGIN SET idle_in_transaction_session_timeout=60s, statement_timeout=300s, transaction_timeout=900s
-- app_migrator LOGIN CREATEROLE MEMBER OF app_ai_gateway [admin], app_ai_grader [admin], app_ai_ingest [admin], app_ai_tutor [admin], app_api [admin], app_api_hq [admin], app_audit_reader [admin], app_audit_sealer [admin], app_consistency [admin], app_outbox_relay [admin], app_refdata_sync [admin], app_reporting [admin], app_scoring [admin], app_worker [admin]
-- app_outbox_relay LOGIN SET idle_in_transaction_session_timeout=60s, statement_timeout=60s, transaction_timeout=300s
-- app_refdata_sync LOGIN SET idle_in_transaction_session_timeout=60s, statement_timeout=300s, transaction_timeout=900s
-- app_reporting LOGIN SET idle_in_transaction_session_timeout=60s, statement_timeout=300s, transaction_timeout=900s
-- app_scoring LOGIN SET idle_in_transaction_session_timeout=60s, statement_timeout=60s, transaction_timeout=300s
-- app_worker LOGIN SET idle_in_transaction_session_timeout=60s, statement_timeout=60s, transaction_timeout=300s
