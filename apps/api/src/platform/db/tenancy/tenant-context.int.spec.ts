import { sql } from 'drizzle-orm';
import type pg from 'pg';
import type { DatabaseClients } from '../clients.js';
import { withTransactionContext } from '../context/transaction-context.js';
import { HQ_TENANT_ID } from '../hq-tenant.js';
import { LOGIN_ROLES } from '../roles.js';
import { connect, createTestClients } from '../testing/test-database.js';
import { hqContext, scopeContext } from '../testing/tenancy-fixtures.js';

// The app context functions and the per-transaction context (database
// design D3, D21; threat model TOP-2, PG-3, PG-4; TEN-01). The functions
// fail closed: unset or empty settings give no scope, a malformed value is
// an error, and all-tenant scope exists only in an app_api_hq session.

const TENANT_A = '01900000-0000-7000-8000-00000000000a';
const TENANT_B = '01900000-0000-7000-8000-00000000000b';
const PERSON = '01900000-0000-7000-8000-0000000000aa';

interface Context extends Record<string, unknown> {
  tenant_ids: string[];
  person_id: string | null;
  scope_all: boolean;
  visible: number;
}

const READ_CONTEXT = `SELECT app.tenant_ids()::text[] AS tenant_ids, app.person_id()::text AS person_id,
                             app.scope_all() AS scope_all`;

describe('app context functions fail closed (D3; decision log 2026-12-18)', () => {
  it.each(LOGIN_ROLES)('give %s no scope when nothing is set', async (role) => {
    const client = await connect(role);
    try {
      const { rows } = await client.query<Context>(READ_CONTEXT);

      expect(rows[0]).toEqual({ tenant_ids: [], person_id: null, scope_all: false });
    } finally {
      await client.end();
    }
  });

  it('give no scope when the settings are empty strings', async () => {
    const client = await connect('app_api_hq');
    try {
      await client.query('BEGIN');
      await client.query(
        "SET LOCAL app.tenant_ids = ''; SET LOCAL app.person_id = ''; SET LOCAL app.scope_all = ''",
      );
      const { rows } = await client.query<Context>(READ_CONTEXT);

      expect(rows[0]).toEqual({ tenant_ids: [], person_id: null, scope_all: false });
    } finally {
      await client.query('ROLLBACK');
      await client.end();
    }
  });

  it.each([
    ['a non-UUID tenant', "SET LOCAL app.tenant_ids = '{not-a-uuid}'", 'SELECT app.tenant_ids()'],
    [
      'a tenant list that is not an array',
      `SET LOCAL app.tenant_ids = '${TENANT_A}'`,
      'SELECT app.tenant_ids()',
    ],
    ['a non-UUID person', "SET LOCAL app.person_id = 'someone'", 'SELECT app.person_id()'],
  ])('raise an error on %s instead of widening access', async (_label, setting, read) => {
    const client = await connect('app_api');
    try {
      await client.query('BEGIN');
      await client.query(setting);
      await expect(client.query(read)).rejects.toThrow(/invalid input syntax|malformed array/);
    } finally {
      await client.query('ROLLBACK');
      await client.end();
    }
  });

  it.each(['On', 'true', '1', 'yes', ' on'])(
    'treats scope_all = %j as off, even on app_api_hq',
    async (value) => {
      const client = await connect('app_api_hq');
      try {
        await client.query('BEGIN');
        await client.query(`SET LOCAL app.scope_all = '${value}'`);
        const { rows } = await client.query<Context>(READ_CONTEXT);

        expect(rows[0]?.scope_all).toBe(false);
      } finally {
        await client.query('ROLLBACK');
        await client.end();
      }
    },
  );

  it('compiles the same HQ tenant id as platform/db (D2)', async () => {
    const client = await connect('app_api');
    try {
      const { rows } = await client.query<{ id: string }>('SELECT app.hq_tenant_id()::text AS id');

      expect(rows[0]?.id).toBe(HQ_TENANT_ID);
    } finally {
      await client.end();
    }
  });
});

describe('all-tenant scope is refused for every role but app_api_hq (D3, threat model TOP-6)', () => {
  it.each(LOGIN_ROLES.filter((role) => role !== 'app_api_hq'))(
    'keeps app.scope_all() false for %s even when the setting is forced to on',
    async (role) => {
      const client = await connect(role);
      try {
        await client.query('BEGIN');
        await client.query("SET LOCAL app.scope_all = 'on'");
        const { rows } = await client.query<Context>(READ_CONTEXT);

        expect(rows[0]?.scope_all).toBe(false);
      } finally {
        await client.query('ROLLBACK');
        await client.end();
      }
    },
  );

  it('lets app_api read no tenant at all with a hand-set scope_all', async () => {
    const client = await connect('app_api');
    try {
      await client.query('BEGIN');
      await client.query("SET LOCAL app.scope_all = 'on'");
      const { rows } = await client.query('SELECT id FROM core.tenants');

      expect(rows).toEqual([]);
    } finally {
      await client.query('ROLLBACK');
      await client.end();
    }
  });

  it('turns on all-tenant scope for app_api_hq only with an authorization', async () => {
    const hq = createTestClients('app_api_hq');
    try {
      const withScope = await withTransactionContext(hq.writer, hqContext(), async (tx) => {
        const result = await tx.execute<Context>(sql.raw(READ_CONTEXT));
        return result.rows[0];
      });
      expect(withScope?.scope_all).toBe(true);

      const without = await withTransactionContext(hq.writer, scopeContext([]), async (tx) => {
        const result = await tx.execute<{ n: number }>(
          sql`SELECT count(*)::int AS n FROM core.tenants`,
        );
        return result.rows[0]?.n;
      });
      expect(without).toBe(0);
    } finally {
      await hq.close();
    }
  });
});

// Pooler tests (D21, DB-8): both transaction-local forms, SET LOCAL (used by
// withTransactionContext) and set_config(..., true), on one pooled
// connection. RDS Proxy pinning itself is measured on staging (Milestone 1
// task 10).
describe('per-transaction context on a pooled connection (D21; threat model TOP-2, PG-4)', () => {
  let clients: DatabaseClients;
  let single: pg.Client;

  beforeAll(async () => {
    clients = createTestClients('app_api');
    clients.writerPool.options.max = 1;
    single = await connect('app_api');
  });

  afterAll(async () => {
    await clients.close();
    await single.end();
  });

  async function setConfigForm(client: pg.Client, tenantIds: string): Promise<void> {
    await client.query(
      `SELECT set_config('app.tenant_ids', $1, true), set_config('app.person_id', $2, true),
              set_config('app.scope_all', 'off', true)`,
      [tenantIds, PERSON],
    );
  }

  async function contextNow(client: pg.Client): Promise<Context | undefined> {
    const { rows } = await client.query<Context>(READ_CONTEXT);
    return rows[0];
  }

  const EMPTY = { tenant_ids: [], person_id: null, scope_all: false };

  it('sets the same context with set_config(..., true) as with SET LOCAL', async () => {
    await single.query('BEGIN');
    try {
      await setConfigForm(single, `{${TENANT_A},${TENANT_B}}`);
      expect(await contextNow(single)).toEqual({
        tenant_ids: [TENANT_A, TENANT_B],
        person_id: PERSON,
        scope_all: false,
      });
    } finally {
      await single.query('ROLLBACK');
    }
    const viaHelper = await withTransactionContext(
      clients.writer,
      { tenantIds: [TENANT_A, TENANT_B], personId: PERSON, scopeAll: false },
      async (tx) => (await tx.execute<Context>(sql.raw(READ_CONTEXT))).rows[0],
    );
    expect(viaHelper).toEqual({
      tenant_ids: [TENANT_A, TENANT_B],
      person_id: PERSON,
      scope_all: false,
    });
  });

  it.each(['COMMIT', 'ROLLBACK'])('leaves no set_config context after %s', async (end) => {
    await single.query('BEGIN');
    await setConfigForm(single, `{${TENANT_A}}`);
    await single.query(end);

    expect(await contextNow(single)).toEqual(EMPTY);
  });

  it('leaves no set_config context after an error mid-transaction', async () => {
    await single.query('BEGIN');
    await setConfigForm(single, `{${TENANT_A}}`);
    await expect(single.query('SELECT 1 / 0')).rejects.toThrow();
    await single.query('ROLLBACK');

    expect(await contextNow(single)).toEqual(EMPTY);
  });

  it('leaves no SET LOCAL context in the pooled connection after a rolled-back transaction', async () => {
    await expect(
      withTransactionContext(clients.writer, scopeContext([TENANT_A]), async (tx) => {
        await tx.execute(sql`SELECT 1`);
        throw new Error('business rule failed');
      }),
    ).rejects.toThrow('business rule failed');

    const after = await clients.writer.execute<Context>(sql.raw(READ_CONTEXT));
    expect(after.rows[0]).toEqual(EMPTY);
  });

  it('lets the next caller on the same connection see none of the previous rows', async () => {
    const first = await withTransactionContext(
      clients.writer,
      scopeContext([HQ_TENANT_ID]),
      async (tx) => (await tx.execute<{ id: string }>(sql`SELECT id FROM core.tenants`)).rows,
    );
    expect(first.map((row) => row.id)).toEqual([HQ_TENANT_ID]);

    const next = await clients.writer.execute<{ id: string }>(sql`SELECT id FROM core.tenants`);
    expect(next.rows).toEqual([]);
  });
});
