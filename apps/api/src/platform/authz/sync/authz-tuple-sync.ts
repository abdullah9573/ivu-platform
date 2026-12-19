import { Logger } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import type { Database } from '../../db/clients.js';
import { ADVISORY_LOCK_KEYS, ADVISORY_LOCK_NAMESPACE } from '../../db/advisory-locks.js';
import { FGA_RELATIONS, FGA_TYPES, OBJECT_SCOPE_TYPES } from '../model/authorization-model.js';
import {
  diffTuples,
  expectedTuples,
  isModuleOwnedTuple,
  isOwnedTuple,
  type FgaTuple,
  type GrantFact,
  type SkippedFact,
  type TenantEdge,
} from '../tuples/tuples.js';

// The OpenFGA tuple sync and the hourly drift check (database design D16;
// threat model FGA-1, FGA-3, TOP-5; Milestone 0 task 13). Runs in the worker
// as app_worker with the sync worker's own OpenFGA key.
//
// - syncPerson() / syncTenant(): event-driven. A membership, grant or tree
//   event carries IDs only; the job re-reads the facts from the database
//   and makes that person's (or tenant's) tuples match them.
// - syncRole(): after a role-catalog event, every holder of the role, in
//   chunks of ROLE_SYNC_CHUNK persons, each chunk in its own transaction.
// - checkDrift(): the full comparison of every expected tuple with every
//   tuple in the store. It writes what is missing, deletes what should not
//   be there (including tuples written outside this path, FGA-1), records
//   the run in core.authz_sync_runs and alerts on any drift.
//
// Each run (each chunk, for syncRole) holds advisory key 6 in one
// transaction while it reads the facts and writes the store, so a full
// repair can never write back a tuple that a person sync has just deleted.

/** Where the sync reads and writes tuples (OpenFgaTupleStore; a fake in unit tests). */
export interface TupleStore {
  read(filter?: { user?: string; relation?: string; object?: string }): Promise<FgaTuple[]>;
  apply(change: {
    readonly writes: readonly FgaTuple[];
    readonly deletes: readonly FgaTuple[];
  }): Promise<void>;
}

/** What one sync changed. */
export interface SyncResult {
  readonly written: number;
  readonly deleted: number;
  readonly skipped: readonly SkippedFact[];
}

/** One drift check run, as recorded in core.authz_sync_runs. */
export interface DriftRunResult {
  readonly status: 'in_sync' | 'repaired' | 'failed';
  readonly expectedTuples: number;
  readonly missing: number;
  readonly extra: number;
  readonly repaired: number;
  readonly skipped: number;
  readonly errorCode: string | null;
}

/** An alert: a fixed code and counts or IDs only. */
export interface AuthzSyncAlert {
  readonly code:
    | 'authz-drift-repaired'
    | 'authz-drift-check-failed'
    | 'authz-fact-skipped'
    | 'authz-foreign-tuple';
  readonly message: string;
}

/** Options of the sync. */
export interface AuthzTupleSyncOptions {
  /** The app_worker writer (never a replica: a revocation must be seen at once). */
  readonly db: Database;
  /** The sync worker's tuple store, with its own OpenFGA key. */
  readonly store: TupleStore;
  readonly now?: () => Date;
  /** Receives alerts; defaults to the Nest logger (context `Authz`). */
  readonly alert?: (alert: AuthzSyncAlert) => void;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Most foreign tuple keys named in one drift alert (review R3-S3). */
const FOREIGN_ALERT_LIMIT = 20;

/** Holders re-synced per transaction by syncRole() (review R2-N3). */
const ROLE_SYNC_CHUNK = 50;

/** Thrown for an id that is not a lower-case UUID. */
export class AuthzSyncInputError extends Error {
  override readonly name = 'AuthzSyncInputError';
}

interface FactRow extends Record<string, unknown> {
  grant_id: string;
  person_id: string;
  tenant_id: string;
  kind: GrantFact['kind'];
  inherits_down: boolean;
  scope_object_type: string | null;
  scope_object_id: string | null;
  valid_from_ms: number;
  valid_until_ms: number | null;
  permissions: string[];
}

/** A transaction on the app_worker database (a job's transaction, or one the sync opens). */
export type SyncTransaction = Parameters<Parameters<Database['transaction']>[0]>[0];
type Tx = SyncTransaction;

async function loadFacts(tx: Tx, personId: string | null): Promise<GrantFact[]> {
  // Times as epoch milliseconds, so parsing does not depend on the driver.
  const rows = await tx.execute<FactRow>(
    sql`SELECT f.grant_id::text, f.person_id::text, f.tenant_id::text, f.kind, f.inherits_down,
               f.scope_object_type, f.scope_object_id::text,
               (extract(epoch FROM f.valid_from) * 1000)::float8 AS valid_from_ms,
               (extract(epoch FROM f.valid_until) * 1000)::float8 AS valid_until_ms,
               f.permissions
          FROM core.authz_grant_facts(${personId}::uuid) f`,
  );
  return rows.rows.map((row) => ({
    grantId: row.grant_id,
    personId: row.person_id,
    tenantId: row.tenant_id,
    kind: row.kind,
    inheritsDown: row.inherits_down,
    scopeObjectType: row.scope_object_type,
    scopeObjectId: row.scope_object_id,
    validFrom: new Date(row.valid_from_ms),
    validUntil: row.valid_until_ms === null ? null : new Date(row.valid_until_ms),
    permissions: row.permissions,
  }));
}

async function loadEdges(tx: Tx, tenantId: string | null): Promise<TenantEdge[]> {
  const rows = await tx.execute<{ parent_id: string; child_id: string }>(
    sql`SELECT e.parent_id::text, e.child_id::text FROM core.authz_tenant_edges(${tenantId}::uuid) e`,
  );
  return rows.rows.map((row) => ({ parentId: row.parent_id, childId: row.child_id }));
}

async function lock(tx: Tx): Promise<void> {
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(${ADVISORY_LOCK_NAMESPACE}::int, ${ADVISORY_LOCK_KEYS.authzTupleSync}::int)`,
  );
}

/**
 * A tuple key for an alert: a foreign tuple may hold any text, so every id
 * that is not a UUID is masked (alerts carry codes and IDs only, TOP-8).
 */
function safeTupleKey(tuple: FgaTuple): string {
  const mask = (ref: string): string =>
    ref.replace(/:([^#]*)/, (_all, id: string) => `:${UUID.test(id) ? id : '<masked>'}`);
  return `${mask(tuple.object)}#${tuple.relation.replace(/[^a-z0-9_]/g, '?')}@${mask(tuple.user)}`;
}

/** Keeps OpenFGA's tuples equal to what core says (D16). */
export class AuthzTupleSync {
  private readonly logger = new Logger('Authz');
  private readonly now: () => Date;
  private readonly alert: (alert: AuthzSyncAlert) => void;

  constructor(private readonly options: AuthzTupleSyncOptions) {
    this.now = options.now ?? (() => new Date());
    this.alert =
      options.alert ?? ((alert) => this.logger.error({ code: alert.code }, alert.message));
  }

  /**
   * Makes the tuples of one person's grants match the database: the grants
   * the facts list, plus every grant the store still holds for the person
   * (a revoked or ended one), whose tuples are then deleted.
   */
  async syncPerson(personId: string, outer?: SyncTransaction): Promise<SyncResult> {
    if (!UUID.test(personId)) throw new AuthzSyncInputError('personId must be a lower-case UUID');
    const { store } = this.options;
    return this.inTransaction(outer, async (tx) => {
      await lock(tx);
      const facts = await loadFacts(tx, personId);
      const { tuples: expected, skipped, narrowed } = expectedTuples(facts, []);
      this.reportNarrowed(narrowed);
      const user = `${FGA_TYPES.person}:${personId}`;
      const holderTuples = [
        ...(await store.read({ user, object: `${FGA_TYPES.grant}:` })),
        ...(await store.read({ user, object: `${FGA_TYPES.breakGlassGrant}:` })),
      ];
      const grantObjects = new Set([
        ...holderTuples.map((tuple) => tuple.object),
        ...expected.filter((t) => t.relation === FGA_RELATIONS.holder).map((t) => t.object),
      ]);
      const actual: FgaTuple[] = [...holderTuples];
      for (const grantObject of [...grantObjects].sort()) {
        for (const type of [FGA_TYPES.tenant, ...OBJECT_SCOPE_TYPES]) {
          actual.push(
            ...(await store.read({
              user: `${grantObject}#${FGA_RELATIONS.holder}`,
              object: `${type}:`,
            })),
          );
        }
      }
      return this.apply(expected, actual, skipped);
    });
  }

  /**
   * Re-syncs every holder of a role after a catalog change (its permissions
   * or inheritance; task 13 review S1). The policy guard already stops a
   * removed permission within the context lifetime; this makes the tuples
   * converge without waiting for the drift check. Holders are re-synced in
   * chunks, each in its own transaction under advisory key 6, so a large
   * role never holds the lock for the whole run (review R2-N3); a chunk
   * that fails leaves the rest to the job's retry and the drift check.
   */
  async syncRole(roleId: string): Promise<SyncResult> {
    if (!UUID.test(roleId)) throw new AuthzSyncInputError('roleId must be a lower-case UUID');
    const { db } = this.options;
    const holders = await db.execute<{ person_id: string }>(
      sql`SELECT h.person_id::text FROM core.authz_role_holders(${roleId}::uuid) h`,
    );
    const persons = holders.rows.map((row) => row.person_id);
    let written = 0;
    let deleted = 0;
    const skipped: SkippedFact[] = [];
    for (let start = 0; start < persons.length; start += ROLE_SYNC_CHUNK) {
      const chunk = persons.slice(start, start + ROLE_SYNC_CHUNK);
      await db.transaction(async (tx) => {
        for (const personId of chunk) {
          const result = await this.syncPerson(personId, tx);
          written += result.written;
          deleted += result.deleted;
          skipped.push(...result.skipped);
        }
      });
    }
    return { written, deleted, skipped };
  }

  /** Makes a tenant's parent tuple match the current tree (after a create or a move). */
  async syncTenant(tenantId: string, outer?: SyncTransaction): Promise<SyncResult> {
    if (!UUID.test(tenantId)) throw new AuthzSyncInputError('tenantId must be a lower-case UUID');
    const { store } = this.options;
    return this.inTransaction(outer, async (tx) => {
      await lock(tx);
      const { tuples: expected } = expectedTuples([], await loadEdges(tx, tenantId));
      const actual = await store.read({
        relation: FGA_RELATIONS.parent,
        object: `${FGA_TYPES.tenant}:${tenantId}`,
      });
      return this.apply(expected, actual, []);
    });
  }

  /**
   * The hourly drift check: compares every expected tuple with the whole
   * store, repairs the difference and records the run. A failure is
   * recorded too, and alerted; it never throws to the scheduler.
   */
  async checkDrift(): Promise<DriftRunResult> {
    const { db, store } = this.options;
    const startedAt = this.now();
    let result: DriftRunResult;
    try {
      result = await db.transaction(async (tx) => {
        await lock(tx);
        const {
          tuples: expected,
          skipped,
          narrowed,
        } = expectedTuples(await loadFacts(tx, null), await loadEdges(tx, null));
        // Every tuple the generator did not produce is drift and deleted,
        // except the (empty in Milestone 0) module-owned types; a tuple of
        // a type the sync never writes is also alerted on its own, since it
        // can only have come from outside the sync path (FGA-1; review P2).
        const stored = (await store.read()).filter((tuple) => !isModuleOwnedTuple(tuple));
        const { missing, extra } = diffTuples(expected, stored);
        await store.apply({ writes: missing, deletes: extra });
        this.reportForeign(extra.filter((tuple) => !isOwnedTuple(tuple)));
        this.reportSkipped(skipped);
        this.reportNarrowed(narrowed);
        const drift = missing.length + extra.length;
        return {
          status: drift === 0 ? 'in_sync' : 'repaired',
          expectedTuples: expected.length,
          missing: missing.length,
          extra: extra.length,
          repaired: drift,
          skipped: skipped.length,
          errorCode: null,
        } as const;
      });
    } catch (error) {
      this.logger.error({ err: error }, 'OpenFGA drift check failed');
      result = {
        status: 'failed',
        expectedTuples: 0,
        missing: 0,
        extra: 0,
        repaired: 0,
        skipped: 0,
        errorCode: 'drift_check_error',
      };
    }
    if (result.status === 'repaired') {
      this.alert({
        code: 'authz-drift-repaired',
        message: `OpenFGA drift repaired: ${result.missing} missing, ${result.extra} extra tuples`,
      });
    } else if (result.status === 'failed') {
      this.alert({ code: 'authz-drift-check-failed', message: 'OpenFGA drift check failed' });
    }
    await db.execute(
      sql`INSERT INTO core.authz_sync_runs
            (started_at, finished_at, expected_tuples, missing, extra, repaired, skipped, status,
             error_code)
          VALUES (${startedAt.toISOString()}::timestamptz, ${this.now().toISOString()}::timestamptz,
                  ${result.expectedTuples}, ${result.missing}, ${result.extra}, ${result.repaired},
                  ${result.skipped}, ${result.status}, ${result.errorCode})`,
    );
    return result;
  }

  /**
   * Runs in the job's transaction when one is given (the advisory lock then
   * ends with it), otherwise in a new one.
   */
  private inTransaction<T>(
    outer: SyncTransaction | undefined,
    work: (tx: SyncTransaction) => Promise<T>,
  ): Promise<T> {
    return outer === undefined ? this.options.db.transaction(work) : work(outer);
  }

  private async apply(
    expected: readonly FgaTuple[],
    actual: readonly FgaTuple[],
    skipped: readonly SkippedFact[],
  ): Promise<SyncResult> {
    const { missing, extra } = diffTuples(expected, actual);
    await this.options.store.apply({ writes: missing, deletes: extra });
    this.reportSkipped(skipped);
    return { written: missing.length, deleted: extra.length, skipped };
  }

  /**
   * A break-glass grant on a role that inherits down is bound to its own
   * tenant only (D3 rule 3); logged so the narrowing is visible (review D-N3).
   */
  private reportNarrowed(grantIds: readonly string[]): void {
    for (const grantId of grantIds) {
      this.logger.log(
        { code: 'authz-break-glass-narrowed', grantId },
        'Break-glass grant on an inheriting role bound to its own tenant only',
      );
    }
  }

  /**
   * Alerts on deleted tuples of a type the sync never writes (IDs only): one
   * summary alert per run with the total and the first FOREIGN_ALERT_LIMIT
   * keys, so a flood of planted tuples cannot flood the alerts (R3-S3).
   */
  private reportForeign(tuples: readonly FgaTuple[]): void {
    if (tuples.length === 0) return;
    const shown = tuples.slice(0, FOREIGN_ALERT_LIMIT).map(safeTupleKey).join(', ');
    const more = tuples.length > FOREIGN_ALERT_LIMIT ? ` (first ${FOREIGN_ALERT_LIMIT} shown)` : '';
    this.alert({
      code: 'authz-foreign-tuple',
      message: `Deleted ${tuples.length} tuple(s) written outside the sync${more}: ${shown}`,
    });
  }

  private reportSkipped(skipped: readonly SkippedFact[]): void {
    for (const fact of skipped) {
      this.alert({
        code: 'authz-fact-skipped',
        message: `Grant ${fact.grantId} produced no tuple: ${fact.reason}`,
      });
    }
  }
}
