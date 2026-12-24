import { sql, type SQL } from 'drizzle-orm';
import type { DatabaseClients } from '../clients.js';
import {
  withTransactionContext,
  type ContextTransaction,
  type TransactionContext,
} from '../context/transaction-context.js';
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
// Student-keyed (S) and mixed (M) tables use the student-scope mode,
// checkStudentScopeIsolation() below (Milestone 1 task 8; review N-2, N-3).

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
  /** A constant of the update column's type, for the blind update probe. */
  readonly updateValue?: SQL;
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

/** What a probe ended with. */
export type ProbeOutcome =
  { kind: 'refused' } | { kind: 'ok'; value: unknown } | { kind: 'error'; code: string };

/** A probe context: a tenant scope, or self scope when `personId` is set. */
export function probeContext(tenantIds: readonly string[], personId: string | null = null) {
  return { tenantIds, personId, scopeAll: false } satisfies TransactionContext;
}

/** Runs `work` in a transaction that is always rolled back; a 42501 refusal is `refused`. */
export async function probe(
  clients: DatabaseClients,
  context: TransactionContext,
  work: (tx: ContextTransaction) => Promise<unknown>,
): Promise<ProbeOutcome> {
  try {
    await withTransactionContext(clients.writer, context, async (tx) => {
      throw new RollbackProbe(await work(tx));
    });
    return { kind: 'error', code: 'no-rollback' };
  } catch (error) {
    if (error instanceof RollbackProbe) return { kind: 'ok', value: error.result };
    const code =
      errorCode(error) ?? `no SQLSTATE (${error instanceof Error ? error.message : 'unknown'})`;
    return code === REFUSED ? { kind: 'refused' } : { kind: 'error', code };
  }
}

/** The rows a write probe touched. */
export function rowCount(value: unknown): number {
  return (value as { rowCount?: number | null }).rowCount ?? 0;
}

/**
 * Blind writes: an UPDATE to a constant and a DELETE with no WHERE read no
 * column, so PostgreSQL applies only the UPDATE or DELETE policy, not the
 * SELECT policy. A probe with a WHERE clause would be masked by a correct
 * SELECT policy and miss a loose write policy (M1-8 security review). Each
 * may touch at most the rows the caller can read. An error aborts the
 * statement, so it changed nothing and is not a finding here (foreign keys
 * and append-only triggers refuse such writes on purpose).
 */
export async function blindWriteViolations(
  clients: DatabaseClients,
  context: TransactionContext,
  table: SQL,
  updateColumn: ReturnType<typeof sql.identifier>,
  updateValue: SQL | undefined,
  readable: number,
): Promise<string[]> {
  const found: string[] = [];
  if (updateValue !== undefined) {
    const update = await probe(clients, context, async (tx) =>
      tx.execute(sql`UPDATE ${table} SET ${updateColumn} = ${updateValue}`),
    );
    if (update.kind === 'ok' && rowCount(update.value) > readable) {
      found.push(`a blind update changes ${rowCount(update.value)} row(s), it reads ${readable}`);
    }
  }
  const remove = await probe(clients, context, async (tx) => tx.execute(sql`DELETE FROM ${table}`));
  if (remove.kind === 'ok' && rowCount(remove.value) > readable) {
    found.push(`a blind delete removes ${rowCount(remove.value)} row(s), it reads ${readable}`);
  }
  return found;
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
      const read = await probe(clients, probeContext(scope), async (tx) => {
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

      const unset = await probe(clients, probeContext([]), async (tx) => {
        const result = await tx.execute<{ one: number }>(sql`SELECT 1 AS one FROM ${table}`);
        return result.rows.length;
      });
      if (unset.kind === 'ok' && unset.value !== 0) add('reads rows with no tenant context');
      if (unset.kind === 'error') add(`read without context failed with ${unset.code}`);

      const update = await probe(clients, probeContext(scope), async (tx) =>
        tx.execute(
          sql`UPDATE ${table} SET ${updateColumn} = ${updateColumn}
               WHERE ${tenantColumn} = ${options.other}::uuid`,
        ),
      );
      if (update.kind === 'ok' && rowCount(update.value) > 0) add("updates another tenant's rows");
      if (update.kind === 'error') add(`update failed with ${update.code}`);

      const remove = await probe(clients, probeContext(scope), async (tx) =>
        tx.execute(sql`DELETE FROM ${table} WHERE ${tenantColumn} = ${options.other}::uuid`),
      );
      if (remove.kind === 'ok' && rowCount(remove.value) > 0) add("deletes another tenant's rows");
      if (remove.kind === 'error') add(`delete failed with ${remove.code}`);

      const readable = read.kind === 'ok' ? (read.value as string[]).length : 0;
      for (const message of await blindWriteViolations(
        clients,
        probeContext(scope),
        table,
        updateColumn,
        options.updateValue,
        readable,
      )) {
        add(message);
      }

      if (options.insertProbe !== undefined) {
        const statement = options.insertProbe(options.other);
        const insert = await probe(clients, probeContext(scope), async (tx) =>
          tx.execute(statement),
        );
        if (insert.kind === 'ok') add('inserts a row for another tenant');
        if (insert.kind === 'error') add(`insert failed with ${insert.code}, not 42501`);
      }
    } finally {
      await clients.close();
    }
  }
  return violations;
}

/** The franchise half of a student-scope probe (D4: links decide, not rows). */
export interface StudentScopeFranchiseProbe {
  /** The probe scope: the caller's tenants. */
  readonly tenantIds: readonly string[];
  /** A student with rows and a current link to one of `tenantIds`. */
  readonly linked: string;
  /**
   * Students with rows and no current link to `tenantIds`: another
   * franchise's student, a student whose link has closed (DM-6), a student
   * whose link starts later.
   */
  readonly unlinked: readonly string[];
  /**
   * Kind M (required with `tenantColumn`): a tenant outside `tenantIds`
   * that has rows without a student. The caller seeds them; the kit cannot
   * see them through the wall it probes.
   */
  readonly otherTenant?: string;
}

/** The self half of a student-scope probe (02 D4 self scope). */
export interface StudentScopeSelfProbe {
  /** The acting student, with rows; no tenant scope. */
  readonly student: string;
  /** Another student with rows. */
  readonly other: string;
}

/** Options of {@link checkStudentScopeIsolation}. */
export interface StudentScopeKitOptions {
  readonly database: TestDatabase;
  /** Schema-qualified table, for example `assessment.attempts`. */
  readonly table: string;
  /** The column that holds the row's student; defaults to `student_id`. */
  readonly studentColumn?: string;
  /**
   * Kind M only: the tenant column. Rows without a student are then probed
   * as tenant-keyed rows; rows with a student never pass on tenant alone.
   */
  readonly tenantColumn?: string;
  readonly franchise: StudentScopeFranchiseProbe;
  readonly self: StudentScopeSelfProbe;
  /** Roles to probe; defaults to every D17 login role. */
  readonly roles?: readonly LoginRole[];
  /** Roles that must see the linked student (franchise) and their own rows (self). */
  readonly readers?: readonly LoginRole[];
  /** A column set to itself by the update probe. */
  readonly updateColumn: string;
  /** A constant of the update column's type, for the blind update probe. */
  readonly updateValue: SQL;
  /** Builds an INSERT of one row for the given student. */
  readonly insertProbe?: (studentId: string) => SQL;
  /** Kind M: builds an INSERT of one row without a student for the given tenant. */
  readonly insertTenantProbe?: (tenantId: string) => SQL;
}

interface VisibleRow {
  readonly student: string | null;
  readonly tenant: string | null;
}

/**
 * Student-scope mode of the kit for kinds S and M (Milestone 1 task 8;
 * database design D4, DM-6; decision log 2026-12-18, review N-2). For every
 * login role it probes two callers, a franchise (tenant scope) and a
 * student (self scope), and reports a violation when:
 *
 * - a visible row's student is outside `app.scope_students` for that caller,
 *   or is one of the named out-of-scope students (checked without the view,
 *   so a broken view cannot hide a leak);
 * - kind M: a visible row without a student belongs to a tenant outside the
 *   scope;
 * - a row is visible with no context at all;
 * - an out-of-scope student's rows can be updated or deleted, or a row can
 *   be inserted for that student;
 * - a role in `readers` sees nothing in scope (the probe would prove nothing).
 *
 * Every probe is rolled back. An empty result means the wall holds.
 */
export async function checkStudentScopeIsolation(
  options: StudentScopeKitOptions,
): Promise<string[]> {
  const studentColumnName = options.studentColumn ?? 'student_id';
  if (!QUALIFIED_NAME.test(options.table)) throw new Error('table must be schema.table');
  for (const column of [studentColumnName, options.updateColumn, options.tenantColumn]) {
    if (column !== undefined && !COLUMN_NAME.test(column)) {
      throw new Error('column names are lower-case identifiers');
    }
  }
  const { franchise, self } = options;
  if (franchise.unlinked.includes(franchise.linked)) {
    throw new Error('the linked student must not be among the unlinked ones');
  }
  if (options.tenantColumn !== undefined && franchise.otherTenant === undefined) {
    // Without it the kind M write probes would match no row and prove nothing.
    throw new Error('a kind M probe (tenantColumn) needs franchise.otherTenant');
  }
  if (franchise.otherTenant !== undefined && franchise.tenantIds.includes(franchise.otherTenant)) {
    throw new Error('the franchise scope must not hold `otherTenant`');
  }
  if (self.student === self.other) throw new Error('the self probe needs two students');

  const table = sql.raw(options.table);
  const studentColumn = sql.identifier(studentColumnName);
  const tenantSelect =
    options.tenantColumn === undefined
      ? sql`NULL::text`
      : sql`${sql.identifier(options.tenantColumn)}::text`;
  const updateColumn = sql.identifier(options.updateColumn);
  const callers = [
    {
      name: 'franchise',
      context: probeContext(franchise.tenantIds),
      tenants: franchise.tenantIds,
      mustSee: franchise.linked,
      outside: franchise.unlinked,
    },
    {
      name: 'self',
      context: probeContext([], self.student),
      tenants: [] as readonly string[],
      mustSee: self.student,
      outside: [self.other],
    },
  ];
  const violations: string[] = [];

  for (const role of options.roles ?? LOGIN_ROLES) {
    const clients = createTestClients(role, options.database);
    const isReader = options.readers?.includes(role) === true;
    try {
      for (const caller of callers) {
        const add = (message: string): void => {
          violations.push(`${role} on ${options.table} (${caller.name}): ${message}`);
        };
        // The caller's in-scope students, read in the same kind of context.
        // A role without access to the view has an empty scope.
        const scopeRead = await probe(clients, caller.context, async (tx) => {
          const result = await tx.execute<{ student: string }>(
            sql`SELECT student_id::text AS student FROM app.scope_students`,
          );
          return result.rows.map((row) => row.student);
        });
        const inScope = new Set(scopeRead.kind === 'ok' ? (scopeRead.value as string[]) : []);

        const read = await probe(clients, caller.context, async (tx) => {
          const result = await tx.execute<{ student: string | null; tenant: string | null }>(
            sql`SELECT ${studentColumn}::text AS student, ${tenantSelect} AS tenant FROM ${table}`,
          );
          return result.rows;
        });
        if (read.kind === 'error') add(`read failed with ${read.code}`);
        const rows = read.kind === 'ok' ? (read.value as VisibleRow[]) : [];
        const outsideView = rows.filter((row) => row.student !== null && !inScope.has(row.student));
        if (outsideView.length > 0) {
          add(`reads ${outsideView.length} row(s) of students outside app.scope_students`);
        }
        const named = rows.filter(
          (row) => row.student !== null && caller.outside.includes(row.student),
        );
        if (named.length > 0) add(`reads ${named.length} row(s) of out-of-scope students`);
        const noStudent = rows.filter((row) => row.student === null);
        const foreign = noStudent.filter(
          (row) => options.tenantColumn === undefined || !caller.tenants.includes(row.tenant ?? ''),
        );
        if (foreign.length > 0) {
          add(`reads ${foreign.length} row(s) without a student outside its tenants`);
        }
        if (isReader && !rows.some((row) => row.student === caller.mustSee)) {
          add('cannot read rows in its scope, so the probe proves nothing');
        }

        for (const message of await blindWriteViolations(
          clients,
          caller.context,
          table,
          updateColumn,
          options.updateValue,
          rows.length,
        )) {
          add(message);
        }
        // Kind M: rows without a student of a tenant outside the scope.
        if (options.tenantColumn !== undefined && caller.name === 'franchise') {
          const tenantColumn = sql.identifier(options.tenantColumn);
          const foreignRows = sql`${tenantColumn} = ${franchise.otherTenant}::uuid
                                  AND ${studentColumn} IS NULL`;
          const update = await probe(clients, caller.context, async (tx) =>
            tx.execute(
              sql`UPDATE ${table} SET ${updateColumn} = ${updateColumn} WHERE ${foreignRows}`,
            ),
          );
          if (update.kind === 'ok' && rowCount(update.value) > 0) {
            add("updates another tenant's rows without a student");
          }
          const remove = await probe(clients, caller.context, async (tx) =>
            tx.execute(sql`DELETE FROM ${table} WHERE ${foreignRows}`),
          );
          if (remove.kind === 'ok' && rowCount(remove.value) > 0) {
            add("deletes another tenant's rows without a student");
          }
          if (options.insertTenantProbe !== undefined) {
            const statement = options.insertTenantProbe(franchise.otherTenant ?? '');
            const insert = await probe(clients, caller.context, async (tx) =>
              tx.execute(statement),
            );
            if (insert.kind === 'ok') add('inserts a row without a student for another tenant');
            if (insert.kind === 'error') add(`insert failed with ${insert.code}, not 42501`);
          }
        }

        for (const student of caller.outside) {
          const update = await probe(clients, caller.context, async (tx) =>
            tx.execute(
              sql`UPDATE ${table} SET ${updateColumn} = ${updateColumn}
                   WHERE ${studentColumn} = ${student}::uuid`,
            ),
          );
          if (update.kind === 'ok' && rowCount(update.value) > 0) {
            add("updates an out-of-scope student's rows");
          }
          if (update.kind === 'error') add(`update failed with ${update.code}`);

          const remove = await probe(clients, caller.context, async (tx) =>
            tx.execute(sql`DELETE FROM ${table} WHERE ${studentColumn} = ${student}::uuid`),
          );
          if (remove.kind === 'ok' && rowCount(remove.value) > 0) {
            add("deletes an out-of-scope student's rows");
          }
          if (remove.kind === 'error') add(`delete failed with ${remove.code}`);

          if (options.insertProbe !== undefined) {
            const statement = options.insertProbe(student);
            const insert = await probe(clients, caller.context, async (tx) =>
              tx.execute(statement),
            );
            if (insert.kind === 'ok') add('inserts a row for an out-of-scope student');
            if (insert.kind === 'error') add(`insert failed with ${insert.code}, not 42501`);
          }
        }
      }

      const unset = await probe(clients, probeContext([]), async (tx) => {
        const result = await tx.execute<{ one: number }>(sql`SELECT 1 AS one FROM ${table}`);
        return result.rows.length;
      });
      if (unset.kind === 'ok' && unset.value !== 0) {
        violations.push(`${role} on ${options.table}: reads rows with no context`);
      }
      if (unset.kind === 'error') {
        violations.push(
          `${role} on ${options.table}: read without context failed with ${unset.code}`,
        );
      }
    } finally {
      await clients.close();
    }
  }
  return violations;
}
