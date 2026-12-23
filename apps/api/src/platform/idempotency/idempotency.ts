import { createHash } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import { customType, pgSchema, smallint, text, uuid } from 'drizzle-orm/pg-core';
import { canonicalJson, CanonicalJsonError } from '../audit/chain/canonical-json.js';
import { IDEMPOTENCY_LOCK_CLASS } from '../db/advisory-locks.js';
import {
  withTransactionContext,
  type ContextDatabase,
  type ContextTransaction,
  type TransactionContext,
  type TransactionContextOptions,
} from '../db/index.js';

// Idempotent state-changing requests (database design D13; SRS §19; threat
// model OBX-5, OBX-6). A key is scoped by (tenant_id, principal_id, key), so
// one caller can never read or block another caller's key; the row holds the
// route, a SHA-256 hash of the request and the result (status code and
// resource id), never a response body.
//
// The work and the key row commit in ONE transaction: the key is inserted
// last, after the work succeeded. So a failed request stores nothing and a
// retry runs it again, and a replay creates nothing new. A request takes a
// transaction advisory lock on its (tenant, principal, key) before the
// lookup (key 5 of advisory-locks.ts, review SF-5) without waiting: while
// another request with that key is in flight it is refused with
// `idempotency.in_progress` (HTTP 409, as the IETF Idempotency-Key draft
// recommends; review R2-N3), and the client retries later and gets the
// replay. If the transaction fails for any other reason, the stored row is
// read again in a new transaction and, when it exists, the request is
// answered from it (review S5).
//
// The work must have no effect outside the transaction (no HTTP calls, no
// queue messages, no files): only the database work is undone on rollback.
// Outside effects go through the outbox.

const core = pgSchema('core');
const bytea = customType<{ data: Buffer }>({ dataType: () => 'bytea' });

/**
 * core.idempotency_keys with only the columns the API inserts (Drizzle names
 * every declared column in an INSERT, and the API has no INSERT right on
 * created_at or expires_at, whose defaults set the retention).
 */
export const coreIdempotencyKeys = core.table('idempotency_keys', idempotencyKeyColumns());

/** The columns every `<module>.idempotency_keys` table shares (data model 2.18). */
function idempotencyKeyColumns() {
  return {
    tenantId: uuid('tenant_id').notNull(),
    principalId: uuid('principal_id').notNull(),
    key: text('key').notNull(),
    route: text('route').notNull(),
    requestHash: bytea('request_hash').notNull(),
    statusCode: smallint('status_code').notNull(),
    resourceType: text('resource_type'),
    resourceId: uuid('resource_id'),
  };
}

/** A module's idempotency-key table, as Drizzle declares it. */
export type IdempotencyKeyTable = typeof coreIdempotencyKeys;

/** Module schemas that have their own idempotency-key table (data model 2.18, D9). */
export const IDEMPOTENCY_KEY_SCHEMAS = [
  'core',
  'admissions',
  'finance',
  'franchise',
  'notifications',
  'sis',
  'privacy',
  'services',
] as const;
/** A schema with an idempotency-key table. */
export type IdempotencyKeySchema = (typeof IDEMPOTENCY_KEY_SCHEMAS)[number];

const KEY_TABLES: Readonly<Record<IdempotencyKeySchema, IdempotencyKeyTable>> = {
  core: coreIdempotencyKeys,
  // Same columns; only the schema name in the type differs, which the
  // queries below never read.
  admissions: pgSchema('admissions').table(
    'idempotency_keys',
    idempotencyKeyColumns(),
  ) as unknown as IdempotencyKeyTable,
  finance: pgSchema('finance').table(
    'idempotency_keys',
    idempotencyKeyColumns(),
  ) as unknown as IdempotencyKeyTable,
  franchise: pgSchema('franchise').table(
    'idempotency_keys',
    idempotencyKeyColumns(),
  ) as unknown as IdempotencyKeyTable,
  // Milestone 1 task 59: the person's own notification routes, self scope
  // only.
  notifications: pgSchema('notifications').table(
    'idempotency_keys',
    idempotencyKeyColumns(),
  ) as unknown as IdempotencyKeyTable,
  // Milestone 1 task 22: the registrar's academic structure routes (the
  // catalog entry routes share admissions' table above, task 23).
  sis: pgSchema('sis').table(
    'idempotency_keys',
    idempotencyKeyColumns(),
  ) as unknown as IdempotencyKeyTable,
  // Milestone 1 task 46: data-subject requests and legal holds.
  privacy: pgSchema('privacy').table(
    'idempotency_keys',
    idempotencyKeyColumns(),
  ) as unknown as IdempotencyKeyTable,
  // Milestone 1 task 45: the safeguarding report route.
  services: pgSchema('services').table(
    'idempotency_keys',
    idempotencyKeyColumns(),
  ) as unknown as IdempotencyKeyTable,
};

/** Client keys are opaque tokens (a UUID is typical): no spaces, no '@'. */
export const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9_.:-]{8,128}$/;
const ROUTE_PATTERN = /^(POST|PUT|PATCH|DELETE) \/[A-Za-z0-9_/:{}.-]{0,199}$/;
const RESOURCE_TYPE = /^[a-z][a-z0-9_.]{0,63}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Error codes; messages never echo the key, the body or the hash. */
export type IdempotencyErrorCode =
  | 'idempotency.key_invalid'
  | 'idempotency.route_invalid'
  | 'idempotency.body_not_json'
  | 'idempotency.result_invalid'
  | 'idempotency.request_mismatch'
  | 'idempotency.principal_mismatch'
  | 'idempotency.in_progress';

/** A bad key or request (HTTP 400), a bad result (a bug, 500), or a reused key (HTTP 422). */
export class IdempotencyError extends Error {
  override readonly name = 'IdempotencyError';

  constructor(readonly code: IdempotencyErrorCode) {
    super(code);
  }
}

/** What the interceptor derives from the HTTP request. */
export interface IdempotencyRequest {
  readonly key: string;
  /** Method and route pattern, for example `POST /v1/tenants`. */
  readonly route: string;
  /** SHA-256 over the canonical method, route and body (32 bytes). */
  readonly requestHash: Buffer;
}

/** Whose key it is: from the server-side context, never from the client. */
export interface IdempotencyScope {
  /** A tenant in the caller's scope; the HQ tenant for self-scope requests (D13). */
  readonly tenantId: string;
  /** The acting person; equals the transaction context's personId (RLS). */
  readonly principalId: string;
}

/** The stored result of a request: a success status and the resource it made. */
export interface IdempotentResult {
  readonly statusCode: number;
  readonly resourceType: string | null;
  readonly resourceId: string | null;
}

/** The outcome: a first run carries the work's value; a replay only the stored result. */
export type IdempotentOutcome<T> =
  | { readonly replayed: false; readonly result: IdempotentResult; readonly value: T }
  | { readonly replayed: true; readonly result: IdempotentResult };

/** Checks a client key; throws IdempotencyError('idempotency.key_invalid'). */
export function parseIdempotencyKey(value: unknown): string {
  if (typeof value !== 'string' || !IDEMPOTENCY_KEY_PATTERN.test(value)) {
    throw new IdempotencyError('idempotency.key_invalid');
  }
  return value;
}

/**
 * The request hash: SHA-256 over the RFC 8785 canonical JSON of the method,
 * the route pattern and the parsed body, so the same request always gives the
 * same hash whatever its key order or spacing.
 */
export function idempotencyRequestHash(request: {
  readonly method: string;
  readonly route: string;
  /** Path parameters (`:id` values): the same route on another object is another request (B1). */
  readonly params?: unknown;
  /** The parsed query string. */
  readonly query?: unknown;
  readonly body: unknown;
}): Buffer {
  let text: string;
  try {
    text = canonicalJson({
      body: request.body === undefined ? null : request.body,
      method: request.method,
      params: plainObject(request.params),
      query: plainObject(request.query),
      route: request.route,
    });
  } catch (error) {
    if (error instanceof CanonicalJsonError)
      throw new IdempotencyError('idempotency.body_not_json');
    throw error;
  }
  return createHash('sha256').update(text, 'utf8').digest();
}

/** Fastify gives params and query as null-prototype objects; copy them for canonical JSON. */
function plainObject(value: unknown): unknown {
  if (value === undefined || value === null) return {};
  if (typeof value !== 'object' || Array.isArray(value)) return value;
  return { ...(value as Record<string, unknown>) };
}

function checkRequest(request: IdempotencyRequest & IdempotencyScope): void {
  parseIdempotencyKey(request.key);
  if (!ROUTE_PATTERN.test(request.route)) throw new IdempotencyError('idempotency.route_invalid');
  if (!Buffer.isBuffer(request.requestHash) || request.requestHash.length !== 32) {
    throw new IdempotencyError('idempotency.route_invalid');
  }
}

function checkResult(result: IdempotentResult): void {
  const typed = result.resourceType !== null;
  if (
    !Number.isInteger(result.statusCode) ||
    result.statusCode < 200 ||
    result.statusCode > 299 ||
    typed !== (result.resourceId !== null) ||
    (result.resourceType !== null && !RESOURCE_TYPE.test(result.resourceType)) ||
    (result.resourceId !== null && !UUID.test(result.resourceId))
  ) {
    throw new IdempotencyError('idempotency.result_invalid');
  }
}

async function findStored(
  tx: ContextTransaction,
  table: IdempotencyKeyTable,
  request: IdempotencyRequest & IdempotencyScope,
): Promise<IdempotentOutcome<never> | null> {
  const rows = await tx
    .select({
      route: table.route,
      requestHash: table.requestHash,
      statusCode: table.statusCode,
      resourceType: table.resourceType,
      resourceId: table.resourceId,
    })
    .from(table)
    .where(
      and(
        eq(table.tenantId, request.tenantId),
        eq(table.principalId, request.principalId),
        eq(table.key, request.key),
      ),
    );
  const row = rows[0];
  if (row === undefined) return null;
  // The same key with another route or body is a client bug or an attack,
  // never a retry (D13: 422).
  if (row.route !== request.route || !row.requestHash.equals(request.requestHash)) {
    throw new IdempotencyError('idempotency.request_mismatch');
  }
  return {
    replayed: true,
    result: {
      statusCode: row.statusCode,
      resourceType: row.resourceType,
      resourceId: row.resourceId,
    },
  };
}

/** Options of executeIdempotent(): the transaction options and the module's key table. */
export interface IdempotencyOptions extends TransactionContextOptions {
  /**
   * The schema whose `idempotency_keys` table holds the key (default `core`).
   * A module whose work writes its own schema uses its own table, because one
   * transaction may not touch two module schemas (D9; data model 2.18).
   */
  readonly keySchema?: IdempotencyKeySchema;
}

/**
 * Runs `work` at most once per (tenant, principal, key): the first call runs
 * it and stores its result in the same transaction; a repeat with the same
 * route, parameters and body returns the stored result without running it;
 * a repeat with another request throws
 * IdempotencyError('idempotency.request_mismatch'). `context` sets the
 * tenant context exactly as withTransactionContext does, and its person
 * (or, for service work, its service principal) must be the key's principal. `work` must have no effect outside the
 * transaction (rollback undoes only database work).
 */
export async function executeIdempotent<T>(
  db: ContextDatabase,
  context: TransactionContext,
  request: IdempotencyRequest & IdempotencyScope,
  work: (
    tx: ContextTransaction,
  ) => Promise<{ readonly result: IdempotentResult; readonly value: T }>,
  options: IdempotencyOptions = {},
): Promise<IdempotentOutcome<T>> {
  checkRequest(request);
  const schema = options.keySchema ?? 'core';
  const table = KEY_TABLES[schema];
  // Core keys keep their lock text; another module's keys add the schema, so
  // the same key in two modules never shares a lock (advisory key 5).
  const lockText = `${schema === 'core' ? '' : `${schema}:`}${request.tenantId}/${request.principalId}/${request.key}`;
  // Keys belong to the acting person or service principal (RLS binds
  // principal_id to app.person_id() or, with no person, to
  // app.service_principal_id(); task 13); say so before any work instead
  // of failing on the insert (review nit).
  const actor = context.personId ?? context.servicePrincipalId ?? null;
  if (actor === null || actor !== request.principalId) {
    throw new IdempotencyError('idempotency.principal_mismatch');
  }
  try {
    return await withTransactionContext(
      db,
      context,
      async (tx): Promise<IdempotentOutcome<T>> => {
        const lock = await tx.execute<{ locked: boolean }>(
          sql`SELECT pg_catalog.pg_try_advisory_xact_lock(${IDEMPOTENCY_LOCK_CLASS}::int,
                pg_catalog.hashtext(${lockText}))
                AS locked`,
        );
        if (lock.rows[0]?.locked !== true) throw new IdempotencyError('idempotency.in_progress');
        const stored = await findStored(tx, table, request);
        if (stored !== null) return stored;
        const { result, value } = await work(tx);
        checkResult(result);
        await tx.insert(table).values({
          tenantId: request.tenantId,
          principalId: request.principalId,
          key: request.key,
          route: request.route,
          requestHash: request.requestHash,
          statusCode: result.statusCode,
          resourceType: result.resourceType,
          resourceId: result.resourceId,
        });
        return { replayed: false, result, value };
      },
      options,
    );
  } catch (error) {
    // A key or route the server built wrongly, or a reused key: no retry.
    if (error instanceof IdempotencyError) throw error;
    // Any other failure (a unique violation on the key when a writer did not
    // take the lock, a serialisation failure, ...): if a request with this
    // key has committed meanwhile, answer from it (review S5).
    const stored = await withTransactionContext(
      db,
      context,
      (tx) => findStored(tx, table, request),
      options,
    );
    if (stored === null) throw error;
    return stored;
  }
}
