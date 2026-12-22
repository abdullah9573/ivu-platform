-- migration: no-transaction
-- The catalog's text search on program names (task 22b): the built-in
-- `simple` configuration (no stemming, no extension), matched with prefix
-- queries such as `comput:*`. The expression must stay exactly as the
-- search writes it (admissions catalog program-facts) for the index to be
-- used (D20: CONCURRENTLY on an existing table).
CREATE INDEX CONCURRENTLY programs_name_search_idx
  ON curriculum.programs USING gin (to_tsvector('simple'::regconfig, name));
