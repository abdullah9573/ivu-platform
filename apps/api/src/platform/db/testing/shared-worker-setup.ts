import pg from 'pg';
import { inject } from 'vitest';
import { APP_DATABASE } from './postgres-container.js';
import {
  dockerSuperuserShell,
  ensureScratchDatabase,
  restoreDatabaseNames,
  rewriteDatabaseNames,
  scratchPhysicalName,
  type SharedRunInfo,
} from './shared-postgres.js';
import { SCRATCH_DATABASES, type ScratchDatabase } from './test-database.js';

// Vitest setup file of the shared local path (IVU_TEST_SHARED=1 only; see
// vitest.integration.config.ts). Test files and the app under test name
// databases by their logical names (`ivu`, `scratch_*`); on the shared
// server each run has its own copies, so every node-postgres connection to
// a logical name is sent to this run's copy instead, which is made from its
// template the first time a test connects to it. The few statements that
// name a database (`... DATABASE scratch_x ...`) are pointed at the copy
// too, and query results and errors name the logical databases again, so a
// test sees what it would see on the container path. Changing all call sites would touch most test files for a local-only
// concern; this keeps the routing in one place. Other names are left alone.

interface RoutableClient {
  connectionParameters: { database?: string };
  database?: string;
}

type ConnectCallback = (error: Error | null) => void;
type Connect = (this: RoutableClient, callback?: ConnectCallback) => Promise<void> | undefined;
type Query = (this: unknown, ...args: unknown[]) => unknown;

const ROUTED = Symbol.for('ivu.test.sharedDatabaseRouting');

/** Maps logical names to this run's databases and makes scratch copies on first use. */
class DatabaseRouter {
  private readonly shell;
  private readonly scratch = new Set<string>(SCRATCH_DATABASES);
  private readonly made = new Map<string, Promise<void>>();

  constructor(private readonly run: SharedRunInfo) {
    this.shell = dockerSuperuserShell(run.postgresContainer);
  }

  /** This run's stand-in for `ivu`. */
  get runDatabase(): string {
    return this.run.runDatabase;
  }

  /** The run's database for a logical name, or undefined for any other name. */
  physical(logical: string): string | undefined {
    if (logical === APP_DATABASE) return this.run.runDatabase;
    if (this.scratch.has(logical)) {
      return scratchPhysicalName(this.run.runDatabase, logical as ScratchDatabase);
    }
    return undefined;
  }

  /** Resolves once the run's copy of a logical database exists. */
  ready(logical: string): Promise<void> {
    if (!this.scratch.has(logical)) return Promise.resolve();
    let pending = this.made.get(logical);
    if (pending === undefined) {
      pending = ensureScratchDatabase(this.shell, this.run, logical as ScratchDatabase).catch(
        (error: unknown) => {
          this.made.delete(logical);
          throw error;
        },
      );
      this.made.set(logical, pending);
    }
    return pending;
  }

  /** SQL text with `DATABASE <logical name>` pointed at the run's database. */
  rewrite(sql: string): string {
    return rewriteDatabaseNames(sql, (name) => this.physical(name));
  }
}

function routeConnect(proto: Record<string, unknown>, router: DatabaseRouter): void {
  const original = proto.connect as Connect;
  proto.connect = function connect(this: RoutableClient, callback?: ConnectCallback) {
    const logical = this.connectionParameters.database ?? '';
    const physical = router.physical(logical);
    if (physical === undefined) return original.call(this, callback);
    this.connectionParameters.database = physical;
    this.database = physical;
    const ready = router.ready(logical);
    if (typeof callback === 'function') {
      ready.then(() => original.call(this, callback), callback);
      return undefined;
    }
    return ready.then(() => original.call(this));
  } satisfies Connect;
}

/** The query with its SQL text routed, or undefined when it is passed on untouched. */
function routedQuery(first: unknown, router: DatabaseRouter): unknown {
  if (typeof first === 'string') return router.rewrite(first);
  // A plain query config ({ text, values }); query objects with their own
  // submit() (cursors, streams) are passed on untouched.
  if (
    first !== null &&
    typeof first === 'object' &&
    typeof (first as { text?: unknown }).text === 'string' &&
    typeof (first as { submit?: unknown }).submit !== 'function'
  ) {
    const config = first as { text: string };
    return { ...config, text: router.rewrite(config.text) };
  }
  return undefined;
}

/** Results and errors name the logical databases again, as on the container path. */
function restoreResult(result: unknown, runDatabase: string): unknown {
  for (const one of Array.isArray(result) ? result : [result]) {
    const rows = (one as { rows?: unknown } | undefined)?.rows;
    if (!Array.isArray(rows)) continue;
    for (const row of rows as Record<string, unknown>[]) {
      for (const [key, value] of Object.entries(row)) {
        row[key] = restoreValue(value, runDatabase);
      }
    }
  }
  return result;
}

function restoreValue(value: unknown, runDatabase: string): unknown {
  if (typeof value === 'string') return restoreDatabaseNames(value, runDatabase);
  if (Array.isArray(value)) return value.map((item) => restoreValue(item, runDatabase));
  return value;
}

function restoreError(error: unknown, runDatabase: string): unknown {
  if (!(error instanceof Error)) return error;
  error.message = restoreDatabaseNames(error.message, runDatabase);
  // PostgreSQL errors also carry the name in their detail and hint.
  const fields = error as Error & { detail?: unknown; hint?: unknown };
  if (typeof fields.detail === 'string') {
    fields.detail = restoreDatabaseNames(fields.detail, runDatabase);
  }
  if (typeof fields.hint === 'string') fields.hint = restoreDatabaseNames(fields.hint, runDatabase);
  return error;
}

function routeQueryText(proto: Record<string, unknown>, router: DatabaseRouter): void {
  const original = proto.query as Query;
  const run = router.runDatabase;
  proto.query = function query(this: unknown, first: unknown, ...rest: unknown[]) {
    const routed = routedQuery(first, router);
    if (routed === undefined) return original.call(this, first, ...rest);
    const last = rest.at(-1);
    if (typeof last === 'function') {
      const callback = last as (error: unknown, result: unknown) => void;
      return original.call(this, routed, ...rest.slice(0, -1), (error: unknown, result: unknown) =>
        callback(restoreError(error, run), restoreResult(result, run)),
      );
    }
    return (original.call(this, routed, ...rest) as Promise<unknown>).then(
      (result) => restoreResult(result, run),
      (error: unknown) => {
        throw restoreError(error, run);
      },
    );
  } satisfies Query;
}

function install(run: SharedRunInfo): void {
  const proto = pg.Client.prototype as unknown as Record<string | symbol, unknown>;
  // node-postgres is loaded once per worker process; route it once.
  if (proto[ROUTED] === true) return;
  proto[ROUTED] = true;
  const router = new DatabaseRouter(run);
  routeConnect(proto as Record<string, unknown>, router);
  routeQueryText(proto as Record<string, unknown>, router);
}

const run = inject('sharedRun');
if (run !== undefined) install(run);
