import { eq } from 'drizzle-orm';
import { pgSchema, text, uuid } from 'drizzle-orm/pg-core';
import type pg from 'pg';
import type { DatabaseClients } from '../clients.js';
import { connect, createTestClients } from '../testing/test-database.js';
import { CrossModuleViolation } from './cross-module-guard.js';

// The guard on real Drizzle queries (D9, threat model PG-9). Fixture tables
// in two module schemas plus audit.events live in a scratch database.

const core = pgSchema('core');
const sis = pgSchema('sis');
const audit = pgSchema('audit');

const tenants = core.table('tenants', { id: uuid().primaryKey(), name: text().notNull() });
const studentLinks = sis.table('student_tenant_links', {
  id: uuid().primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
});
const auditEvents = audit.table('events', {
  id: uuid().primaryKey().defaultRandom(),
  action: text().notNull(),
});

const TENANT = '01900000-0000-7000-8000-00000000000a';

function findViolation(error: unknown): CrossModuleViolation | undefined {
  let current: unknown = error;
  while (current instanceof Error) {
    if (current instanceof CrossModuleViolation) return current;
    current = current.cause;
  }
  return undefined;
}

async function expectViolation(promise: Promise<unknown>): Promise<CrossModuleViolation> {
  const error = await promise.then(
    () => undefined,
    (caught: unknown) => caught,
  );
  const violation = findViolation(error);
  expect(violation).toBeInstanceOf(CrossModuleViolation);
  return violation!;
}

describe('cross-module guard on Drizzle queries (D9)', () => {
  let migrator: pg.Client;
  let clients: DatabaseClients;

  beforeAll(async () => {
    migrator = await connect('app_migrator', 'scratch_guard');
    await migrator.query(`
      CREATE SCHEMA core;
      CREATE SCHEMA sis;
      CREATE SCHEMA audit;
      CREATE TABLE core.tenants (id uuid PRIMARY KEY, name text NOT NULL);
      CREATE TABLE sis.student_tenant_links (id uuid PRIMARY KEY, tenant_id uuid NOT NULL);
      CREATE TABLE audit.events (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), action text NOT NULL);
      GRANT USAGE ON SCHEMA core, sis, audit TO app_api;
      GRANT SELECT, INSERT, UPDATE ON core.tenants, sis.student_tenant_links TO app_api;
      GRANT INSERT ON audit.events TO app_api;
    `);
    clients = createTestClients('app_api', 'scratch_guard');
  });

  afterAll(async () => {
    await clients.close();
    await migrator.query('DROP SCHEMA core, sis, audit CASCADE');
    await migrator.end();
  });

  it('fails a sample cross-schema join before it reaches the database', async () => {
    const violation = await expectViolation(
      clients.writer
        .select()
        .from(tenants)
        .innerJoin(studentLinks, eq(studentLinks.tenantId, tenants.id)),
    );

    expect(violation.scope).toBe('statement');
    expect(violation.modules).toEqual(['core', 'sis']);
  });

  it('fails a transaction that writes two module schemas, and nothing is committed', async () => {
    const id = '01900000-0000-7000-8000-0000000000c1';
    const violation = await expectViolation(
      clients.writer.transaction(async (tx) => {
        await tx.insert(tenants).values({ id, name: 'Example Tenant' });
        await tx.insert(studentLinks).values({ id, tenantId: TENANT });
      }),
    );

    expect(violation.scope).toBe('transaction');
    const { rows } = await migrator.query('SELECT 1 FROM core.tenants WHERE id = $1', [id]);
    expect(rows).toEqual([]);
  });

  it('passes a business write plus an audit insert in one transaction', async () => {
    const id = '01900000-0000-7000-8000-0000000000c2';

    await clients.writer.transaction(async (tx) => {
      await tx.insert(tenants).values({ id, name: 'Example Tenant' });
      await tx.insert(auditEvents).values({ action: 'core.tenant.created' });
      await tx.update(tenants).set({ name: 'Example Tenant Renamed' }).where(eq(tenants.id, id));
    });

    const { rows } = await migrator.query<{ count: string }>(
      'SELECT (SELECT count(*) FROM core.tenants WHERE id = $1) + (SELECT count(*) FROM audit.events) AS count',
      [id],
    );
    expect(Number(rows[0]?.count)).toBeGreaterThanOrEqual(2);
  });

  it('fails an audit insert that returns the row (not the plain insert the exception allows)', async () => {
    await expectViolation(
      clients.writer.transaction(async (tx) => {
        await tx
          .insert(tenants)
          .values({ id: '01900000-0000-7000-8000-0000000000c3', name: 'Example' });
        await tx.insert(auditEvents).values({ action: 'core.tenant.created' }).returning();
      }),
    );
  });

  it('lets the next transaction on the same pool start clean after a violation', async () => {
    await expectViolation(
      clients.writer.transaction(async (tx) => {
        await tx.select().from(tenants);
        await tx.select().from(studentLinks);
      }),
    );

    await expect(
      clients.writer.transaction(async (tx) => tx.select().from(studentLinks)),
    ).resolves.toBeDefined();
  });
});
