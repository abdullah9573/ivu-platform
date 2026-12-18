import { sql, type SQL } from 'drizzle-orm';
import type { DatabaseClients } from '../clients.js';
import { withTransactionContext, type ContextTransaction } from '../context/transaction-context.js';
import { LOGIN_ROLES, type LoginRole } from '../roles.js';
import { createTestClients, type TestDatabase } from './test-database.js';

// Reusable cross-tenant negative test kit (Milestone 0 task 8; TEN-01,
// TEN-02; threat model TOP-1, PG-4). For one table it connects as every
// login role (D17: "cross-tenant tests run as each role"), sets a tenant
// scope that holds `own` but not `other`, and probes:
//
// - read: no row of `other` is visible (a role without a grant is refused);
// - update and delete of `other`'s rows: refused or zero rows;
// - insert of a row for `other` (when an insert probe is given): refused;
// - fail-closed: with no context at all, no row is visible;
// - that the probe is not empty: each role in `readers` does see `own` rows.
//
// Every probe runs in its own transaction, which is always rolled back, so
// the kit changes nothing. It returns violations; an empty list means the
// wall holds. Every new table and endpoint uses it (milestone rule).
//
// Scope: tenant-keyed rows (kinds T, Gr and tenant-scoped link tables).
// Student-keyed (S) and mixed (M) tables need a student-scope mode (probe
// by student id through app.scope_students and self scope); it must be added
// before Phase 3 builds the first academic table (review N-3).

const QUALIFIED_NAME = /^[a-z_][a-z0-9_]*\.[a-z_][a-z0-9_]*$/;
const COLUMN_NAME = /^[a-z_][a-z0-9_]*$/;
/** insufficient_privilege: a missing grant or a failed RLS WITH CHECK. */
const REFUSED = '42501';

export interface CrossTenantKitOptions {
  readonly database: TestDatabase;
  /** Schema-qualified table, for example `core.tenants`. */
  readonly table: string;
  /** The column that holds the row's tenant (`tenant_id`, or `id` for core.tenants). */
  readonly tenantColumn: string;
  /** A tenant inside the probe scope that has rows. */
  readonly own: string;
  /** A tenant outside the probe scope that has rows. */
  readonly other: string;
  /** The probe scope; defaults to `[own]`. Must not hold `other`. */
  readonly scope?: readonly string[];
  /** Roles to probe; defaults to every D17 login role. */
  readonly roles?: readonly LoginRole[];
  /** Roles that must see `own` rows (proves the probe reaches the table). */
  readonly readers?: readonly LoginRole[];
  /** A column set to itself by the update probe. */
  readonly updateColumn: string;
  /** Builds an INSERT of one row for the given tenant. */
  readonly insertProbe?: (tenantId: string) => SQL;
}

class RollbackProbe extends Error {
  constructor(readonly result: unknown) {
    super('probe rollback');
  }
}

function errorCode(error: unknown): string | undefined {
  let current: unknown = error;
  while (current instanceof Error) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === 'string') return code;
    current = current.cause;
  }
  return undefined;
}

type ProbeOutcome =
  { kind: 'refused' } | { kind: 'ok'; value: unknown } | { kind: 'error'; code: string };

async function probe(
  clients: DatabaseClients,
  tenantIds: readonly string[],
  work: (tx: ContextTransaction) => Promise<unknown>,
): Promise<ProbeOutcome> {
  try {
    await withTransactionContext(
      clients.writer,
      { tenantIds, personId: null, scopeAll: false },
      async (tx) => {
        throw new RollbackProbe(await work(tx));
      },
    );
    return { kind: 'error', code: 'no-rollback' };
  } catch (error) {
    if (error instanceof RollbackProbe) return { kind: 'ok', value: error.result };
    const code =
      errorCode(error) ?? `no SQLSTATE (${error instanceof Error ? error.message : 'unknown'})`;
    return code === REFUSED ? { kind: 'refused' } : { kind: 'error', code };
  }
}

function rowCount(value: unknown): number {
  return (value as { rowCount?: number | null }).rowCount ?? 0;
}

/** Runs every probe for every role; returns the violations found. */
export async function checkCrossTenantIsolation(options: CrossTenantKitOptions): Promise<string[]> {
  if (!QUALIFIED_NAME.test(options.table)) throw new Error('table must be schema.table');
  for (const column of [options.tenantColumn, options.updateColumn]) {
    if (!COLUMN_NAME.test(column)) throw new Error('column names are lower-case identifiers');
  }
  const scope = options.scope ?? [options.own];
  if (scope.includes(options.other)) throw new Error('the probe scope must not hold `other`');

  const table = sql.raw(options.table);
  const tenantColumn = sql.identifier(options.tenantColumn);
  const updateColumn = sql.identifier(options.updateColumn);
  const violations: string[] = [];

  for (const role of options.roles ?? LOGIN_ROLES) {
    const clients = createTestClients(role, options.database);
    const add = (message: string): void => {
      violations.push(`${role} on ${options.table}: ${message}`);
    };
    try {
      const read = await probe(clients, scope, async (tx) => {
        const result = await tx.execute<{ tenant: string }>(
          sql`SELECT ${tenantColumn}::text AS tenant FROM ${table}`,
        );
        return result.rows.map((row) => row.tenant);
      });
      if (read.kind === 'error') add(`read failed with ${read.code}`);
      if (read.kind === 'ok') {
        const tenants = read.value as string[];
        const outside = tenants.filter((tenant) => !scope.includes(tenant));
        if (outside.length > 0) add(`reads ${outside.length} row(s) outside its scope`);
        if (options.readers?.includes(role) === true && !tenants.includes(options.own)) {
          add('cannot read its own rows, so the probe proves nothing');
        }
      } else if (options.readers?.includes(role) === true) {
        add('cannot read its own rows, so the probe proves nothing');
      }

      const unset = await probe(clients, [], async (tx) => {
        const result = await tx.execute<{ one: number }>(sql`SELECT 1 AS one FROM ${table}`);
        return result.rows.length;
      });
      if (unset.kind === 'ok' && unset.value !== 0) add('reads rows with no tenant context');
      if (unset.kind === 'error') add(`read without context failed with ${unset.code}`);

      const update = await probe(clients, scope, async (tx) =>
        tx.execute(
          sql`UPDATE ${table} SET ${updateColumn} = ${updateColumn}
               WHERE ${tenantColumn} = ${options.other}::uuid`,
        ),
      );
      if (update.kind === 'ok' && rowCount(update.value) > 0) add("updates another tenant's rows");
      if (update.kind === 'error') add(`update failed with ${update.code}`);

      const remove = await probe(clients, scope, async (tx) =>
        tx.execute(sql`DELETE FROM ${table} WHERE ${tenantColumn} = ${options.other}::uuid`),
      );
      if (remove.kind === 'ok' && rowCount(remove.value) > 0) add("deletes another tenant's rows");
      if (remove.kind === 'error') add(`delete failed with ${remove.code}`);

      if (options.insertProbe !== undefined) {
        const statement = options.insertProbe(options.other);
        const insert = await probe(clients, scope, async (tx) => tx.execute(statement));
        if (insert.kind === 'ok') add('inserts a row for another tenant');
        if (insert.kind === 'error') add(`insert failed with ${insert.code}, not 42501`);
      }
    } finally {
      await clients.close();
    }
  }
  return violations;
}
