#!/usr/bin/env bash
# Runs once, when the data volume is empty (docker-entrypoint-initdb.d).
# Creates the three databases, the migrator login and the Keycloak and
# OpenFGA service logins for their own databases:
#   ivu       owned by app_migrator (migrations only, ADR-009 and D17)
#   keycloak  owned by keycloak (Keycloak's own schema)
#   openfga   owned by openfga (OpenFGA's own schema)
# Application login roles (app_api, app_worker, ...) are NOT created here:
# they come only from migrations (Milestone 0 task 7), so they match production.
# Passwords come from the git-ignored .env file through the container
# environment and are passed to psql as variables, never pasted into SQL text.
set -euo pipefail

psql -v ON_ERROR_STOP=1 --no-psqlrc --username "$POSTGRES_USER" --dbname postgres \
  -v app_db="$IVU_APP_DB" \
  -v migrator_password="$APP_MIGRATOR_PASSWORD" \
  -v keycloak_password="$KEYCLOAK_DB_PASSWORD" \
  -v openfga_password="$OPENFGA_DB_PASSWORD" <<'SQL'
-- Bootstrap logins. None is a superuser or has BYPASSRLS; none can create
-- databases. app_migrator has CREATEROLE (decision log, 2026-12-17) because the
-- D17 login roles and the fn_* owner roles come only from migrations. Since
-- PostgreSQL 16, CREATEROLE manages only roles it created and cannot grant
-- SUPERUSER, BYPASSRLS or REPLICATION, which app_migrator does not have.
CREATE ROLE app_migrator LOGIN NOSUPERUSER NOCREATEDB CREATEROLE NOREPLICATION NOBYPASSRLS
  PASSWORD :'migrator_password';
CREATE ROLE keycloak LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS
  PASSWORD :'keycloak_password';
CREATE ROLE openfga LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS
  PASSWORD :'openfga_password';

CREATE DATABASE :"app_db" OWNER app_migrator;
CREATE DATABASE keycloak OWNER keycloak;
CREATE DATABASE openfga OWNER openfga;

-- Each login reaches only its own database; nobody but the superuser
-- reaches the maintenance database "postgres".
REVOKE ALL ON DATABASE :"app_db", keycloak, openfga FROM PUBLIC;
REVOKE CONNECT ON DATABASE postgres FROM PUBLIC;
GRANT CONNECT, TEMPORARY ON DATABASE :"app_db" TO app_migrator;
GRANT CONNECT, TEMPORARY ON DATABASE keycloak TO keycloak;
GRANT CONNECT, TEMPORARY ON DATABASE openfga TO openfga;
SQL
