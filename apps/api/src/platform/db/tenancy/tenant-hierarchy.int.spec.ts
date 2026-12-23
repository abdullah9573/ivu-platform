import { sql } from 'drizzle-orm';
import type pg from 'pg';
import { checkFunctionGrants, checkRlsManifest } from '../checks/database-checks.js';
import { ADVISORY_LOCK_NAMESPACE, ADVISORY_LOCK_KEYS } from '../advisory-locks.js';
import type { DatabaseClients } from '../clients.js';
import { withTransactionContext } from '../context/transaction-context.js';
import { HQ_TENANT_ID } from '../hq-tenant.js';
import { LOGIN_ROLES } from '../roles.js';
import { checkCrossTenantIsolation } from '../testing/cross-tenant-kit.js';
import {
  closureRows,
  createTenant,
  hqContext,
  renderTenantTableTemplate,
  scopeContext,
  subtreeOf,
} from '../testing/tenancy-fixtures.js';
import { connect, createTestClients } from '../testing/test-database.js';

// The tenant hierarchy (database design D2, D3, D7, D13; FMS-01, TEN-01,
// TEN-02; threat model TOP-1, TOP-3, PG-5, PG-6). Fixtures live in
// scratch_tenancy, a copy of the migrated database. Country codes are ISO
// user-assigned codes (XA, XB, XC) and the currency is XTS (ISO "testing").

const DB = 'scratch_tenancy';
const TREE_TABLES = ['core.tenants', 'core.tenant_parents', 'core.tenant_closure'] as const;
/**
 * The roles with a grant on the tenant tables, plus one without. The sibling
 * cases run the kit as every login role (D17); the other directions use
 * these to keep the suite fast.
 */
const FOCUS_ROLES = ['app_api', 'app_api_hq', 'app_worker'] as const;

function errorCode(error: unknown): string | undefined {
  let current: unknown = error;
  while (current instanceof Error) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === 'string') return code;
    current = current.cause;
  }
  return undefined;
}

async function codeOf(promise: Promise<unknown>): Promise<string | undefined> {
  return promise.then(
    () => 'no error',
    (error: unknown) => errorCode(error),
  );
}

describe('tenant hierarchy (D13, FMS-01)', () => {
  let hq: DatabaseClients;
  let api: DatabaseClients;
  let migrator: pg.Client;
  let region1: string;
  let region2: string;
  let country1: string;
  let country2: string;
  let country3: string;

  beforeAll(async () => {
    const sync = await connect('app_refdata_sync', DB);
    try {
      await sync.query(`
        INSERT INTO ref.currencies (code, name, minor_unit_exponent) VALUES ('XTS', 'Test currency', 2)
          ON CONFLICT DO NOTHING;
        INSERT INTO ref.countries (code, name, default_currency, default_timezone) VALUES
          ('XA', 'Example Country A', 'XTS', 'UTC'),
          ('XB', 'Example Country B', 'XTS', 'UTC'),
          ('XC', 'Example Country C', 'XTS', 'UTC')
          ON CONFLICT DO NOTHING;`);
    } finally {
      await sync.end();
    }
    hq = createTestClients('app_api_hq', DB);
    api = createTestClients('app_api', DB);
    migrator = await connect('app_migrator', DB);
    region1 = await createTenant(hq, {
      type: 'region',
      parentId: HQ_TENANT_ID,
      name: 'Region One',
    });
    region2 = await createTenant(hq, {
      type: 'region',
      parentId: HQ_TENANT_ID,
      name: 'Region Two',
    });
    country1 = await createTenant(hq, {
      type: 'country',
      parentId: region1,
      name: 'Country A',
      countryCode: 'XA',
      timezone: 'Asia/Karachi',
    });
    country2 = await createTenant(hq, {
      type: 'country',
      parentId: region1,
      name: 'Country B',
      countryCode: 'XB',
    });
    country3 = await createTenant(hq, {
      type: 'country',
      parentId: region2,
      name: 'Country C',
      countryCode: 'XC',
    });
  });

  afterAll(async () => {
    await hq.close();
    await api.close();
    await migrator.end();
  });

  /** The closure must equal the transitive closure of the current parents. */
  async function expectClosureMatchesParents(): Promise<void> {
    const derived = await api.writer.execute<{ row: string }>(sql`
      WITH RECURSIVE up(descendant_id, ancestor_id, depth) AS (
        SELECT id, id, 0 FROM core.tenant_closure c
          JOIN (SELECT DISTINCT descendant_id AS id FROM core.tenant_closure) t ON t.id = c.descendant_id
         WHERE c.depth = 0
        UNION ALL
        SELECT up.descendant_id, p.parent_id, up.depth + 1
          FROM up JOIN core.tenant_parents p ON p.tenant_id = up.ancestor_id AND p.valid_to IS NULL
      )
      SELECT ancestor_id || '>' || descendant_id || ':' || depth AS row FROM up ORDER BY 1`);
    expect(await closureRows(api)).toEqual(derived.rows.map((row) => row.row));
  }

  describe('the HQ tenant and tenant creation', () => {
    it('has HQ as a real tenant row with only itself in its closure at depth 0 (D2)', async () => {
      const { rows } = await migrator.query<{ parents: number }>(
        'SELECT count(*)::int AS parents FROM core.tenant_parents WHERE tenant_id = $1',
        [HQ_TENANT_ID],
      );
      expect(rows[0]?.parents).toBe(0);
      const visible = await withTransactionContext(
        hq.writer,
        hqContext(),
        async (tx) =>
          (
            await tx.execute<{ id: string; type: string }>(
              sql`SELECT id, type FROM core.tenants WHERE type = 'hq'`,
            )
          ).rows,
      );
      expect(visible).toEqual([{ id: HQ_TENANT_ID, type: 'hq' }]);
      expect(await closureRows(api)).toContain(`${HQ_TENANT_ID}>${HQ_TENANT_ID}:0`);
    });

    it('writes the tenant, its parent row and its closure rows in one call', async () => {
      expect(await subtreeOf(api, region1)).toEqual([region1, ...[country1, country2].sort()]);
      expect(await subtreeOf(api, country1)).toEqual([country1]);
      const ancestors = await api.writer.execute<{ ancestor: string; depth: number }>(
        sql`SELECT ancestor_id AS ancestor, depth FROM core.tenant_closure
             WHERE descendant_id = ${country1}::uuid ORDER BY depth`,
      );
      expect(ancestors.rows).toEqual([
        { ancestor: country1, depth: 0 },
        { ancestor: region1, depth: 1 },
        { ancestor: HQ_TENANT_ID, depth: 2 },
      ]);
      const parents = await api.writer.execute<{ parent: string; open: boolean }>(
        sql`SELECT parent_id AS parent, valid_to IS NULL AS open FROM core.tenant_parents
             WHERE tenant_id = ${country1}::uuid`,
      );
      expect(parents.rows).toEqual([{ parent: region1, open: true }]);
      await expectClosureMatchesParents();
    });

    it("stores the jurisdiction and time zone, and inherits the parent's cell", async () => {
      const row = await withTransactionContext(
        hq.writer,
        hqContext(),
        async (tx) =>
          (
            await tx.execute<Record<string, unknown>>(
              sql`SELECT type, country_code, timezone, home_cell, status, source_type
                  FROM core.tenants WHERE id = ${country1}::uuid`,
            )
          ).rows[0],
      );
      expect(row).toEqual({
        type: 'country',
        country_code: 'XA',
        timezone: 'Asia/Karachi',
        home_cell: 'cell-1',
        status: 'active',
        source_type: null,
      });
    });
  });

  describe('unauthorized child types and callers are refused (FMS-01, V-N5)', () => {
    it.each([
      ['a region under a region', 'region', 'region1', '22023'],
      ['a country under a country', 'country', 'country1', '22023'],
      ['a region under a country', 'region', 'country1', '22023'],
      ['a second HQ', 'hq', 'hq', '22023'],
      ['an unknown type', 'campus', 'hq', '22023'],
      ['a franchise without an approved application', 'franchise', 'country1', '42501'],
      [
        'a master franchise without an approved application',
        'master_franchise',
        'region1',
        '42501',
      ],
      ['a centre without an approved centre request', 'centre', 'country1', '42501'],
    ])('refuses %s', async (_label, type, parentKey, code) => {
      const parents: Record<string, string> = { hq: HQ_TENANT_ID, region1, country1 };
      const parentId = parents[parentKey]!;
      const before = await closureRows(api);

      expect(
        await codeOf(createTenant(hq, { type, parentId, name: 'Refused', countryCode: 'XA' })),
      ).toBe(code);
      expect(await closureRows(api)).toEqual(before);
    });

    it('refuses an unknown country code and an unknown time zone', async () => {
      expect(
        await codeOf(
          createTenant(hq, { type: 'country', parentId: region1, name: 'X', countryCode: 'ZZ' }),
        ),
      ).toBe('22023');
      expect(
        await codeOf(
          createTenant(hq, {
            type: 'country',
            parentId: region1,
            name: 'X',
            countryCode: 'XA',
            timezone: 'Mars/Olympus',
          }),
        ),
      ).toBe('22023');
    });

    it('refuses a region or country from app_api_hq without all-tenant scope (D3)', async () => {
      const attempt = withTransactionContext(hq.writer, scopeContext([HQ_TENANT_ID]), async (tx) =>
        tx.execute(
          sql`SELECT core.create_tenant('region', ${HQ_TENANT_ID}::uuid, 'Sneaky', NULL, NULL,
                                        NULL, NULL, 'UTC')`,
        ),
      );
      expect(await codeOf(attempt)).toBe('42501');
    });

    it('refuses a source on a region or country', async () => {
      const attempt = withTransactionContext(hq.writer, hqContext(), async (tx) =>
        tx.execute(
          sql`SELECT core.create_tenant('region', ${HQ_TENANT_ID}::uuid, 'Sourced',
                                        'franchise_application', ${country1}::uuid, NULL, NULL, 'UTC')`,
        ),
      );
      expect(await codeOf(attempt)).toBe('22023');
    });

    it('runs only in READ COMMITTED, so the tree lock always sees the latest tree (D13)', async () => {
      const client = await connect('app_api_hq', DB);
      try {
        await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
        await client.query("SET LOCAL app.scope_all = 'on'");
        await expect(
          client.query(
            `SELECT core.create_tenant('region', $1, 'Snapshot', NULL, NULL, NULL, NULL, 'UTC')`,
            [HQ_TENANT_ID],
          ),
        ).rejects.toMatchObject({ code: '25001' });
      } finally {
        await client.query('ROLLBACK');
        await client.end();
      }
    });
  });

  describe('no app role writes the tree tables directly (D3 protected write paths, PG-6)', () => {
    it.each(LOGIN_ROLES)('refuses INSERT, UPDATE and DELETE by %s', async (role) => {
      const clients = createTestClients(role, DB);
      const context = role === 'app_api_hq' ? hqContext() : scopeContext([HQ_TENANT_ID, region1]);
      const statements = [
        sql`INSERT INTO core.tenants (type, name, home_cell, timezone, status)
            VALUES ('region', 'Direct', 'cell-1', 'UTC', 'active')`,
        sql`UPDATE core.tenants SET name = name`,
        sql`DELETE FROM core.tenants`,
        sql`INSERT INTO core.tenant_parents (tenant_id, valid_from, parent_id)
            VALUES (${country1}::uuid, now(), ${region2}::uuid)`,
        sql`UPDATE core.tenant_parents SET valid_to = now()`,
        sql`DELETE FROM core.tenant_parents`,
        sql`INSERT INTO core.tenant_closure (ancestor_id, descendant_id, depth)
            VALUES (${region2}::uuid, ${country1}::uuid, 1)`,
        sql`UPDATE core.tenant_closure SET depth = depth`,
        sql`DELETE FROM core.tenant_closure`,
      ];
      try {
        for (const statement of statements) {
          const code = await codeOf(
            withTransactionContext(clients.writer, context, async (tx) => tx.execute(statement)),
          );
          expect(code).toBe('42501');
        }
      } finally {
        await clients.close();
      }
    });

    it.each(LOGIN_ROLES.filter((role) => role !== 'app_api_hq'))(
      'refuses EXECUTE of create_tenant() and reparent_tenant() to %s',
      async (role) => {
        const client = await connect(role, DB);
        try {
          await expect(
            client.query(
              `SELECT core.create_tenant('region', $1, 'Nope', NULL, NULL, NULL, NULL, 'UTC')`,
              [HQ_TENANT_ID],
            ),
          ).rejects.toMatchObject({ code: '42501' });
          await expect(
            client.query('SELECT core.reparent_tenant($1, $2, now())', [country1, region2]),
          ).rejects.toMatchObject({ code: '42501' });
        } finally {
          await client.end();
        }
      },
    );

    it('leaves the function owner without CREATE on core after the hand-over', async () => {
      const { rows } = await migrator.query<{ create: boolean; login: boolean }>(
        `SELECT has_schema_privilege('fn_core_tenancy', 'core', 'CREATE') AS create,
                rolcanlogin AS login FROM pg_roles WHERE rolname = 'fn_core_tenancy'`,
      );
      expect(rows[0]).toEqual({ create: false, login: false });
    });
  });

  describe('tenant isolation on core.tenants (TEN-01, TEN-02)', () => {
    const insertTenant =
      () => sql`INSERT INTO core.tenants (type, name, home_cell, timezone, status)
                                   VALUES ('region', 'Planted', 'cell-1', 'UTC', 'active')`;

    it('keeps a country from reading or changing its sibling', async () => {
      expect(
        await checkCrossTenantIsolation({
          database: DB,
          table: 'core.tenants',
          tenantColumn: 'id',
          own: country1,
          other: country2,
          readers: ['app_api'],
          updateColumn: 'name',
          insertProbe: insertTenant,
        }),
      ).toEqual([]);
    });

    it('keeps a country from reading its parent region or HQ (up the tree)', async () => {
      for (const other of [region1, HQ_TENANT_ID]) {
        expect(
          await checkCrossTenantIsolation({
            database: DB,
            table: 'core.tenants',
            tenantColumn: 'id',
            own: country1,
            other,
            roles: FOCUS_ROLES,
            readers: ['app_api'],
            updateColumn: 'name',
          }),
        ).toEqual([]);
      }
    });

    it('lets a region read its subtree but not another region or its country (down only)', async () => {
      const scope = await subtreeOf(api, region1);
      const visible = await withTransactionContext(
        api.writer,
        scopeContext(scope),
        async (tx) =>
          (await tx.execute<{ id: string }>(sql`SELECT id FROM core.tenants ORDER BY id`)).rows,
      );
      expect(visible.map((row) => row.id)).toEqual([...scope].sort());
      for (const other of [region2, country3]) {
        expect(
          await checkCrossTenantIsolation({
            database: DB,
            table: 'core.tenants',
            tenantColumn: 'id',
            own: region1,
            other,
            scope,
            roles: FOCUS_ROLES,
            readers: ['app_api'],
            updateColumn: 'name',
          }),
        ).toEqual([]);
      }
    });

    it('lets app_api_hq read every tenant only with all-tenant scope', async () => {
      const all = await withTransactionContext(
        hq.writer,
        hqContext(),
        async (tx) =>
          (await tx.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM core.tenants`))
            .rows[0]?.n,
      );
      expect(all).toBeGreaterThanOrEqual(6);
    });
  });

  describe('a tenant-owned table across the hierarchy (D3 template)', () => {
    beforeAll(async () => {
      await migrator.query('CREATE SCHEMA integrations');
      await migrator.query('GRANT USAGE ON SCHEMA integrations TO app_api, app_api_hq');
      await migrator.query(
        await renderTenantTableTemplate('integrations', 'tickets', 'ticket_notes'),
      );
      for (const tenant of [HQ_TENANT_ID, region1, country1, country2, country3]) {
        await withTransactionContext(api.writer, scopeContext([tenant]), async (tx) =>
          tx.execute(
            sql`INSERT INTO integrations.tickets (tenant_id, name) VALUES (${tenant}::uuid, 'Example ticket')`,
          ),
        );
      }
    });

    const insertTicket = (tenant: string) =>
      sql`INSERT INTO integrations.tickets (tenant_id, name) VALUES (${tenant}::uuid, 'Planted')`;

    it.each([
      ['a sibling country', 'country1', 'country2', undefined],
      ['the parent region (up)', 'country1', 'region1', undefined],
      ['HQ (up)', 'country1', 'hq', undefined],
      ['another region (sideways)', 'region1', 'country3', 'subtree'],
    ])('keeps rows of %s out of reach', async (_label, ownKey, otherKey, scopeKind) => {
      const ids: Record<string, string> = {
        hq: HQ_TENANT_ID,
        region1,
        country1,
        country2,
        country3,
      };
      const own = ids[ownKey]!;
      const scope = scopeKind === 'subtree' ? await subtreeOf(api, own) : undefined;
      expect(
        await checkCrossTenantIsolation({
          database: DB,
          table: 'integrations.tickets',
          tenantColumn: 'tenant_id',
          own,
          other: ids[otherKey]!,
          ...(scope === undefined ? {} : { scope }),
          // Every login role on the sibling case; the roles that can reach
          // the table on the other directions.
          ...(otherKey === 'country2' ? {} : { roles: FOCUS_ROLES }),
          readers: ['app_api'],
          updateColumn: 'name',
          insertProbe: insertTicket,
        }),
      ).toEqual([]);
    });

    it("lets a region read its countries' rows (down the tree)", async () => {
      const scope = await subtreeOf(api, region1);
      const tenants = await withTransactionContext(api.writer, scopeContext(scope), async (tx) =>
        (
          await tx.execute<{ tenant_id: string }>(
            sql`SELECT DISTINCT tenant_id FROM integrations.tickets ORDER BY 1`,
          )
        ).rows.map((row) => row.tenant_id),
      );
      expect(tenants).toEqual([region1, country1, country2].sort());
    });
  });

  describe('re-parenting (D13)', () => {
    it('moves a subtree and keeps the closure and the parent history right', async () => {
      const from = await createTenant(hq, { type: 'region', parentId: HQ_TENANT_ID, name: 'From' });
      const to = await createTenant(hq, { type: 'region', parentId: HQ_TENANT_ID, name: 'To' });
      const moving = await createTenant(hq, {
        type: 'country',
        parentId: from,
        name: 'Moving',
        countryCode: 'XA',
      });

      await withTransactionContext(hq.writer, hqContext(), async (tx) =>
        tx.execute(sql`SELECT core.reparent_tenant(${moving}::uuid, ${to}::uuid, now())`),
      );

      expect(await subtreeOf(api, from)).toEqual([from]);
      expect(await subtreeOf(api, to)).toEqual([to, moving]);
      const history = await api.writer.execute<{ parent: string; open: boolean }>(
        sql`SELECT parent_id AS parent, valid_to IS NULL AS open FROM core.tenant_parents
             WHERE tenant_id = ${moving}::uuid ORDER BY valid_from`,
      );
      expect(history.rows).toEqual([
        { parent: from, open: false },
        { parent: to, open: true },
      ]);
      await expectClosureMatchesParents();
      expect(
        await checkCrossTenantIsolation({
          database: DB,
          table: 'core.tenants',
          tenantColumn: 'id',
          own: from,
          other: moving,
          scope: await subtreeOf(api, from),
          roles: ['app_api'],
          readers: ['app_api'],
          updateColumn: 'name',
        }),
      ).toEqual([]);
    });

    it.each([
      ['under itself', 'self', '23514'],
      ['under its own descendant', 'child', '23514'],
      ['to a disallowed parent type', 'sibling-country', '22023'],
      ['to the parent it already has', 'same', '22023'],
    ])('refuses a move %s', async (_label, target, code) => {
      const region = await createTenant(hq, { type: 'region', parentId: HQ_TENANT_ID, name: 'R' });
      const child = await createTenant(hq, {
        type: 'country',
        parentId: region,
        name: 'C',
        countryCode: 'XB',
      });
      const sibling = await createTenant(hq, {
        type: 'country',
        parentId: region,
        name: 'S',
        countryCode: 'XC',
      });
      const [tenant, parent] = {
        self: [region, region],
        child: [region, child],
        'sibling-country': [child, sibling],
        same: [child, region],
      }[target] as [string, string];
      const before = await closureRows(api);

      expect(
        await codeOf(
          withTransactionContext(hq.writer, hqContext(), async (tx) =>
            tx.execute(sql`SELECT core.reparent_tenant(${tenant}::uuid, ${parent}::uuid, now())`),
          ),
        ),
      ).toBe(code);
      expect(await closureRows(api)).toEqual(before);
    });

    it('refuses to move HQ, to move without all-tenant scope, or with a future date', async () => {
      const region = await createTenant(hq, { type: 'region', parentId: HQ_TENANT_ID, name: 'R2' });
      const country = await createTenant(hq, {
        type: 'country',
        parentId: region,
        name: 'C2',
        countryCode: 'XA',
      });
      const run = (statement: ReturnType<typeof sql>, scopeAll = true) =>
        codeOf(
          withTransactionContext(
            hq.writer,
            scopeAll ? hqContext() : scopeContext([HQ_TENANT_ID, region]),
            async (tx) => tx.execute(statement),
          ),
        );

      expect(
        await run(sql`SELECT core.reparent_tenant(${HQ_TENANT_ID}::uuid, ${region}::uuid, now())`),
      ).toBe('22023');
      expect(
        await run(
          sql`SELECT core.reparent_tenant(${country}::uuid, ${HQ_TENANT_ID}::uuid, now())`,
          false,
        ),
      ).toBe('42501');
      expect(
        await run(
          sql`SELECT core.reparent_tenant(${country}::uuid, ${HQ_TENANT_ID}::uuid, now() + interval '1 day')`,
        ),
      ).toBe('22023');
    });

    it('rejects the second of two concurrent re-parents that together would form a cycle', async () => {
      // With today's type rules every cycle is also a type error, so this
      // test widens the type rule in its scratch database for a moment; the
      // cycle check runs before the type check and must hold on its own.
      await migrator.query(`
        CREATE OR REPLACE FUNCTION core.tenant_parent_type_allowed(p_child_type text, p_parent_type text)
          RETURNS boolean LANGUAGE sql IMMUTABLE PARALLEL SAFE
          RETURN p_parent_type IN ('hq', 'region')`);
      const a = await createTenant(hq, { type: 'region', parentId: HQ_TENANT_ID, name: 'Alpha' });
      const b = await createTenant(hq, { type: 'region', parentId: HQ_TENANT_ID, name: 'Beta' });
      const first = await connect('app_api_hq', DB);
      const second = await connect('app_api_hq', DB);
      try {
        await first.query('BEGIN');
        await first.query("SET LOCAL app.scope_all = 'on'");
        await second.query('BEGIN');
        await second.query("SET LOCAL app.scope_all = 'on'");
        await first.query('SELECT core.reparent_tenant($1, $2, now())', [a, b]);
        // The second call waits on the tree lock until the first commits,
        // then sees a under b and refuses b under a.
        const blocked = second.query('SELECT core.reparent_tenant($1, $2, now())', [b, a]).then(
          () => 'no error',
          (error: unknown) => errorCode(error),
        );
        await new Promise((resolve) => setTimeout(resolve, 200));
        await first.query('COMMIT');

        expect(await blocked).toBe('23514');
        await second.query('ROLLBACK');
        expect(await subtreeOf(api, b)).toEqual([b, a]);
        await expectClosureMatchesParents();
      } finally {
        await first.end();
        await second.end();
        await migrator.query(`
          CREATE OR REPLACE FUNCTION core.tenant_parent_type_allowed(p_child_type text, p_parent_type text)
            RETURNS boolean LANGUAGE sql IMMUTABLE PARALLEL SAFE
            RETURN CASE p_child_type
              WHEN 'region' THEN p_parent_type = 'hq'
              WHEN 'country' THEN p_parent_type IN ('hq', 'region')
              WHEN 'master_franchise' THEN p_parent_type IN ('hq', 'region', 'country')
              WHEN 'franchise' THEN p_parent_type IN ('hq', 'region', 'country', 'master_franchise')
              WHEN 'centre' THEN p_parent_type IN ('master_franchise', 'franchise')
              ELSE false
            END`);
      }
    });
  });

  describe('review rules (task 8 review: lead decision, SEC-N3, SEC-N6, SEC-N7, SF-2)', () => {
    it('refuses a re-parent dated more than 5 minutes back (no back-dating, lead decision)', async () => {
      const region = await createTenant(hq, {
        type: 'region',
        parentId: HQ_TENANT_ID,
        name: 'Back',
      });
      const country = await createTenant(hq, {
        type: 'country',
        parentId: region,
        name: 'Back country',
        countryCode: 'XA',
      });
      const before = await closureRows(api);

      expect(
        await codeOf(
          withTransactionContext(hq.writer, hqContext(), async (tx) =>
            tx.execute(
              sql`SELECT core.reparent_tenant(${country}::uuid, ${HQ_TENANT_ID}::uuid,
                                              now() - interval '6 minutes')`,
            ),
          ),
        ),
      ).toBe('22023');
      expect(await closureRows(api)).toEqual(before);
    });

    it('refuses to move a tenant under a parent in another cell (SEC-N6)', async () => {
      const otherCell = '01900000-0000-7000-8000-0000000000ce';
      await migrator.query(`CREATE POLICY fixture_owner_insert ON core.tenants FOR INSERT
                              TO app_migrator WITH CHECK (true)`);
      try {
        await migrator.query(
          `INSERT INTO core.tenants (id, type, name, home_cell, timezone, status)
           VALUES ($1, 'region', 'Other cell region', 'cell-2', 'UTC', 'active')`,
          [otherCell],
        );
        await migrator.query(`
          INSERT INTO core.tenant_parents (tenant_id, valid_from, parent_id)
          VALUES ('${otherCell}', now(), '${HQ_TENANT_ID}');
          INSERT INTO core.tenant_closure (ancestor_id, descendant_id, depth)
          VALUES ('${otherCell}', '${otherCell}', 0), ('${HQ_TENANT_ID}', '${otherCell}', 1)`);
      } finally {
        await migrator.query('DROP POLICY fixture_owner_insert ON core.tenants');
      }
      const country = await createTenant(hq, {
        type: 'country',
        parentId: region2,
        name: 'Stays home',
        countryCode: 'XC',
      });

      expect(
        await codeOf(
          withTransactionContext(hq.writer, hqContext(), async (tx) =>
            tx.execute(
              sql`SELECT core.reparent_tenant(${country}::uuid, ${otherCell}::uuid, now())`,
            ),
          ),
        ),
      ).toBe('22023');
    });

    it.each([
      ['a name over 200 characters', 'N'.repeat(201)],
      ['a name with a control character', 'Line\nbreak'],
      ['an empty name', ''],
    ])('refuses %s (SEC-N7)', async (_label, name) => {
      expect(await codeOf(createTenant(hq, { type: 'region', parentId: HQ_TENANT_ID, name }))).toBe(
        '23514',
      );
    });

    it('accepts a name of exactly 200 characters', async () => {
      const id = await createTenant(hq, {
        type: 'region',
        parentId: HQ_TENANT_ID,
        name: 'N'.repeat(200),
      });
      expect(id).toMatch(/^[0-9a-f-]{36}$/);
    });

    it('takes the tree lock in the project advisory-lock namespace (SEC-N3)', async () => {
      const client = await connect('app_api_hq', DB);
      try {
        await client.query('BEGIN');
        await client.query("SET LOCAL app.scope_all = 'on'");
        await client.query(
          `SELECT core.create_tenant('region', $1, 'Lock probe', NULL, NULL, NULL, NULL, 'UTC')`,
          [HQ_TENANT_ID],
        );
        const { rows } = await client.query<{ classid: number; objid: number }>(
          `SELECT classid::int AS classid, objid::int AS objid FROM pg_locks
            WHERE locktype = 'advisory' AND pid = pg_backend_pid() AND objsubid = 2`,
        );
        expect(rows).toEqual([
          { classid: ADVISORY_LOCK_NAMESPACE, objid: ADVISORY_LOCK_KEYS.coreTenantTree },
        ]);
      } finally {
        await client.query('ROLLBACK');
        await client.end();
      }
    });

    it('fails the function-grant check when a function gets an extra EXECUTE grant (SF-2)', async () => {
      const signature = 'core.reparent_tenant(uuid, uuid, timestamp with time zone)';
      expect(
        (await checkFunctionGrants(migrator)).filter((finding) =>
          finding.subject.startsWith('core.'),
        ),
      ).toEqual([]);
      await migrator.query('SET ROLE fn_core_tenancy');
      await migrator.query(`GRANT EXECUTE ON FUNCTION ${signature} TO app_worker`);
      await migrator.query('RESET ROLE');
      try {
        expect(await checkFunctionGrants(migrator)).toContainEqual({
          check: 'function-grant-not-in-manifest',
          subject: signature,
          message: 'app_worker has EXECUTE, which the manifest does not list',
        });
      } finally {
        await migrator.query('SET ROLE fn_core_tenancy');
        await migrator.query(`REVOKE EXECUTE ON FUNCTION ${signature} FROM app_worker`);
        await migrator.query('RESET ROLE');
      }
    });
  });

  describe('constraints that hold even for the table owner', () => {
    // The tree tables are kind G (no RLS), so their owner can write them in
    // this scratch database; the constraints still refuse a broken tree.
    it('refuses two parents for one tenant at the same time (EXCLUDE, D7)', async () => {
      await expect(
        migrator.query(
          `INSERT INTO core.tenant_parents (tenant_id, valid_from, parent_id)
           VALUES ($1, now() - interval '1 hour', $2)`,
          [country1, region2],
        ),
      ).rejects.toMatchObject({ code: '23P01' });
    });

    it('accepts a back-to-back parent period (half-open ranges do not overlap)', async () => {
      await migrator.query('BEGIN');
      try {
        const { rows } = await migrator.query<{ from: Date }>(
          'SELECT valid_from AS from FROM core.tenant_parents WHERE tenant_id = $1',
          [country2],
        );
        const start = rows[0]!.from;
        await migrator.query(
          `INSERT INTO core.tenant_parents (tenant_id, valid_from, parent_id, valid_to)
           VALUES ($1, $2::timestamptz - interval '1 day', $3, $2)`,
          [country2, start, region2],
        );
      } finally {
        await migrator.query('ROLLBACK');
      }
    });

    it('refuses a second ancestor at the same depth and a self-parent', async () => {
      await expect(
        migrator.query(
          'INSERT INTO core.tenant_closure (ancestor_id, descendant_id, depth) VALUES ($1, $2, 1)',
          [region2, country1],
        ),
      ).rejects.toMatchObject({ code: '23505' });
      await expect(
        migrator.query(
          'INSERT INTO core.tenant_parents (tenant_id, valid_from, parent_id) VALUES ($1, now(), $1)',
          [region2],
        ),
      ).rejects.toMatchObject({ code: '23514' });
    });

    it('blocks the owner from core.tenants itself (FORCE row-level security)', async () => {
      const { rows } = await migrator.query('SELECT id FROM core.tenants');
      expect(rows).toEqual([]);
    });
  });

  for (const table of TREE_TABLES) {
    it(`lists ${table} in the manifest check without findings`, async () => {
      // The full check on this database is in database-checks.int.spec.ts;
      // here the scratch copy with fixture rows must still pass for the tree.
      const findings = (await checkRlsManifest(migrator)).filter(
        (finding) => finding.subject === table,
      );
      expect(findings).toEqual([]);
    });
  }
});
