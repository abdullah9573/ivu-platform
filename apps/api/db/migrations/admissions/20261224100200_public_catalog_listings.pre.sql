-- The public catalog read model (Milestone 1 task 22c; CMS-ADM-01;
-- database design D2, D3, D19; decision log 2026-12-23, option A chosen by
-- the owner on PR #87). The functions are in 20261224100100.
--
-- admissions.public_catalog_listings (kind G: no tenant scope, no personal
-- data) holds one row per published catalog entry whose window has not
-- ended, with the columns the public readers of tasks 22 and 22b already
-- returned to the API and nothing else: no draft or withdrawn entry, no
-- actor, no reason code. An entry published for a later start is listed
-- already (it was approved for publication); every reader keeps to the
-- window, as the readers of task 22 did. tenant_id here is a plain column
-- (the tenant that markets the entry, shown on the public page), not a
-- scope key, so the search indexes need not start with it (D3 holds it for
-- tenant tables only; the tenant table admissions.catalog_entries and its
-- RLS are untouched).
--
-- Writers: only fn_admissions_listing, through the sync trigger and the
-- repair. Readers: app_api (the public catalog routes).
--
-- migration-safety: allow GRANT, OWNER_TO -- reason: exact grants of the RLS manifest entry (app_api reads the read model; fn_admissions_listing writes it and reads published catalog entries through its one policy, D3) and the hand-over of the sync trigger to fn_admissions_listing

CREATE TABLE admissions.public_catalog_listings (
  entry_id uuid NOT NULL PRIMARY KEY,
  tenant_id uuid NOT NULL,
  -- Loose references (D9), as on the entry.
  program_version_id uuid NOT NULL,
  intake_id uuid NOT NULL,
  country_code text NOT NULL CONSTRAINT public_catalog_listings_country_format
    CHECK (country_code ~ '^[A-Z]{2}$'),
  delivery_mode text NOT NULL CONSTRAINT public_catalog_listings_mode_known
    CHECK (delivery_mode IN ('online', 'support_centre', 'hybrid')),
  -- The authorization the gate allowed at publication; the API compares
  -- it with the gate's answer now and never returns it (HEF-03).
  program_authorization_id uuid NOT NULL,
  published_from timestamptz NOT NULL,
  published_to timestamptz,
  synced_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT public_catalog_listings_window_order
    CHECK (published_to IS NULL OR published_to > published_from)
);
COMMENT ON TABLE admissions.public_catalog_listings IS
  'Public catalog read model: the published catalog entries, kept in step by a trigger, with the search indexes (CMS-ADM-01; task 22c).';
COMMENT ON COLUMN admissions.public_catalog_listings.entry_id IS 'class=public';
COMMENT ON COLUMN admissions.public_catalog_listings.tenant_id IS 'class=public';
COMMENT ON COLUMN admissions.public_catalog_listings.program_version_id IS 'class=public';
COMMENT ON COLUMN admissions.public_catalog_listings.intake_id IS 'class=public';
COMMENT ON COLUMN admissions.public_catalog_listings.country_code IS 'class=public';
COMMENT ON COLUMN admissions.public_catalog_listings.delivery_mode IS 'class=public';
COMMENT ON COLUMN admissions.public_catalog_listings.program_authorization_id IS 'class=internal';
COMMENT ON COLUMN admissions.public_catalog_listings.published_from IS 'class=public';
COMMENT ON COLUMN admissions.public_catalog_listings.published_to IS 'class=public';
COMMENT ON COLUMN admissions.public_catalog_listings.synced_at IS 'class=internal';

-- Search indexes (D19: keyset pages end in the id). Level, subject and
-- program-name words are curriculum facts (D9: no join across module
-- schemas): the API resolves them to program versions through the
-- curriculum indexes (the name search uses programs_name_search_idx) and
-- filters here on program_version_id. Country and delivery mode are the
-- entry's own. The table is new and empty, so plain CREATE INDEX holds no
-- lock worth a no-transaction file.
CREATE INDEX public_catalog_listings_program_idx
  ON admissions.public_catalog_listings (program_version_id, entry_id);
CREATE INDEX public_catalog_listings_country_idx
  ON admissions.public_catalog_listings (country_code, entry_id);
CREATE INDEX public_catalog_listings_mode_idx
  ON admissions.public_catalog_listings (delivery_mode, entry_id);

-- The read model's owner sees published entries only, like the public
-- readers' owner (20261222130310).
CREATE POLICY catalog_entries_listing_select ON admissions.catalog_entries FOR SELECT
  TO fn_admissions_listing
  USING (status = 'published');

-- In step in the same transaction: publishing adds the listing, withdrawing
-- removes it. Drafts never fire them.
CREATE TRIGGER sync_public_catalog_listing AFTER INSERT ON admissions.catalog_entries
  FOR EACH ROW WHEN (NEW.status = 'published')
  EXECUTE FUNCTION admissions.sync_public_catalog_listing();
CREATE TRIGGER sync_public_catalog_listing_change AFTER UPDATE ON admissions.catalog_entries
  FOR EACH ROW WHEN (OLD.status = 'published' OR NEW.status = 'published')
  EXECUTE FUNCTION admissions.sync_public_catalog_listing();

-- ---------------------------------------------------------------------------
-- Grants (they must match apps/api/src/platform/db/checks/rls-manifest.ts)
-- ---------------------------------------------------------------------------

GRANT USAGE ON SCHEMA admissions TO fn_admissions_listing;
GRANT SELECT ON admissions.catalog_entries TO fn_admissions_listing;
GRANT SELECT ON admissions.public_catalog_listings TO app_api;
GRANT SELECT, INSERT, DELETE ON admissions.public_catalog_listings TO fn_admissions_listing;
GRANT UPDATE (program_version_id, intake_id, country_code, delivery_mode,
              program_authorization_id, published_from, published_to, synced_at)
  ON admissions.public_catalog_listings TO fn_admissions_listing;

-- The sync trigger runs as fn_admissions_listing from now on.
GRANT CREATE ON SCHEMA admissions TO fn_admissions_listing;
ALTER FUNCTION admissions.sync_public_catalog_listing() OWNER TO fn_admissions_listing;
REVOKE CREATE ON SCHEMA admissions FROM fn_admissions_listing;
