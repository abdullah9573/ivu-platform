import { sql } from 'drizzle-orm';
import {
  withTransactionContext,
  type Database,
  type TransactionContext,
} from '../../../../platform/index.js';

// Franchise tenants from approved applications (Milestone 1 task 19; FMS-01,
// FMS-05; database design D3, D13; review V-N5; migration 20261222110300).
// core.create_franchise_tenant() is the only way a franchise tenant is born:
// it reads the approved franchise application itself (type, parent, name,
// country), checks the caller's HQ permission and scope under the tree lock,
// returns the tenant already made from that application instead of a second
// one, and writes the tree, its audit and outbox events and the first
// timeline row. The franchise module calls this after it committed the
// approval, in a transaction of its own (D9: one module schema per
// transaction).

/** Thrown when the database refuses the creation; `code` is a fixed `tenancy.<code>`. */
export class FranchiseTenantRefusedError extends Error {
  override readonly name = 'FranchiseTenantRefusedError';

  constructor(readonly code: string) {
    super(code);
  }
}

/** The `core.<code>:` prefix of a database refusal, if any. */
function refusalCode(error: unknown): string | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current instanceof Error; depth += 1) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code)) {
      return /^core\.([a-z_]+):/.exec(current.message)?.[1];
    }
    current = current.cause;
  }
  return undefined;
}

/**
 * Creates (or finds) the franchise tenant of an approved application, in the
 * caller's own scope, and returns its id. A database refusal becomes a
 * FranchiseTenantRefusedError with a fixed code; its message never leaves.
 */
export async function createFranchiseTenant(
  db: Database,
  context: TransactionContext,
  input: { readonly applicationId: string; readonly timezone: string },
): Promise<string> {
  try {
    return await withTransactionContext(db, context, async (tx) => {
      const result = await tx.execute<{ id: string }>(
        sql`SELECT core.create_franchise_tenant(${input.applicationId}::uuid,
                                                ${input.timezone})::text AS id`,
      );
      const id = result.rows[0]?.id;
      if (id === undefined) throw new Error('tenancy.franchise_tenant_missing');
      return id;
    });
  } catch (error) {
    const code = refusalCode(error);
    if (code === undefined) throw error;
    throw new FranchiseTenantRefusedError(`tenancy.${code}`);
  }
}

/** True when the time zone is one PostgreSQL knows (checked before an approval). */
export async function isKnownTimezone(
  db: Database,
  context: TransactionContext,
  timezone: string,
): Promise<boolean> {
  return withTransactionContext(db, context, async (tx) => {
    const result = await tx.execute<{ known: boolean }>(
      sql`SELECT EXISTS (SELECT 1 FROM pg_catalog.pg_timezone_names z
                          WHERE z.name = ${timezone}) AS known`,
    );
    return result.rows[0]?.known === true;
  });
}
