#!/usr/bin/env bash
# Runs once, after the other init scripts. The superuser "postgres" may not log
# in over TCP (from the host or other containers): it is reachable only through
# the Unix socket inside the container, for example
#   docker compose --env-file .env -f docker/compose.yaml exec postgres psql -U postgres
# The rule goes first, because PostgreSQL uses the first pg_hba.conf line that matches.
set -euo pipefail

hba="$PGDATA/pg_hba.conf"
{
  echo '# IVU local stack: no TCP logins for the superuser (docker/postgres/init/03-hba.sh).'
  echo 'host all postgres all reject'
  cat "$hba"
} >"$hba.new"
mv "$hba.new" "$hba"
