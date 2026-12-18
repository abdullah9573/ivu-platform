-- Squawk self-test fixture (scripts/ci/squawk-migrations.sh), not a migration:
-- a concurrent index in a transactional file next to another statement. It
-- must fail with .squawk.toml (assume_in_transaction) for exactly the rule
-- ban-concurrent-index-creation-in-transaction. Squawk 2.75 does not flag a
-- lone concurrent index under that setting; our safety rule
-- concurrently-needs-no-transaction covers that case.
CREATE TABLE core.examples (a bigint);
CREATE INDEX CONCURRENTLY examples_a_idx ON core.examples (a);
