import { sql } from 'drizzle-orm';
import type { NodePgDatabase, NodePgTransaction } from 'drizzle-orm/node-postgres';
import type { EmptyRelations } from 'drizzle-orm/relations';
import { databaseRole } from '../database-role.js';

// The ONE place that sets the per-transaction tenant context (database design
// D21, threat model PG-3). `SET LOCAL` cannot take bind parameters, so the
// statement is built as text: every value is checked against a strict pattern
// first, and nothing is sent when one fails. An ESLint rule bans `SET LOCAL`
// and `set_config` everywhere else in apps/api/src.

/** Lower-case canonical UUID text, the only form accepted (D21). */
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * Upper bound for the explicit tenant scope. A caller whose scope is every
 * tenant uses the `app_api_hq` pool with `scopeAll` instead of a giant array
 * (D3), so a longer array is a bug or an attack.
 */
export const MAX_CONTEXT_TENANT_IDS = 10_000;

export interface TransactionContext {
  /** Tenants in the caller's scope (their subtree), from server-side memberships only. */
  readonly tenantIds: readonly string[];
  /** The acting person, for self scope; null for service work without a person. */
  readonly personId: string | null;
  /** All-tenant scope; refused unless the pool is `app_api_hq` (D3; the grant rules come with task 8). */
  readonly scopeAll: boolean;
}

/**
 * Thrown when a context value is invalid. The message names the field and the
 * rule, never the value: the value may be an injection attempt or personal data.
 */
export class TransactionContextError extends Error {
  override readonly name = 'TransactionContextError';
}

function requireUuid(value: unknown, field: string): string {
  if (typeof value !== 'string' || !UUID_PATTERN.test(value)) {
    throw new TransactionContextError(`${field} must be a lower-case UUID`);
  }
  return value;
}

/**
 * Builds the statement that sets the transaction-local context. Every setting
 * is always written (empty when unused), so nothing from an earlier
 * transaction can carry over. Exported for its unit test; use
 * `withTransactionContext` in code.
 */
export function buildTransactionContextSql(context: TransactionContext): string {
  const { tenantIds, personId, scopeAll } = context as {
    tenantIds: unknown;
    personId: unknown;
    scopeAll: unknown;
  };
  if (!Array.isArray(tenantIds)) {
    throw new TransactionContextError('tenantIds must be an array');
  }
  if (tenantIds.length > MAX_CONTEXT_TENANT_IDS) {
    throw new TransactionContextError(
      `tenantIds must hold at most ${MAX_CONTEXT_TENANT_IDS} entries`,
    );
  }
  const tenants = tenantIds.map((id: unknown) => requireUuid(id, 'tenantIds[]'));
  const person = personId === null ? '' : requireUuid(personId, 'personId');
  if (typeof scopeAll !== 'boolean') {
    throw new TransactionContextError('scopeAll must be a boolean');
  }
  return (
    `SET LOCAL app.tenant_ids = '{${tenants.join(',')}}'; ` +
    `SET LOCAL app.person_id = '${person}'; ` +
    `SET LOCAL app.scope_all = '${scopeAll ? 'on' : 'off'}'`
  );
}

export type ContextDatabase = NodePgDatabase<EmptyRelations>;
export type ContextTransaction = NodePgTransaction<EmptyRelations>;

/**
 * Runs `work` in a new transaction whose first statement sets the tenant
 * context. The settings are transaction-local, so they end with the commit or
 * rollback and never leak to the next user of the pooled connection.
 */
export async function withTransactionContext<T>(
  db: ContextDatabase,
  context: TransactionContext,
  work: (tx: ContextTransaction) => Promise<T>,
): Promise<T> {
  // Validate before opening the transaction: a bad value sends nothing.
  const statement = buildTransactionContextSql(context);
  const role = databaseRole(db);
  if (role === undefined) {
    throw new TransactionContextError('use a database from createDatabaseClients()');
  }
  // All-tenant scope only on the HQ pool (D3). Task 8 adds the policies and
  // the grant rules that decide when a caller may use that pool at all.
  if (context.scopeAll && role !== 'app_api_hq') {
    throw new TransactionContextError('scopeAll is allowed only on the app_api_hq pool (D3)');
  }
  return db.transaction(async (tx) => {
    // sql.raw is safe here only because every value passed the checks above.
    await tx.execute(sql.raw(statement));
    return work(tx);
  });
}
