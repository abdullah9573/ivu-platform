import type pg from 'pg';
import { ADVISORY_LOCK_KEYS, ADVISORY_LOCK_NAMESPACE } from '../db/advisory-locks.js';
import { canonicalJson, type LoadedRefdata } from './refdata-files.js';
import {
  refdataRows,
  type RefdataRow,
  type RefdataRows,
  type RefdataValue,
} from './refdata-rows.js';
import {
  REFDATA_SCHEMAS,
  REFDATA_TABLES,
  type ColumnType,
  type RefdataTable,
} from './refdata-tables.js';

// The reference-data sync (Milestone 1 task 1; database design D2, D9, D23;
// owner decision 2026-12-19 on Q-13): the stand-in for the control-plane
// push. It runs as app_refdata_sync, the only role that writes kind R
// tables, and:
//
// - plans first: the difference between the files and the database, table
//   by table. A change to a column the table does not allow to change (an
//   approved version, a policy, a role's level), or a row missing from the
//   files that may never be removed, is a refusal, and a plan with any
//   refusal writes nothing;
// - applies one transaction per module schema (D9: no transaction spans two
//   modules, so a module can move to its own cluster), in a fixed order,
//   under one session-level advisory lock (key 8), so two runs never mix;
// - records every run (applied or failed) with the checksum of the files,
//   and an audit event, through core.record_refdata_run() (owner
//   fn_core_refdata), so app_refdata_sync itself writes only kind R tables.
//
// Applying the same files twice changes nothing: the second plan is empty.
// A role-catalog change emits core.role.access_changed through the catalog
// trigger (migration 20261219002600), and the OpenFGA sync follows (task 13).

/** One planned row change. */
export interface RefdataChange {
  readonly table: string;
  readonly kind: 'insert' | 'update' | 'delete';
  /** The row's key, for the plan output. */
  readonly key: string;
  /** The full row (insert) or the key columns (update, delete). */
  readonly row: RefdataRow;
  /** Changed columns with their old and new values (update only). */
  readonly columns?: readonly { column: string; from: unknown; to: unknown }[];
}

/** A change the rules forbid; the plan is refused as a whole. */
export interface RefdataRefusal {
  readonly table: string;
  readonly key: string;
  readonly reason: string;
}

/** The difference between the files and the database. */
export interface RefdataPlan {
  readonly checksum: string;
  readonly changes: readonly RefdataChange[];
  readonly refusals: readonly RefdataRefusal[];
}

/** The outcome of an apply. */
export interface RefdataApplyResult {
  readonly plan: RefdataPlan;
  readonly runId: string;
  readonly inserted: number;
  readonly updated: number;
  readonly deleted: number;
}

/** Thrown when a plan has refusals: nothing was written. */
export class RefdataRefusedError extends Error {
  override readonly name = 'RefdataRefusedError';

  constructor(readonly plan: RefdataPlan) {
    super(
      `reference-data change refused (approved rows never change; add a new version):\n${plan.refusals
        .map((refusal) => `  ! ${refusal.table} ${refusal.key}: ${refusal.reason}`)
        .join('\n')}`,
    );
  }
}

const IDENTIFIER = /^[a-z_][a-z0-9_]*$/;

function identifier(name: string): string {
  // Names come from REFDATA_TABLES (code constants), never from the files.
  if (!IDENTIFIER.test(name)) throw new Error(`unexpected identifier ${name}`);
  return name;
}

function tableName(table: RefdataTable): string {
  return table.table
    .split('.')
    .map((part) => identifier(part))
    .join('.');
}

/** A value in a form both sides share: dates as text, instants in UTC, JSON canonical. */
function normalize(type: ColumnType, value: unknown): string {
  if (value === null || value === undefined) return 'null';
  switch (type) {
    case 'timestamptz':
      return new Date(value as string).toISOString();
    case 'jsonb':
      return canonicalJson(value);
    default:
      return JSON.stringify(value);
  }
}

function keyOf(table: RefdataTable, row: Readonly<Record<string, unknown>>): string {
  return table.key.map((column) => normalize(table.columns[column]!, row[column])).join('|');
}

function displayKey(table: RefdataTable, row: Readonly<Record<string, unknown>>): string {
  return table.key.map((column) => String(row[column])).join('|');
}

async function readTable(
  client: pg.ClientBase,
  table: RefdataTable,
): Promise<Record<string, unknown>[]> {
  const columns = Object.keys(table.columns).map(identifier).join(', ');
  // to_jsonb gives one representation for every type: uuid and text as
  // strings, dates as YYYY-MM-DD, instants with an offset, jsonb as JSON.
  const result = await client.query<{ row: Record<string, unknown> }>(
    `SELECT pg_catalog.to_jsonb(t) AS row FROM (SELECT ${columns} FROM ${tableName(table)}) t`,
  );
  return result.rows.map((entry) => entry.row);
}

/**
 * Plans the change from the database to the files, without writing. The
 * caller decides what to do with refusals (applyRefdata refuses the plan).
 */
export async function planRefdata(
  client: pg.ClientBase,
  loaded: LoadedRefdata,
): Promise<RefdataPlan> {
  const desired: RefdataRows = refdataRows(loaded.set);
  const changes: RefdataChange[] = [];
  const refusals: RefdataRefusal[] = [];
  /** Keys of the rows each table already holds (parents come first). */
  const existing = new Map<string, ReadonlySet<string>>();
  for (const table of REFDATA_TABLES) {
    const current = new Map(
      (await readTable(client, table)).map((row) => [keyOf(table, row), row] as const),
    );
    existing.set(table.table, new Set(current.keys()));
    const wanted = desired.get(table.table) ?? [];
    const wantedKeys = new Set<string>();
    for (const row of wanted) {
      const key = keyOf(table, row);
      wantedKeys.add(key);
      const found = current.get(key);
      if (found === undefined) {
        // B1: never add a child row to a parent the database already holds.
        if (
          table.parent !== undefined &&
          existing.get(table.parent.table)?.has(normalize('uuid', row[table.parent.column])) ===
            true
        ) {
          refusals.push({
            table: table.table,
            key: displayKey(table, row),
            reason: `a row is added to the existing ${table.parent.table} row; approved rows never change, add a new version`,
          });
          continue;
        }
        changes.push({ table: table.table, kind: 'insert', key: displayKey(table, row), row });
        continue;
      }
      const changed: { column: string; from: unknown; to: unknown }[] = [];
      for (const [column, type] of Object.entries(table.columns)) {
        const from = found[column] ?? null;
        const to = row[column] ?? null;
        if (normalize(type, from) === normalize(type, to)) continue;
        changed.push({ column, from, to });
        const rule = table.mutable[column];
        const reason =
          rule === undefined
            ? `${column} never changes once approved`
            : rule === 'once' && from !== null
              ? `${column} is set once and never changed`
              : rule === 'retire' && to !== 'retired'
                ? `${column} may only become retired`
                : undefined;
        if (reason !== undefined) {
          refusals.push({ table: table.table, key: displayKey(table, row), reason });
        }
      }
      if (changed.length > 0) {
        const keyRow = Object.fromEntries(table.key.map((column) => [column, row[column]!]));
        changes.push({
          table: table.table,
          kind: 'update',
          key: displayKey(table, row),
          row: keyRow,
          columns: changed,
        });
      }
    }
    for (const [key, row] of current) {
      if (wantedKeys.has(key)) continue;
      if (table.removal === 'delete') {
        const keyRow = Object.fromEntries(
          table.key.map((column) => [column, row[column] as RefdataValue]),
        );
        changes.push({
          table: table.table,
          kind: 'delete',
          key: displayKey(table, row),
          row: keyRow,
        });
      } else {
        refusals.push({
          table: table.table,
          key: displayKey(table, row),
          reason:
            'the row is missing from the files; reference rows are retired or ended, never removed',
        });
      }
    }
  }
  return { checksum: loaded.checksum, changes, refusals };
}

function parameter(type: ColumnType, value: RefdataValue | undefined): unknown {
  if (value === null || value === undefined) return null;
  return type === 'jsonb' ? JSON.stringify(value) : value;
}

async function writeChanges(
  client: pg.ClientBase,
  table: RefdataTable,
  changes: readonly RefdataChange[],
): Promise<void> {
  const name = tableName(table);
  const columns = Object.keys(table.columns);
  const inserts = changes.filter((change) => change.kind === 'insert');
  // One statement per table and chunk, so the catalog trigger (statement
  // level) emits one event per changed role, not one per row.
  for (let start = 0; start < inserts.length; start += 500) {
    const chunk = inserts.slice(start, start + 500);
    const values: unknown[] = [];
    const tuples = chunk.map((change) => {
      const placeholders = columns.map((column) => {
        values.push(parameter(table.columns[column]!, change.row[column]));
        return `$${values.length}::${table.columns[column]!}`;
      });
      return `(${placeholders.join(', ')})`;
    });
    await client.query(
      `INSERT INTO ${name} (${columns.map(identifier).join(', ')}) VALUES ${tuples.join(', ')}`,
      values,
    );
  }
  for (const change of changes.filter((entry) => entry.kind === 'update')) {
    const values: unknown[] = [];
    const sets = (change.columns ?? []).map(({ column, to }) => {
      values.push(parameter(table.columns[column]!, to as RefdataValue));
      return `${identifier(column)} = $${values.length}::${table.columns[column]!}`;
    });
    if (table.touchesUpdatedAt) sets.push('updated_at = pg_catalog.now()');
    const where = table.key.map((column) => {
      values.push(parameter(table.columns[column]!, change.row[column]));
      return `${identifier(column)} = $${values.length}::${table.columns[column]!}`;
    });
    await client.query(
      `UPDATE ${name} SET ${sets.join(', ')} WHERE ${where.join(' AND ')}`,
      values,
    );
  }
}

async function deleteChanges(
  client: pg.ClientBase,
  table: RefdataTable,
  changes: readonly RefdataChange[],
): Promise<void> {
  const deletes = changes.filter((change) => change.kind === 'delete');
  if (deletes.length === 0) return;
  const values: unknown[] = [];
  const tuples = deletes.map((change) => {
    const placeholders = table.key.map((column) => {
      values.push(parameter(table.columns[column]!, change.row[column]));
      return `$${values.length}::${table.columns[column]!}`;
    });
    return `(${placeholders.join(', ')})`;
  });
  await client.query(
    `DELETE FROM ${tableName(table)} WHERE (${table.key.map(identifier).join(', ')}) IN (VALUES ${tuples.join(', ')})`,
    values,
  );
}

async function recordRun(
  pool: pg.Pool,
  checksum: string,
  status: 'applied' | 'failed',
  counts: { inserted: number; updated: number; deleted: number },
  startedAt: Date,
  includesFixtures: boolean,
): Promise<string> {
  const result = await pool.query<{ id: string }>(
    `SELECT core.record_refdata_run($1, $2, $3, $4, $5, $6, $7)::text AS id`,
    [
      checksum,
      status,
      counts.inserted,
      counts.updated,
      counts.deleted,
      startedAt.toISOString(),
      includesFixtures,
    ],
  );
  return result.rows[0]!.id;
}

/** Options of applyRefdata. */
export interface ApplyRefdataOptions {
  /** Plan and return without writing or recording a run. */
  readonly dryRun?: boolean;
  /** The clock for the run's start (tests inject one). */
  readonly now?: () => Date;
}

/**
 * Applies the files to the database of `pool`, which must log in as
 * app_refdata_sync. Refuses the whole plan if any change is forbidden.
 * With `dryRun`, returns the plan and writes nothing.
 */
export async function applyRefdata(
  pool: pg.Pool,
  loaded: LoadedRefdata,
  options: ApplyRefdataOptions = {},
): Promise<RefdataApplyResult> {
  const lock = await pool.connect();
  try {
    if (!options.dryRun) {
      // Session level: the run spans one transaction per module (D9).
      await lock.query('SELECT pg_catalog.pg_advisory_lock($1, $2)', [
        ADVISORY_LOCK_NAMESPACE,
        ADVISORY_LOCK_KEYS.refdataSync,
      ]);
    }
    try {
      const startedAt = (options.now ?? (() => new Date()))();
      const plan = await planRefdata(lock, loaded);
      if (plan.refusals.length > 0) throw new RefdataRefusedError(plan);
      const counts = { inserted: 0, updated: 0, deleted: 0 };
      if (options.dryRun) return { plan, runId: '', ...counts };
      try {
        for (const schema of REFDATA_SCHEMAS) {
          const tables = REFDATA_TABLES.filter((table) => table.schema === schema);
          const changes = plan.changes.filter((change) =>
            tables.some((table) => table.table === change.table),
          );
          if (changes.length === 0) continue;
          const client = await pool.connect();
          try {
            await client.query('BEGIN');
            // Removals first (junction rows only), children before parents.
            for (const table of [...tables].reverse()) {
              await deleteChanges(
                client,
                table,
                changes.filter((change) => change.table === table.table),
              );
            }
            for (const table of tables) {
              await writeChanges(
                client,
                table,
                changes.filter((change) => change.table === table.table),
              );
            }
            await client.query('COMMIT');
          } catch (error) {
            await client.query('ROLLBACK');
            throw error;
          } finally {
            client.release();
          }
          for (const change of changes) {
            if (change.kind === 'insert') counts.inserted += 1;
            else if (change.kind === 'update') counts.updated += 1;
            else counts.deleted += 1;
          }
        }
      } catch (error) {
        // The modules applied so far stay applied; a new run converges.
        await recordRun(
          pool,
          loaded.checksum,
          'failed',
          counts,
          startedAt,
          loaded.includesFixtures,
        ).catch(() => undefined);
        throw error;
      }
      const runId = await recordRun(
        pool,
        loaded.checksum,
        'applied',
        counts,
        startedAt,
        loaded.includesFixtures,
      );
      return { plan, runId, ...counts };
    } finally {
      if (!options.dryRun) {
        await lock.query('SELECT pg_catalog.pg_advisory_unlock($1, $2)', [
          ADVISORY_LOCK_NAMESPACE,
          ADVISORY_LOCK_KEYS.refdataSync,
        ]);
      }
    }
  } finally {
    lock.release();
  }
}

function show(value: unknown): string {
  return value !== null && typeof value === 'object' ? canonicalJson(value) : String(value);
}

/** The plan as text: one line per change and a summary (the CI dry-run diff). */
export function formatRefdataPlan(plan: RefdataPlan): string {
  const lines = [`reference data checksum ${plan.checksum}`];
  for (const change of plan.changes) {
    if (change.kind === 'insert') lines.push(`+ ${change.table} ${change.key}`);
    else if (change.kind === 'delete') lines.push(`- ${change.table} ${change.key}`);
    else {
      const detail = (change.columns ?? [])
        .map(({ column, from, to }) => `${column} ${show(from)} -> ${show(to)}`)
        .join('; ');
      lines.push(`~ ${change.table} ${change.key}: ${detail}`);
    }
  }
  for (const refusal of plan.refusals) {
    lines.push(`! ${refusal.table} ${refusal.key}: ${refusal.reason}`);
  }
  const count = (kind: RefdataChange['kind']) =>
    plan.changes.filter((change) => change.kind === kind).length;
  lines.push(
    `${count('insert')} insert(s), ${count('update')} update(s), ${count('delete')} delete(s), ${plan.refusals.length} refusal(s)`,
  );
  return lines.join('\n');
}
