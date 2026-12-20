-- Tax codes and their rate versions (database design D2 kind R, D5, D23;
-- data model 2.11; FINF-03, CMS-FIN-03; Milestone 1 task 1). Invoices (task
-- 18) keep the rate version they used, so a rate is never edited: a new
-- rate is a new version, and the old one is ended by setting valid_to once.
-- Each version records its rounding rule (per line or per invoice, and the
-- rounding mode), so tax stays re-derivable (FINF-03). Written only by
-- app_refdata_sync from apps/api/refdata/finance-tax.json; app roles read.
--
-- Squawk: a rate in basis points is a small bounded integer, not a key.
-- squawk-ignore-file prefer-bigint-over-int

CREATE SCHEMA finance;
COMMENT ON SCHEMA finance IS 'Finance: tax reference data (D2 kind R) and, later, fees, invoices and the ledger (T).';

CREATE TABLE finance.tax_codes (
  id uuid PRIMARY KEY,
  -- A country (XA) or a subdivision (XA-01).
  jurisdiction text NOT NULL
    CONSTRAINT tax_codes_jurisdiction_format CHECK (jurisdiction ~ '^[A-Z]{2}(-[A-Z0-9]{1,3})?$'),
  code text NOT NULL CONSTRAINT tax_codes_code_format CHECK (code ~ '^[a-z][a-z0-9_]{0,63}$'),
  description text NOT NULL
    CONSTRAINT tax_codes_description_shape CHECK (char_length(description) BETWEEN 1 AND 2000),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT tax_codes_code_unique UNIQUE (jurisdiction, code)
);
COMMENT ON TABLE finance.tax_codes IS 'Tax codes per jurisdiction (03 §2.11).';
COMMENT ON COLUMN finance.tax_codes.id IS 'class=public';
COMMENT ON COLUMN finance.tax_codes.jurisdiction IS 'class=public';
COMMENT ON COLUMN finance.tax_codes.code IS 'class=public';
COMMENT ON COLUMN finance.tax_codes.description IS 'class=public';
COMMENT ON COLUMN finance.tax_codes.created_at IS 'class=internal';

CREATE TABLE finance.tax_rate_versions (
  id uuid PRIMARY KEY,
  tax_code_id uuid NOT NULL REFERENCES finance.tax_codes (id),
  -- Basis points: 1,000 bp = 10 % (no floating point, D5).
  rate_bp integer NOT NULL CONSTRAINT tax_rate_versions_rate_range CHECK (rate_bp BETWEEN 0 AND 10000),
  rounding_scope text NOT NULL CONSTRAINT tax_rate_versions_scope_known CHECK (rounding_scope IN ('line', 'invoice')),
  rounding_mode text NOT NULL CONSTRAINT tax_rate_versions_mode_known CHECK (rounding_mode IN ('half_up', 'half_even')),
  valid_from date NOT NULL,
  valid_to date,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT tax_rate_versions_valid_range CHECK (valid_to IS NULL OR valid_to > valid_from),
  -- One rate per code on any day (03 §0, Validity).
  CONSTRAINT tax_rate_versions_no_overlap EXCLUDE USING gist (
    tax_code_id WITH =, daterange(valid_from, valid_to) WITH &&)
);
COMMENT ON TABLE finance.tax_rate_versions IS 'Tax rates over time with their rounding rule; never edited (FINF-03).';
COMMENT ON COLUMN finance.tax_rate_versions.id IS 'class=public';
COMMENT ON COLUMN finance.tax_rate_versions.tax_code_id IS 'class=public';
COMMENT ON COLUMN finance.tax_rate_versions.rate_bp IS 'class=public';
COMMENT ON COLUMN finance.tax_rate_versions.rounding_scope IS 'class=public';
COMMENT ON COLUMN finance.tax_rate_versions.rounding_mode IS 'class=public';
COMMENT ON COLUMN finance.tax_rate_versions.valid_from IS 'class=public';
COMMENT ON COLUMN finance.tax_rate_versions.valid_to IS 'class=public';
COMMENT ON COLUMN finance.tax_rate_versions.created_at IS 'class=internal';

CREATE TRIGGER refdata_immutable BEFORE UPDATE OR DELETE ON finance.tax_codes
  FOR EACH ROW EXECUTE FUNCTION app.refuse_refdata_change('description');
CREATE TRIGGER refdata_immutable BEFORE UPDATE OR DELETE ON finance.tax_rate_versions
  FOR EACH ROW EXECUTE FUNCTION app.refuse_refdata_change('valid_to:once');

-- No TRUNCATE either (fix round 1, N6).
CREATE TRIGGER refdata_no_truncate BEFORE TRUNCATE ON finance.tax_codes
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_refdata_change();
CREATE TRIGGER refdata_no_truncate BEFORE TRUNCATE ON finance.tax_rate_versions
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_refdata_change();

-- Kind R (D2): app roles read; only app_refdata_sync writes, without DELETE.
-- migration-safety: allow GRANT -- reason: R tables are read by app roles and written only by app_refdata_sync (D2); exact grants are in the RLS manifest
GRANT USAGE ON SCHEMA finance TO app_api, app_api_hq, app_worker, app_refdata_sync;
GRANT SELECT ON finance.tax_codes, finance.tax_rate_versions TO app_api, app_api_hq, app_worker;
GRANT SELECT, INSERT, UPDATE ON finance.tax_codes, finance.tax_rate_versions TO app_refdata_sync;
