#!/usr/bin/env bash
# Lints the migrations with Squawk (database design D20). Files that start
# with "-- migration: no-transaction" run outside a transaction, so they are
# linted with .squawk-no-transaction.toml; all others with .squawk.toml
# (assume_in_transaction = true). Two self-tests prove the settings work.
# Usage: SQUAWK=/path/to/squawk bash scripts/ci/squawk-migrations.sh
set -euo pipefail

squawk="${SQUAWK:-squawk}"
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
db="$root/apps/api/db"
marker='-- migration: no-transaction'

transactional=()
no_transaction=()
for file in "$db"/migrations/*/*.sql; do
  if [[ "$(head -n 1 "$file")" == "$marker" ]]; then
    no_transaction+=("$file")
  else
    transactional+=("$file")
  fi
done

echo "Squawk: ${#transactional[@]} transactional file(s)"
"$squawk" --config "$db/.squawk.toml" "${transactional[@]}"

if ((${#no_transaction[@]} > 0)); then
  echo "Squawk: ${#no_transaction[@]} no-transaction file(s)"
  "$squawk" --config "$db/.squawk-no-transaction.toml" "${no_transaction[@]}"
fi

# Self-test 1: a lone concurrent index passes with the no-transaction settings.
"$squawk" --config "$db/.squawk-no-transaction.toml" "$db/squawk-fixtures/no-transaction-index.sql"

# Self-test 2: a concurrent index inside a transactional file fails with
# .squawk.toml for the right reason (not some other finding or a crash).
fixture="$db/squawk-fixtures/transactional-concurrent-index.sql"
if output="$("$squawk" --config "$db/.squawk.toml" --reporter gcc "$fixture" 2>&1)"; then
  echo 'Squawk self-test failed: .squawk.toml accepted CREATE INDEX CONCURRENTLY in a transaction' >&2
  exit 1
fi
if ! grep -q 'ban-concurrent-index-creation-in-transaction' <<<"$output"; then
  echo 'Squawk self-test failed: expected ban-concurrent-index-creation-in-transaction; got:' >&2
  echo "$output" >&2
  exit 1
fi
echo 'Squawk self-test passed.'
