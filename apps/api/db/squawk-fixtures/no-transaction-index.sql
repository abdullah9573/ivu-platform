-- migration: no-transaction
-- Squawk self-test fixture (scripts/ci/squawk-migrations.sh), not a migration:
-- it must pass with .squawk-no-transaction.toml.
CREATE INDEX CONCURRENTLY examples_a_idx ON core.examples (a);
