#!/usr/bin/env bash
# Creates the website CMS's database and logins once (Milestone 1 task 33;
# docker/cms/compose.yaml). Safe to run again: existing roles and the
# database are kept, the grants are set again. Passwords are passed to psql
# as variables, never pasted into SQL text.
set -euo pipefail

psql -v ON_ERROR_STOP=1 --no-psqlrc -X -d postgres \
  -v migrator_password="$CMS_MIGRATOR_PASSWORD" \
  -v app_password="$CMS_APP_PASSWORD" <<'SQL'
SELECT 'CREATE ROLE cms_migrator LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS'
 WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'cms_migrator') \gexec
SELECT 'CREATE ROLE cms_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS'
 WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'cms_app') \gexec
ALTER ROLE cms_migrator PASSWORD :'migrator_password';
ALTER ROLE cms_app PASSWORD :'app_password';
SELECT 'CREATE DATABASE cms OWNER cms_migrator'
 WHERE NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = 'cms') \gexec
-- Only the two CMS logins reach the CMS database; neither reaches another.
REVOKE ALL ON DATABASE cms FROM PUBLIC;
GRANT CONNECT, TEMPORARY ON DATABASE cms TO cms_migrator, cms_app;
SQL

psql -v ON_ERROR_STOP=1 --no-psqlrc -X -d cms <<'SQL'
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO cms_app;
-- The run-time login reads and writes rows of every table the migrator
-- creates, and changes no schema.
ALTER DEFAULT PRIVILEGES FOR ROLE cms_migrator IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO cms_app;
ALTER DEFAULT PRIVILEGES FOR ROLE cms_migrator IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO cms_app;
SQL
