-- Territories: the administrative-area tree that territory rights (task 20,
-- FMS-03) are granted on (database design D2 kind R, D23; data model 2.4;
-- DB-19; Milestone 1 task 1). Authored in the control plane; until it
-- exists, in apps/api/refdata/territories.json, applied by app_refdata_sync,
-- which also writes the closure (every ancestor of every area), so overlap
-- by ancestry is one indexed lookup. A territory's place in the tree never
-- changes (rights were granted against it); only its name may.
--
-- Squawk: depth is a small bounded integer, not a key.
-- squawk-ignore-file prefer-bigint-over-int

-- migration-safety: allow SECURITY_DEFINER, OWNER_TO, GRANT -- reason: the child-row trigger function is a definer owned by the NOLOGIN fn_core_refdata, as are this module's registry of new parents and its functions (task 1, P-xmin, D9); the grants give that owner the registry and hand over ownership
-- migration-safety: allow AUDIT_SCHEMA -- reason: the text gate reads `BEFORE TRUNCATE ON`, `TG_OP IN ('DELETE', 'TRUNCATE')` and the trigger functions' `SELECT ... INTO` as unqualified DML or TRUNCATE in a file whose functions set search_path; every table is schema-qualified and nothing touches the audit schema
CREATE SCHEMA franchise;
COMMENT ON SCHEMA franchise IS 'Franchise network: territories (D2 kind R) and, later, applications, agreements and rights (T).';

CREATE TABLE franchise.territories (
  id uuid PRIMARY KEY,
  country_code text NOT NULL CONSTRAINT territories_country_format CHECK (country_code ~ '^[A-Z]{2}$'),
  parent_id uuid REFERENCES franchise.territories (id),
  -- ISO 3166-2 or a national code; the country itself uses its country code.
  area_code text NOT NULL CONSTRAINT territories_area_format CHECK (area_code ~ '^[A-Z0-9][A-Z0-9-]{0,15}$'),
  level text NOT NULL CONSTRAINT territories_level_known CHECK (level IN ('country', 'region', 'district', 'city')),
  name text NOT NULL
    CONSTRAINT territories_name_shape CHECK (char_length(name) BETWEEN 1 AND 200 AND name !~ '[[:cntrl:]]'),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT territories_area_unique UNIQUE (country_code, area_code),
  -- Exactly the country is a root.
  CONSTRAINT territories_root_is_country CHECK ((level = 'country') = (parent_id IS NULL))
);
COMMENT ON TABLE franchise.territories IS 'Administrative-area tree for territory rights (DB-19, FMS-03).';
COMMENT ON COLUMN franchise.territories.id IS 'class=public';
COMMENT ON COLUMN franchise.territories.country_code IS 'class=public';
COMMENT ON COLUMN franchise.territories.parent_id IS 'class=public';
COMMENT ON COLUMN franchise.territories.area_code IS 'class=public';
COMMENT ON COLUMN franchise.territories.level IS 'class=public';
COMMENT ON COLUMN franchise.territories.name IS 'class=public';
COMMENT ON COLUMN franchise.territories.created_at IS 'class=internal';
CREATE INDEX territories_parent_idx ON franchise.territories (parent_id);

CREATE TABLE franchise.territory_closure (
  ancestor_id uuid NOT NULL REFERENCES franchise.territories (id),
  descendant_id uuid NOT NULL REFERENCES franchise.territories (id),
  depth integer NOT NULL CONSTRAINT territory_closure_depth_range CHECK (depth BETWEEN 0 AND 10),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (ancestor_id, descendant_id),
  CONSTRAINT territory_closure_self CHECK ((depth = 0) = (ancestor_id = descendant_id))
);
COMMENT ON TABLE franchise.territory_closure IS 'Every ancestor of every territory, with the distance (03 §2.4).';
COMMENT ON COLUMN franchise.territory_closure.ancestor_id IS 'class=public';
COMMENT ON COLUMN franchise.territory_closure.descendant_id IS 'class=public';
COMMENT ON COLUMN franchise.territory_closure.depth IS 'class=public';
COMMENT ON COLUMN franchise.territory_closure.created_at IS 'class=internal';
CREATE INDEX territory_closure_descendant_idx ON franchise.territory_closure (descendant_id);

CREATE TRIGGER refdata_immutable BEFORE UPDATE OR DELETE ON franchise.territories
  FOR EACH ROW EXECUTE FUNCTION app.refuse_refdata_change('name');
CREATE TRIGGER refdata_immutable BEFORE UPDATE OR DELETE ON franchise.territory_closure
  FOR EACH ROW EXECUTE FUNCTION app.refuse_refdata_change();

-- No TRUNCATE either (fix round 1, N6).
CREATE TRIGGER refdata_no_truncate BEFORE TRUNCATE ON franchise.territories
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_refdata_change();
CREATE TRIGGER refdata_no_truncate BEFORE TRUNCATE ON franchise.territory_closure
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_refdata_change();

-- A child row arrives only together with its parent (fix round 1, B1): a
-- row added later to an existing, approved parent (a band to an approved
-- grade scheme version, a location to an authorization) would change what
-- was approved. A child is accepted only in the transaction that inserted
-- its parent, as recorded in franchise.refdata_new_parents by the parent's insert
-- trigger (fix round 2, P-xmin: neither created_at, which a writer sets,
-- nor xmin, which any update of the parent moves, is a proof). Definer,
-- owned by fn_core_refdata, the only role that reads the registry. The
-- sync tool refuses such a plan first; this is the wall behind it.
CREATE FUNCTION franchise.refuse_late_child_row() RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_is_new boolean;
BEGIN
  CASE TG_TABLE_NAME
    WHEN 'territory_closure' THEN
      v_is_new := franchise.refdata_parent_is_new('franchise.territories', NEW.descendant_id);
  END CASE;
  IF v_is_new IS NOT TRUE THEN
    RAISE EXCEPTION 'refdata.child_of_existing_row: a franchise.% row is added only with a new parent; add a new version', TG_TABLE_NAME
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION franchise.refuse_late_child_row() IS
  'Child rows of approved reference rows arrive only with a new parent (task 1, B1).';
-- A trigger function: triggers run it without an EXECUTE check.
REVOKE ALL ON FUNCTION franchise.refuse_late_child_row() FROM PUBLIC;
CREATE TRIGGER refdata_child_with_parent BEFORE INSERT ON franchise.territory_closure
  FOR EACH ROW EXECUTE FUNCTION franchise.refuse_late_child_row();

-- Kind R (D2): app roles read; only app_refdata_sync writes, without DELETE.
-- migration-safety: allow GRANT -- reason: R tables are read by app roles and written only by app_refdata_sync (D2); exact grants are in the RLS manifest
GRANT USAGE ON SCHEMA franchise TO app_api, app_api_hq, app_worker, app_refdata_sync;
GRANT SELECT ON franchise.territories, franchise.territory_closure TO app_api, app_api_hq, app_worker;
GRANT SELECT, INSERT, UPDATE ON franchise.territories, franchise.territory_closure TO app_refdata_sync;

-- ---------------------------------------------------------------------------
-- Parents inserted in this transaction (fix rounds 2 and 4, P-xmin, D9)
-- ---------------------------------------------------------------------------
-- A child row is accepted only in the transaction that inserted its parent.
-- Each parent table records every inserted row here, keyed by the inserting
-- transaction, through a definer trigger owned by the NOLOGIN
-- fn_core_refdata, the only role with a grant on this table: no writer can
-- forge an entry, and an UPDATE of a parent writes none. The registry is
-- this module's own, so a reference-data transaction writes only this
-- schema (D9). It is created after the grants above, so no login role
-- reads it. Rows of transactions that have ended are removed by the next
-- insert.
--
-- A new parent table in a later migration needs a register trigger too.
-- These functions belong to fn_core_refdata after the handover below, and
-- CREATE TRIGGER needs EXECUTE on the function, which a migration cannot
-- grant to app_migrator (the migration-safety check forbids app_migrator
-- in any grant). So that migration creates a new register trigger function
-- in this schema with the same body, creates its trigger, and then hands
-- the function over, as this file does.
-- A new child table also needs its own child-trigger function: the
-- existing refuse_late_child_row() of this schema belongs to
-- fn_core_refdata and a migration cannot replace it. A parent table in a
-- new module schema needs that schema's own registry table, register
-- function and check function, like this block (D9).
CREATE TABLE franchise.refdata_new_parents (
  txid xid8 NOT NULL,
  parent_table text NOT NULL CONSTRAINT refdata_new_parents_table_format
    CHECK (parent_table ~ '^[a-z_]+\.[a-z_]+$'),
  parent_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (txid, parent_table, parent_id)
);
COMMENT ON TABLE franchise.refdata_new_parents IS
  'Reference parents inserted per transaction, for the child-row wall (task 1, P-xmin).';
COMMENT ON COLUMN franchise.refdata_new_parents.txid IS 'class=internal';
COMMENT ON COLUMN franchise.refdata_new_parents.parent_table IS 'class=internal';
COMMENT ON COLUMN franchise.refdata_new_parents.parent_id IS 'class=internal';
COMMENT ON COLUMN franchise.refdata_new_parents.created_at IS 'class=internal';

CREATE FUNCTION franchise.refdata_register_parent() RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  DELETE FROM franchise.refdata_new_parents r
   WHERE r.txid < pg_catalog.pg_snapshot_xmin(pg_catalog.pg_current_snapshot());
  INSERT INTO franchise.refdata_new_parents (txid, parent_table, parent_id)
  VALUES (pg_catalog.pg_current_xact_id(), TG_TABLE_SCHEMA || '.' || TG_TABLE_NAME, NEW.id)
  ON CONFLICT DO NOTHING;
  RETURN NULL;
END
$fn$;
COMMENT ON FUNCTION franchise.refdata_register_parent() IS
  'Records a reference parent inserted in this transaction (task 1, P-xmin).';
-- A trigger function: triggers run it without an EXECUTE check.
REVOKE ALL ON FUNCTION franchise.refdata_register_parent() FROM PUBLIC;

-- Whether a parent was inserted in this transaction; called only by
-- franchise.refuse_late_child_row(), which runs as the same owner.
CREATE FUNCTION franchise.refdata_parent_is_new(p_table text, p_id uuid) RETURNS boolean
  LANGUAGE sql
  STABLE
  SET search_path = pg_catalog, pg_temp
  RETURN EXISTS (SELECT 1 FROM franchise.refdata_new_parents r
                  WHERE r.txid = pg_catalog.pg_current_xact_id()
                    AND r.parent_table = p_table AND r.parent_id = p_id);
COMMENT ON FUNCTION franchise.refdata_parent_is_new(text, uuid) IS
  'True when the reference parent was inserted in this transaction (task 1, P-xmin).';
REVOKE ALL ON FUNCTION franchise.refdata_parent_is_new(text, uuid) FROM PUBLIC;

CREATE TRIGGER refdata_register_parent AFTER INSERT ON franchise.territories
  FOR EACH ROW EXECUTE FUNCTION franchise.refdata_register_parent();

-- Handover to fn_core_refdata, after this module's triggers exist.
GRANT USAGE ON SCHEMA franchise TO fn_core_refdata;
GRANT SELECT, INSERT, DELETE ON franchise.refdata_new_parents TO fn_core_refdata;
GRANT CREATE ON SCHEMA franchise TO fn_core_refdata;
ALTER FUNCTION franchise.refdata_register_parent() OWNER TO fn_core_refdata;
ALTER FUNCTION franchise.refdata_parent_is_new(text, uuid) OWNER TO fn_core_refdata;
ALTER FUNCTION franchise.refuse_late_child_row() OWNER TO fn_core_refdata;
REVOKE CREATE ON SCHEMA franchise FROM fn_core_refdata;
