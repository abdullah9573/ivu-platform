#!/usr/bin/env bash
# Runs once, after 01-databases.sh. Creates the extensions the database design
# needs in the application database, as the superuser (on Aurora the master
# user, a member of rds_superuser, does this):
#   vector      pgvector (AI retrieval)
#   btree_gist  exclusion constraints on ranges with equality columns
#   pg_partman  partition management (D10), in its own schema "partman"
# uuidv7() is built into PostgreSQL 18, so it needs no extension (D1).
set -euo pipefail

psql -v ON_ERROR_STOP=1 --no-psqlrc --username "$POSTGRES_USER" --dbname "$IVU_APP_DB" <<'SQL'
CREATE EXTENSION IF NOT EXISTS vector;
CREATE EXTENSION IF NOT EXISTS btree_gist;

CREATE SCHEMA IF NOT EXISTS partman;
CREATE EXTENSION IF NOT EXISTS pg_partman SCHEMA partman;

-- pg_partman's documented grants, so migrations (run as app_migrator) can
-- register partitioned tables and run maintenance.
GRANT ALL ON SCHEMA partman TO app_migrator;
GRANT ALL ON ALL TABLES IN SCHEMA partman TO app_migrator;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA partman TO app_migrator;
GRANT EXECUTE ON ALL PROCEDURES IN SCHEMA partman TO app_migrator;
SQL
