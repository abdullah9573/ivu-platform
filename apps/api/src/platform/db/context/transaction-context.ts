import { sql } from 'drizzle-orm';
import type { NodePgDatabase, NodePgTransaction } from 'drizzle-orm/node-postgres';
import type { EmptyRelations } from 'drizzle-orm/relations';
import { databaseRole } from '../database-role.js';
import { getCorrelationId } from '../../context/correlation-context.js';
import {
  GLOBAL_SCOPE_MAX_AGE_MS,
  isGlobalScopeAuthorization,
  type GlobalScopeAuthorization,
} from './global-scope.js';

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
  /**
   * The acting service principal (core.service_principals id, from the
   * verified service token), for service work without a person; never set
   * together with `personId`. Outbox events and idempotency keys of a
   * service are bound to it (decision log 2026-12-19, task 13).
   */
  readonly servicePrincipalId?: string | null;
  /** All-tenant scope; only on the `app_api_hq` pool and with `globalScope` (D3). */
  readonly scopeAll: boolean;
  /** Required when `scopeAll` is true: the result of authorizeGlobalScope(). */
  readonly globalScope?: GlobalScopeAuthorization;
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
  const { tenantIds, personId, scopeAll, servicePrincipalId } = context as {
    tenantIds: unknown;
    personId: unknown;
    scopeAll: unknown;
    servicePrincipalId?: unknown;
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
  const service =
    servicePrincipalId === undefined || servicePrincipalId === null
      ? ''
      : requireUuid(servicePrincipalId, 'servicePrincipalId');
  // One actor per transaction: a person or a service, never both.
  if (person !== '' && service !== '') {
    throw new TransactionContextError('personId and servicePrincipalId are exclusive');
  }
  if (typeof scopeAll !== 'boolean') {
    throw new TransactionContextError('scopeAll must be a boolean');
  }
  return (
    `SET LOCAL app.tenant_ids = '{${tenants.join(',')}}'; ` +
    `SET LOCAL app.person_id = '${person}'; ` +
    `SET LOCAL app.service_principal_id = '${service}'; ` +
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
export interface TransactionContextOptions {
  /** Injected clock for the global-scope expiry check. */
  readonly now?: () => Date;
  /**
   * A tighter statement timeout for this transaction only, in milliseconds
   * (1 to the role's own limit, D17). Read routes over large tables use it,
   * so one slow page cannot hold a connection for the role's full limit
   * (Milestone 1 task 17 review S2).
   */
  readonly statementTimeoutMs?: number;
}

/** The largest per-transaction statement timeout a caller may ask for (the app_api limit, D17). */
export const MAX_TRANSACTION_STATEMENT_TIMEOUT_MS = 15_000;

export async function withTransactionContext<T>(
  db: ContextDatabase,
  context: TransactionContext,
  work: (tx: ContextTransaction) => Promise<T>,
  options: TransactionContextOptions = {},
): Promise<T> {
  // Validate before opening the transaction: a bad value sends nothing.
  const statement = buildTransactionContextSql(context);
  const role = databaseRole(db);
  if (role === undefined) {
    throw new TransactionContextError('use a database from createDatabaseClients()');
  }
  // All-tenant scope only on the HQ pool and only under the D3 grant rules.
  // The database repeats the first rule: app.scope_all() is false in any
  // session that is not app_api_hq.
  if (context.scopeAll && role !== 'app_api_hq') {
    throw new TransactionContextError('scopeAll is allowed only on the app_api_hq pool (D3)');
  }
  if (context.scopeAll) {
    const authorization = context.globalScope;
    if (!isGlobalScopeAuthorization(authorization)) {
      throw new TransactionContextError(
        'scopeAll needs an authorization from authorizeGlobalScope() (D3)',
      );
    }
    const age = (options.now ?? (() => new Date()))().getTime() - authorization.decidedAtMs;
    if (age < 0 || age > GLOBAL_SCOPE_MAX_AGE_MS) {
      throw new TransactionContextError('the global-scope authorization has expired (D3)');
    }
    if (authorization.correlationId !== (getCorrelationId() ?? null)) {
      throw new TransactionContextError(
        'the global-scope authorization was issued for another request (D3)',
      );
    }
  }
  const timeout = options.statementTimeoutMs;
  if (
    timeout !== undefined &&
    (!Number.isInteger(timeout) || timeout < 1 || timeout > MAX_TRANSACTION_STATEMENT_TIMEOUT_MS)
  ) {
    throw new TransactionContextError('statementTimeoutMs must be 1 to 15000 milliseconds');
  }
  return db.transaction(async (tx) => {
    // sql.raw is safe here only because every value passed the checks above.
    await tx.execute(sql.raw(statement));
    if (timeout !== undefined) {
      // Transaction-local, like the context: it ends with the transaction.
      await tx.execute(
        sql`SELECT pg_catalog.set_config('statement_timeout', ${`${timeout}ms`}, true)`,
      );
    }
    return work(tx);
  });
}
