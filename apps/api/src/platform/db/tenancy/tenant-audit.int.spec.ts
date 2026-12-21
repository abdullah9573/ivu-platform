import { sql } from 'drizzle-orm';
import { AuditSealer } from '../../audit/sealing/sealer.js';
import { newTenantId } from '../../audit/testing/audit-fixtures.js';
import { InMemoryAuditAnchor } from '../../audit/testing/in-memory-anchor.js';
import { createLocalFakeSigner } from '../../audit/testing/local-fake-signer.js';
import type { DatabaseClients } from '../clients.js';
import { withTransactionContext, type TransactionContext } from '../context/transaction-context.js';
import { HQ_TENANT_ID } from '../hq-tenant.js';
import { hqGlobalScope } from '../testing/tenancy-fixtures.js';
import { connect, createTestClients } from '../testing/test-database.js';

// The tenant-tree write paths audit themselves (database design D3 rule 5,
// D12; threat model AUD-4; Milestone 0 tasks 8 and 9): core.create_tenant()
// and core.reparent_tenant() write one audit.events row on the HQ stream in
// the same transaction, with fixed codes and IDs only. scratch_tenant_audit
// is a copy of the migrated database (core and audit included), used only
// here, so this file's sealer key never meets another file's verifier.

const DB = 'scratch_tenant_audit';

interface EventRow {
  tenant_id: string;
  action: string;
  category: string;
  outcome: string;
  actor_type: string;
  actor_id: string | null;
  target_type: string;
  target_id: string;
  target_tenant_id: string;
  details: string | null;
}

describe('tenant-tree audit events (D3 rule 5, AUD-4)', () => {
  let hq: DatabaseClients;
  let sealerClients: DatabaseClients;

  function asPerson(personId: string | null): TransactionContext {
    return { tenantIds: [], personId, scopeAll: true, globalScope: hqGlobalScope() };
  }

  async function create(personId: string | null, type: string, parentId: string): Promise<string> {
    // A country tenant needs a country code: XA, a user-assigned test code.
    const countryCode = type === 'country' ? 'XA' : null;
    return withTransactionContext(hq.writer, asPerson(personId), async (tx) => {
      const result = await tx.execute<{ id: string }>(
        sql`SELECT core.create_tenant(${type}, ${parentId}::uuid, 'Example Tenant', NULL, NULL,
                                      NULL, ${countryCode}, 'UTC') AS id`,
      );
      return result.rows[0]!.id;
    });
  }

  async function eventsFor(targetId: string): Promise<EventRow[]> {
    const { rows } = await sealerClients.writerPool.query<EventRow>(
      `SELECT tenant_id::text, action, category, outcome, actor_type, actor_id::text,
              target_type, target_id::text, target_tenant_id::text,
              pg_catalog.convert_from(details, 'UTF8') AS details
         FROM audit.events WHERE target_id = $1::uuid ORDER BY id`,
      [targetId],
    );
    return rows;
  }

  beforeAll(async () => {
    const sync = await connect('app_refdata_sync', DB);
    try {
      await sync.query(`
        INSERT INTO ref.currencies (code, name, minor_unit_exponent) VALUES ('XTS', 'Test currency', 2)
          ON CONFLICT DO NOTHING;
        INSERT INTO ref.countries (code, name, default_currency, default_timezone) VALUES
          ('XA', 'Example Country A', 'XTS', 'UTC')
          ON CONFLICT DO NOTHING;`);
    } finally {
      await sync.end();
    }
    hq = createTestClients('app_api_hq', DB);
    sealerClients = createTestClients('app_audit_sealer', DB);
  });

  afterAll(async () => {
    await hq.close();
    await sealerClients.close();
  });

  it('writes exactly one core.tenant.created event on the HQ stream, as the acting person', async () => {
    const person = newTenantId();

    const region = await create(person, 'region', HQ_TENANT_ID);

    expect(await eventsFor(region)).toEqual([
      {
        tenant_id: HQ_TENANT_ID,
        action: 'core.tenant.created',
        category: 'admin',
        outcome: 'success',
        actor_type: 'person',
        actor_id: person,
        target_type: 'core.tenant',
        target_id: region,
        target_tenant_id: region,
        details: `{"parent_tenant_id":"${HQ_TENANT_ID}","tenant_type":"region"}`,
      },
    ]);
  });

  it('writes exactly one core.tenant.reparented event with the old and new parent', async () => {
    const person = newTenantId();
    const from = await create(person, 'region', HQ_TENANT_ID);
    const to = await create(person, 'region', HQ_TENANT_ID);
    const country = await create(person, 'country', from);

    await withTransactionContext(hq.writer, asPerson(person), (tx) =>
      tx.execute(sql`SELECT core.reparent_tenant(${country}::uuid, ${to}::uuid, now())`),
    );

    const events = await eventsFor(country);
    expect(events.map((event) => event.action)).toEqual([
      'core.tenant.created',
      'core.tenant.reparented',
    ]);
    expect(events[1]).toMatchObject({
      tenant_id: HQ_TENANT_ID,
      actor_type: 'person',
      actor_id: person,
      details: `{"new_parent_tenant_id":"${to}","old_parent_tenant_id":"${from}"}`,
    });
  });

  it('does not audit a direct write by the table owner only (not an application action)', async () => {
    // Covered by database activity logging in Milestone 1 task 13; the owner
    // could drop the trigger anyway. Only the tree functions are app actions.
    const migrator = await connect('app_migrator', DB);
    try {
      const { rows } = await migrator.query<{ source: string }>(
        `SELECT pg_catalog.pg_get_functiondef('core.audit_tenant_tree_change()'::regprocedure) AS source`,
      );
      expect(rows[0]?.source).toMatch(/c\.relowner/);
    } finally {
      await migrator.end();
    }
  });

  it('refuses a tree write by any other role, so a later INSERT grant fails closed', async () => {
    const region = await create(newTenantId(), 'region', HQ_TENANT_ID);
    const migrator = await connect('app_migrator', DB);
    const worker = await connect('app_worker', DB);
    try {
      // Simulate a mistaken future grant.
      await migrator.query('GRANT USAGE ON SCHEMA core TO app_worker');
      await migrator.query('GRANT INSERT ON core.tenant_parents TO app_worker');
      await expect(
        worker.query(
          `INSERT INTO core.tenant_parents (tenant_id, valid_from, parent_id)
           VALUES ($1, now() - interval '1 day', $2)`,
          [HQ_TENANT_ID, region],
        ),
      ).rejects.toThrow(/audit\.tenant_tree_unaudited_writer/);
    } finally {
      await migrator.query('REVOKE INSERT ON core.tenant_parents FROM app_worker');
      await migrator.query('REVOKE USAGE ON SCHEMA core FROM app_worker');
      await worker.end();
      await migrator.end();
    }
  });

  it('records a call without a person in the context as a system actor', async () => {
    const region = await create(null, 'region', HQ_TENANT_ID);

    expect(await eventsFor(region)).toEqual([
      expect.objectContaining({ actor_type: 'system', actor_id: null }),
    ]);
  });

  it('writes no event when the creating transaction rolls back', async () => {
    let created = '';
    await expect(
      withTransactionContext(hq.writer, asPerson(newTenantId()), async (tx) => {
        const result = await tx.execute<{ id: string }>(
          sql`SELECT core.create_tenant('region', ${HQ_TENANT_ID}::uuid, 'Example Tenant', NULL,
                                        NULL, NULL, NULL, 'UTC') AS id`,
        );
        created = result.rows[0]!.id;
        throw new Error('the business transaction failed after the tenant insert');
      }),
    ).rejects.toThrow(/business transaction failed/);

    expect(created).not.toBe('');
    expect(await eventsFor(created)).toEqual([]);
  });

  it('gets the tenant event sealed into the HQ stream by the sealer', async () => {
    const region = await create(newTenantId(), 'region', HQ_TENANT_ID);
    const { signer } = createLocalFakeSigner({ environment: 'test' });
    const sealer = new AuditSealer(sealerClients.writerPool, {
      clusterCode: 'local',
      signer,
      anchor: new InMemoryAuditAnchor({ environment: 'test' }),
      alert: () => undefined,
    });

    await sealer.sealOnce();

    // Other test files seal the HQ stream of this database with their own
    // keys, so check this event's chain entry and the seal that covers it.
    const { rows } = await sealerClients.writerPool.query<{ kms_key_id: string }>(
      `SELECT s.kms_key_id
         FROM audit.events e
         JOIN audit.chain_entries c ON c.tenant_id = e.tenant_id AND c.event_id = e.id
         JOIN audit.seals s ON s.tenant_id = c.tenant_id AND s.seal_no = c.seal_no
        WHERE e.target_id = $1::uuid AND e.tenant_id = $2::uuid`,
      [region, HQ_TENANT_ID],
    );
    expect(rows).toEqual([{ kms_key_id: signer.keyId }]);
  });
});
