import { sql } from 'drizzle-orm';
import type { DatabaseClients } from '../clients.js';
import { hqGlobalScope } from '../testing/tenancy-fixtures.js';
import { createTestClients } from '../testing/test-database.js';
import {
  TransactionContextError,
  withTransactionContext,
  type TransactionContext,
} from './transaction-context.js';

// The context helper against PostgreSQL (D21; threat model TOP-2, PG-3). One
// pool connection is reused, so a leak would show up in the next transaction.

const CONTEXT: TransactionContext = {
  tenantIds: ['01900000-0000-7000-8000-00000000000a', '01900000-0000-7000-8000-00000000000b'],
  personId: '01900000-0000-7000-8000-0000000000aa',
  scopeAll: false,
};

interface Settings extends Record<string, unknown> {
  tenant_ids: string | null;
  person_id: string | null;
  scope_all: string | null;
}

const READ_SETTINGS = sql`SELECT current_setting('app.tenant_ids', true) AS tenant_ids,
                                 current_setting('app.person_id', true) AS person_id,
                                 current_setting('app.scope_all', true) AS scope_all`;

describe('withTransactionContext (D21)', () => {
  let clients: DatabaseClients;

  beforeAll(() => {
    clients = createTestClients('app_api');
    // One connection only: every test reuses the same backend session.
    clients.writerPool.options.max = 1;
  });

  afterAll(async () => {
    await clients.close();
  });

  async function settingsOutsideTransaction(): Promise<Settings | undefined> {
    const result = await clients.writer.execute<Settings>(READ_SETTINGS);
    return result.rows[0];
  }

  function isUnset(settings: Settings | undefined): boolean {
    return [settings?.tenant_ids, settings?.person_id, settings?.scope_all].every(
      (value) => value === null || value === '',
    );
  }

  it('sets the tenant scope, person and scope flag inside the transaction', async () => {
    const inside = await withTransactionContext(clients.writer, CONTEXT, async (tx) => {
      const result = await tx.execute<Settings>(READ_SETTINGS);
      return result.rows[0];
    });

    expect(inside).toEqual({
      tenant_ids: `{${CONTEXT.tenantIds.join(',')}}`,
      person_id: CONTEXT.personId,
      scope_all: 'off',
    });
  });

  it('parses as uuid[] in PostgreSQL', async () => {
    const count = await withTransactionContext(clients.writer, CONTEXT, async (tx) => {
      const result = await tx.execute<{ n: number }>(
        sql`SELECT cardinality(current_setting('app.tenant_ids')::uuid[]) AS n`,
      );
      return result.rows[0]?.n;
    });

    expect(count).toBe(2);
  });

  it('leaves no context after a commit (TOP-2)', async () => {
    await withTransactionContext(clients.writer, CONTEXT, async () => undefined);

    expect(isUnset(await settingsOutsideTransaction())).toBe(true);
  });

  it('leaves no context after a rollback caused by an error mid-transaction (TOP-2)', async () => {
    await expect(
      withTransactionContext(clients.writer, CONTEXT, async (tx) => {
        await tx.execute(sql`SELECT 1 / 0`);
      }),
    ).rejects.toThrow();

    expect(isUnset(await settingsOutsideTransaction())).toBe(true);
  });

  it('never carries one transaction context into the next', async () => {
    const hq = createTestClients('app_api_hq');
    hq.writerPool.options.max = 1;
    try {
      await withTransactionContext(
        hq.writer,
        { ...CONTEXT, scopeAll: true, globalScope: hqGlobalScope() },
        async () => undefined,
      );
      const after = await withTransactionContext(
        hq.writer,
        { tenantIds: [], personId: null, scopeAll: false },
        async (tx) => (await tx.execute<Settings>(READ_SETTINGS)).rows[0],
      );
      expect(after).toEqual({ tenant_ids: '{}', person_id: '', scope_all: 'off' });
    } finally {
      await hq.close();
    }
    await withTransactionContext(clients.writer, CONTEXT, async () => undefined);
    const next = await withTransactionContext(
      clients.writer,
      { tenantIds: [], personId: null, scopeAll: false },
      async (tx) => (await tx.execute<Settings>(READ_SETTINGS)).rows[0],
    );

    expect(next).toEqual({ tenant_ids: '{}', person_id: '', scope_all: 'off' });
  });

  it('sends nothing when a value is invalid', async () => {
    const before = clients.writerPool.totalCount;
    await expect(
      withTransactionContext(
        clients.writer,
        { ...CONTEXT, personId: "x'; SET LOCAL app.scope_all = 'on'; --" },
        async () => 'never runs',
      ),
    ).rejects.toThrow(TransactionContextError);

    expect(clients.writerPool.totalCount).toBe(before);
    expect(isUnset(await settingsOutsideTransaction())).toBe(true);
  });

  it('keeps the reader client read-only (D21)', async () => {
    const result = await clients.reader.execute<{ ro: string }>(
      sql`SELECT current_setting('default_transaction_read_only') AS ro`,
    );
    expect(result.rows[0]?.ro).toBe('on');
  });
});
