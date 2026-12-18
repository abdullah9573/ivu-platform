-- Global reference data (database design D2 kind R, D5; 03 §2.1; Milestone 0
-- task 8). Authored in the control plane and pushed to every cell with the
-- same keys (D23), so the only writer is app_refdata_sync; app roles read.
-- No rows are seeded here: the control plane pushes them.
--
-- Codes are text with a format CHECK instead of char(n), which pads with
-- blanks (03 §2.1, updated with this task).

CREATE SCHEMA ref;
COMMENT ON SCHEMA ref IS 'Global reference data (D2 kind R), written only by app_refdata_sync.';

CREATE TABLE ref.currencies (
  code text PRIMARY KEY CONSTRAINT currencies_code_format CHECK (code ~ '^[A-Z]{3}$'),
  name text NOT NULL CONSTRAINT currencies_name_present CHECK (name <> ''),
  -- Squawk: minor_unit_exponent is 0 to 4 (D5), not a key.
  -- squawk-ignore prefer-bigint-over-smallint
  minor_unit_exponent smallint NOT NULL
    CONSTRAINT currencies_exponent_range CHECK (minor_unit_exponent BETWEEN 0 AND 4),
  created_at timestamptz NOT NULL DEFAULT now()
);
COMMENT ON TABLE ref.currencies IS 'ISO 4217 currencies and their minor units (D5).';
COMMENT ON COLUMN ref.currencies.code IS 'class=public';
COMMENT ON COLUMN ref.currencies.name IS 'class=public';
COMMENT ON COLUMN ref.currencies.minor_unit_exponent IS 'class=public';
COMMENT ON COLUMN ref.currencies.created_at IS 'class=internal';

CREATE TABLE ref.countries (
  code text PRIMARY KEY CONSTRAINT countries_code_format CHECK (code ~ '^[A-Z]{2}$'),
  name text NOT NULL CONSTRAINT countries_name_present CHECK (name <> ''),
  default_currency text NOT NULL REFERENCES ref.currencies (code),
  default_timezone text NOT NULL CONSTRAINT countries_timezone_present CHECK (default_timezone <> ''),
  created_at timestamptz NOT NULL DEFAULT now()
);
COMMENT ON TABLE ref.countries IS 'ISO 3166-1 countries (03 §2.1).';
COMMENT ON COLUMN ref.countries.code IS 'class=public';
COMMENT ON COLUMN ref.countries.name IS 'class=public';
COMMENT ON COLUMN ref.countries.default_currency IS 'class=public';
COMMENT ON COLUMN ref.countries.default_timezone IS 'class=public';
COMMENT ON COLUMN ref.countries.created_at IS 'class=internal';
CREATE INDEX countries_default_currency_idx ON ref.countries (default_currency);

-- Read for the API, its HQ pool and the workers; write (no DELETE: rows are
-- replaced by new versions, never removed) only for the reference sync. The
-- tenancy function owner reads countries to check a new tenant's country.
-- migration-safety: allow GRANT -- reason: R tables are read by app roles and written only by app_refdata_sync (D2); exact grants are in the RLS manifest
GRANT USAGE ON SCHEMA ref TO app_api, app_api_hq, app_worker, app_refdata_sync, fn_core_tenancy;
GRANT SELECT ON ref.currencies, ref.countries TO app_api, app_api_hq, app_worker;
GRANT SELECT, INSERT, UPDATE ON ref.currencies, ref.countries TO app_refdata_sync;
GRANT SELECT ON ref.countries TO fn_core_tenancy;
