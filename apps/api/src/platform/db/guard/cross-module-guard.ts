import type { Pool, PoolClient } from 'pg';
import { MODULE_OF_SCHEMA } from '../schemas.js';
import { maskSql, splitStatements } from '../sql/sql-text.js';

// Test-time guard for module boundaries (database design D9, threat model
// PG-9). It fails when one SQL statement names tables in two module schemas,
// or when one transaction touches two module schemas. The one built-in
// exception is a plain `INSERT INTO audit.events ... VALUES ...` (no SELECT,
// ON CONFLICT or RETURNING): one audit schema exists per database cluster, so
// that insert stays local even after a module moves out (D9, D12).
//
// The integration-test harness installs it on every pool it creates. It reads
// only SQL text, so it never changes what reaches the database.
//
// Known limit: it sees schema-qualified names only. An unqualified name that
// PostgreSQL resolves through search_path (`SELECT * FROM tenants`) is not
// counted. Drizzle tables are declared with pgSchema() and always render
// qualified names; hand-written SQL in modules must qualify every name too
// (apps/api/AGENTS.md). Function bodies run inside the database and are not
// seen either; SECURITY DEFINER source reads are reviewed per function (D3).

const QUALIFIED_NAME =
  /(?:"((?:[^"]|"")+)"|([A-Za-z_][A-Za-z0-9_$]*))\s*\.\s*(?:"((?:[^"]|"")+)"|([A-Za-z_][A-Za-z0-9_$]*))/g;
const AUDIT_EVENTS_INSERT =
  /^\s*insert\s+into\s+(?:"audit"|audit)\s*\.\s*(?:"events"|events)(?![A-Za-z0-9_$"])/i;
const AUDIT_INSERT_EXTRAS = /\b(?:select|on\s+conflict|returning|update|delete)\b/i;

export interface StatementAnalysis {
  /** Modules this statement touches, not counting an allowed audit insert. */
  readonly modules: ReadonlySet<string>;
  /** True for the one allowed cross-module write: a plain audit event insert. */
  readonly isAllowedAuditInsert: boolean;
}

function identifier(quoted: string | undefined, plain: string | undefined): string {
  return quoted !== undefined ? quoted.replace(/""/g, '"') : (plain ?? '').toLowerCase();
}

/** Lists the module schemas named in one SQL statement. */
export function analyzeStatement(statement: string): StatementAnalysis {
  const code = maskSql(statement, { maskLiterals: true });
  const touched: { module: string; schema: string; table: string }[] = [];
  for (const match of code.matchAll(QUALIFIED_NAME)) {
    const schema = identifier(match[1], match[2]);
    const module = MODULE_OF_SCHEMA[schema];
    if (module !== undefined) {
      touched.push({ module, schema, table: identifier(match[3], match[4]) });
    }
  }
  const isAllowedAuditInsert =
    AUDIT_EVENTS_INSERT.test(code) &&
    !AUDIT_INSERT_EXTRAS.test(code) &&
    touched.every((name) => name.schema === 'audit' && name.table === 'events');
  return {
    modules: new Set(isAllowedAuditInsert ? [] : touched.map((name) => name.module)),
    isAllowedAuditInsert,
  };
}

export interface CrossModuleAllowRule {
  /** The module combination that may appear together. */
  readonly modules: readonly string[];
  /** Why this exception is safe (required, reviewed with the code). */
  readonly reason: string;
}

/**
 * The reviewed exceptions to D9 that the test harness allows (database
 * design D9: "existing exceptions must be allowlisted with a reason").
 * Each entry has a decision-log row.
 */
export const CROSS_MODULE_ALLOWLIST: readonly CrossModuleAllowRule[] = [
  {
    modules: ['admissions', 'privacy'],
    reason:
      'a lead and its consent event commit together, and lead reads show the current consent ' +
      '(Milestone 1 task 23, OPS-02; decision log 2026-12-22). If admissions moves to its own ' +
      'cluster, the consent write becomes an outbox event first.',
  },
];

export interface CrossModuleGuardOptions {
  readonly allow?: readonly CrossModuleAllowRule[];
}

/** Thrown when a statement or transaction crosses a module boundary. */
export class CrossModuleViolation extends Error {
  override readonly name = 'CrossModuleViolation';

  constructor(
    readonly scope: 'statement' | 'transaction',
    readonly modules: readonly string[],
  ) {
    super(
      `Cross-module ${scope}: touches the module schemas ${modules.join(', ')} ` +
        '(database design D9). Use the owning module API or an outbox event instead; ' +
        'the only allowed cross-module write is a plain INSERT INTO audit.events.',
    );
  }
}

const BEGIN = /^\s*(?:begin|start\s+transaction)\b/i;
const END = /^\s*(?:commit|end|abort|rollback)\b(?!\s+(?:to|prepared)\b)/i;

/** Tracks one database connection's transaction. */
export class GuardSession {
  private inTransaction = false;
  private readonly transactionModules = new Set<string>();

  constructor(private readonly guard: CrossModuleGuard) {}

  /** Checks SQL text before it is sent. Throws CrossModuleViolation. */
  observe(text: string): void {
    for (const statement of splitStatements(text)) {
      const code = maskSql(statement, { maskLiterals: true });
      if (BEGIN.test(code)) {
        this.inTransaction = true;
        this.transactionModules.clear();
        continue;
      }
      if (END.test(code)) {
        this.inTransaction = false;
        this.transactionModules.clear();
        continue;
      }
      const { modules } = analyzeStatement(statement);
      if (!this.guard.isAllowed(modules)) {
        throw new CrossModuleViolation('statement', [...modules].sort());
      }
      if (this.inTransaction) {
        const combined = new Set([...this.transactionModules, ...modules]);
        if (!this.guard.isAllowed(combined)) {
          throw new CrossModuleViolation('transaction', [...combined].sort());
        }
        for (const module of modules) this.transactionModules.add(module);
      }
    }
  }
}

export class CrossModuleGuard {
  private readonly allow: readonly CrossModuleAllowRule[];

  constructor(options: CrossModuleGuardOptions = {}) {
    this.allow = options.allow ?? [];
    for (const rule of this.allow) {
      if (rule.reason.trim() === '') {
        throw new Error('Every cross-module allowlist entry needs a reason');
      }
    }
  }

  newSession(): GuardSession {
    return new GuardSession(this);
  }

  isAllowed(modules: ReadonlySet<string>): boolean {
    if (modules.size <= 1) return true;
    return this.allow.some((rule) => [...modules].every((module) => rule.modules.includes(module)));
  }
}

type QueryFunction = (...args: unknown[]) => unknown;

function queryText(first: unknown): string | undefined {
  if (typeof first === 'string') return first;
  if (typeof first === 'object' && first !== null && 'text' in first) {
    const text = (first as { text: unknown }).text;
    return typeof text === 'string' ? text : undefined;
  }
  return undefined;
}

/** Wraps one client's `query` so every statement passes the guard first. */
function guardClient(client: PoolClient, session: GuardSession): void {
  const original = client.query.bind(client) as QueryFunction;
  const guarded: QueryFunction = (...args) => {
    const text = queryText(args[0]);
    try {
      if (text !== undefined) session.observe(text);
    } catch (error) {
      const callback = args.find(
        (arg): arg is (error: unknown) => void => typeof arg === 'function',
      );
      if (callback !== undefined) {
        process.nextTick(() => callback(error));
        return undefined;
      }
      return Promise.reject(error);
    }
    return original(...args);
  };
  (client as unknown as { query: QueryFunction }).query = guarded;
}

/**
 * Installs the guard on every connection the pool opens from now on. Call it
 * right after creating the pool, before the first query.
 */
export function installCrossModuleGuard(pool: Pool, guard: CrossModuleGuard): void {
  pool.on('connect', (client) => guardClient(client, guard.newSession()));
}
