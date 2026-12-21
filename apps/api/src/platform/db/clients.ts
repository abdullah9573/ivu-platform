import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import type { EmptyRelations } from 'drizzle-orm/relations';
import pg from 'pg';
import * as z from 'zod';
import { registerDatabaseRole } from './database-role.js';
import { FORBIDDEN_RUNTIME_ROLES, LOGIN_ROLES, type LoginRole } from './roles.js';

// Writer and reader clients for one service login role (database design D17,
// D21). Each role has its own pools; the API creates one pair for `app_api`
// and one for `app_api_hq`. The reader pool connects with
// default_transaction_read_only=on, which stops accidental writes but is not
// a security wall: a session can switch it off. Real read-only access comes
// from the Aurora reader endpoint (a replica) in AWS.

/** Default wait for a pool connection, in milliseconds (production). */
export const DEFAULT_CONNECTION_TIMEOUT_MS = 5_000;
/** Lowest allowed connection timeout, in milliseconds. */
export const MIN_CONNECTION_TIMEOUT_MS = 1_000;
/** Highest allowed connection timeout, in milliseconds. */
export const MAX_CONNECTION_TIMEOUT_MS = 60_000;

const poolSettingsSchema = z.object({
  host: z.string().min(1),
  port: z.number().int().min(1).max(65535),
  database: z.string().min(1),
  user: z.string().min(1),
  password: z.string().min(1),
  /** TLS to Aurora in AWS; off only for local containers. */
  ssl: z.union([z.boolean(), z.object({ rejectUnauthorized: z.literal(true) }).loose()]),
  max: z.number().int().min(1).max(100).default(10),
  /**
   * How long a checkout may wait for a connection: a free one when the pool
   * is full, or a new one being opened. Production keeps the 5 s default so
   * a stuck or overloaded database fails requests fast; integration tests
   * pass their own value and try again a connection that does not open
   * (testing/connection-retry.ts, decision log 2026-12-21).
   * Bounded so a typo cannot turn it off (0 means no timeout in pg) or make
   * a request hang for minutes.
   */
  connectionTimeoutMillis: z
    .number()
    .int()
    .min(MIN_CONNECTION_TIMEOUT_MS)
    .max(MAX_CONNECTION_TIMEOUT_MS)
    .default(DEFAULT_CONNECTION_TIMEOUT_MS),
});

export type PoolSettings = z.input<typeof poolSettingsSchema>;

export interface DatabaseClientsSettings {
  readonly role: LoginRole;
  readonly writer: PoolSettings;
  /** Defaults to the writer settings (local development). */
  readonly reader?: PoolSettings;
}

export type Database = NodePgDatabase<EmptyRelations>;

export interface DatabaseClients {
  readonly role: LoginRole;
  /** Every write, money and grade flow, and read-your-own-write screens (D21). */
  readonly writer: Database;
  /** Reports, dashboards, catalog and search (D21). Read-only by default, not by force. */
  readonly reader: Database;
  readonly writerPool: pg.Pool;
  readonly readerPool: pg.Pool;
  close(): Promise<void>;
}

export class DatabaseSettingsError extends Error {
  override readonly name = 'DatabaseSettingsError';
}

function validatePool(
  label: 'writer' | 'reader',
  role: string,
  settings: PoolSettings,
): z.output<typeof poolSettingsSchema> {
  const parsed = poolSettingsSchema.safeParse(settings);
  if (!parsed.success) {
    // Name the fields only; a value may be a password.
    const fields = [...new Set(parsed.error.issues.map((issue) => issue.path.join('.')))];
    throw new DatabaseSettingsError(`invalid ${label} database settings: ${fields.join(', ')}`);
  }
  if (FORBIDDEN_RUNTIME_ROLES.includes(parsed.data.user)) {
    throw new DatabaseSettingsError(
      `${parsed.data.user} must never be used at runtime (D17); use the service login role`,
    );
  }
  if (parsed.data.user !== role) {
    throw new DatabaseSettingsError(
      `the ${label} pool must log in as ${role}: one login role per pool (D21)`,
    );
  }
  return parsed.data;
}

function createPool(
  label: 'writer' | 'reader',
  role: LoginRole,
  settings: z.output<typeof poolSettingsSchema>,
): pg.Pool {
  return new pg.Pool({
    host: settings.host,
    port: settings.port,
    database: settings.database,
    user: settings.user,
    password: settings.password,
    ssl: settings.ssl,
    max: settings.max,
    application_name: `ivu-${role}-${label}`,
    connectionTimeoutMillis: settings.connectionTimeoutMillis,
    ...(label === 'reader' ? { options: '-c default_transaction_read_only=on' } : {}),
  });
}

export function createDatabaseClients(settings: DatabaseClientsSettings): DatabaseClients {
  if (!(LOGIN_ROLES as readonly string[]).includes(settings.role)) {
    throw new DatabaseSettingsError('unknown login role: use one of the D17 login roles');
  }
  const writerSettings = validatePool('writer', settings.role, settings.writer);
  const readerSettings = validatePool('reader', settings.role, settings.reader ?? settings.writer);

  const writerPool = createPool('writer', settings.role, writerSettings);
  const readerPool = createPool('reader', settings.role, readerSettings);
  const writer = drizzle({ client: writerPool });
  const reader = drizzle({ client: readerPool });
  registerDatabaseRole(writer, settings.role);
  registerDatabaseRole(reader, settings.role);
  return {
    role: settings.role,
    writer,
    reader,
    writerPool,
    readerPool,
    async close() {
      await Promise.all([writerPool.end(), readerPool.end()]);
    },
  };
}
