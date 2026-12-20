-- Languages, and the immutable-row guard on every ref table (database
-- design D2 kind R, D23; data model 2.1; REG-03; Milestone 1 task 1).
-- Rows come only from the reviewed files in apps/api/refdata/, applied by
-- app_refdata_sync (`pnpm --filter @ivu/api refdata:apply`); app roles read.

CREATE TABLE ref.languages (
  -- BCP 47: a primary language subtag, then optional subtags (en, ar, pt-BR).
  code text PRIMARY KEY
    CONSTRAINT languages_code_format CHECK (code ~ '^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$'),
  name text NOT NULL
    CONSTRAINT languages_name_shape CHECK (char_length(name) BETWEEN 1 AND 200 AND name !~ '[[:cntrl:]]'),
  -- REG-03: right-to-left scripts change the layout, not only the text.
  direction text NOT NULL CONSTRAINT languages_direction_known CHECK (direction IN ('ltr', 'rtl')),
  created_at timestamptz NOT NULL DEFAULT now()
);
COMMENT ON TABLE ref.languages IS 'BCP 47 languages and their writing direction (03 §2.1, REG-03).';
COMMENT ON COLUMN ref.languages.code IS 'class=public';
COMMENT ON COLUMN ref.languages.name IS 'class=public';
COMMENT ON COLUMN ref.languages.direction IS 'class=public';
COMMENT ON COLUMN ref.languages.created_at IS 'class=internal';

-- Only names may change. A currency's minor unit or a country's default
-- currency never changes under existing amounts (D5).
CREATE TRIGGER refdata_immutable BEFORE UPDATE OR DELETE ON ref.currencies
  FOR EACH ROW EXECUTE FUNCTION app.refuse_refdata_change('name');
CREATE TRIGGER refdata_immutable BEFORE UPDATE OR DELETE ON ref.countries
  FOR EACH ROW EXECUTE FUNCTION app.refuse_refdata_change('name', 'default_timezone');
CREATE TRIGGER refdata_immutable BEFORE UPDATE OR DELETE ON ref.languages
  FOR EACH ROW EXECUTE FUNCTION app.refuse_refdata_change('name');

-- No TRUNCATE either (fix round 1, N6).
CREATE TRIGGER refdata_no_truncate BEFORE TRUNCATE ON ref.currencies
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_refdata_change();
CREATE TRIGGER refdata_no_truncate BEFORE TRUNCATE ON ref.countries
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_refdata_change();
CREATE TRIGGER refdata_no_truncate BEFORE TRUNCATE ON ref.languages
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_refdata_change();

-- migration-safety: allow GRANT -- reason: R tables are read by app roles and written only by app_refdata_sync (D2); exact grants are in the RLS manifest
GRANT SELECT ON ref.languages TO app_api, app_api_hq, app_worker;
GRANT SELECT, INSERT, UPDATE ON ref.languages TO app_refdata_sync;
