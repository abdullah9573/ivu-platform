import type {
  CatalogEntry,
  CatalogEntryStatus,
  CreateCatalogEntryRequest,
  MarketableIntake,
  PublishCatalogEntryRequest,
  WithdrawCatalogEntryRequest,
} from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import {
  withTransactionContext,
  type ContextTransaction,
  type Database,
  type IdempotentOutcome,
} from '../../../../platform/index.js';
import { assertEnrollmentAllowed } from '../../../compliance/index.js';
import { listOpenIntakes, readIntakeFacts, type IntakeFacts } from '../../../sis/index.js';
import { tenantCountryCode } from '../../../tenancy/index.js';
import {
  CatalogError,
  catalogGateRequest,
  marketCountryAllowed,
  mayPublish,
} from '../domain/catalog-rules.js';
import { readProgramVersionFacts } from '../infrastructure/program-facts.js';
import {
  auditCatalogWrite,
  catalogContext,
  catalogProblem,
  catalogRead,
  catalogRefusalsMapped,
  catalogWrite,
  iso,
  notFound,
  resourceIdOf,
  type CatalogCaller,
  type CatalogWriteRequest,
} from './catalog-access.js';

// A tenant's catalog entries (Milestone 1 task 22; CMS-ADM-01, REG-01,
// REG-02, HEF-01; data model 2.6). Staff of the tenant (the route's
// `admissions.lead.manage` on the tenant in the path) draft an entry for
// one of HQ's open intakes and a market in their own country; publishing
// runs the enrollment gate for the sale (audited when refused, no override,
// OPS-03) and records the authorization it allowed; a published entry never
// changes and is withdrawn with a reason. The program version comes from
// the intake, never from the caller. Facts of other modules are read first,
// each in a transaction of its own (D9); the write is one idempotent
// admissions transaction with its audit event, and the status timeline is
// written by the database (D8).

/** The clock of the catalog (injected in tests). */
export type Clock = () => Date;

const systemClock: Clock = () => new Date();

interface EntryRow extends Record<string, unknown> {
  id: string;
  tenant_id: string;
  program_version_id: string;
  intake_id: string;
  country_code: string;
  delivery_mode: CatalogEntry['deliveryMode'];
  published_from_ms: number;
  published_to_ms: number | null;
  status: CatalogEntryStatus;
  program_authorization_id: string | null;
  published_at_ms: number | null;
  withdrawn_at_ms: number | null;
  withdrawal_reason_code: CatalogEntry['withdrawalReasonCode'];
  row_version: number;
  created_at_ms: number;
}

const ENTRY_COLUMNS = sql`e.id::text, e.tenant_id::text, e.program_version_id::text,
  e.intake_id::text, e.country_code, e.delivery_mode,
  (extract(epoch FROM e.published_from) * 1000)::float8 AS published_from_ms,
  (extract(epoch FROM e.published_to) * 1000)::float8 AS published_to_ms, e.status,
  e.program_authorization_id::text,
  (extract(epoch FROM e.published_at) * 1000)::float8 AS published_at_ms,
  (extract(epoch FROM e.withdrawn_at) * 1000)::float8 AS withdrawn_at_ms,
  e.withdrawal_reason_code, e.row_version,
  (extract(epoch FROM e.created_at) * 1000)::float8 AS created_at_ms`;

function isoOrNull(milliseconds: number | null): string | null {
  return milliseconds === null ? null : iso(milliseconds);
}

function toEntry(row: EntryRow): CatalogEntry {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    programVersionId: row.program_version_id,
    intakeId: row.intake_id,
    countryCode: row.country_code,
    deliveryMode: row.delivery_mode,
    publishedFrom: iso(row.published_from_ms),
    publishedTo: isoOrNull(row.published_to_ms),
    status: row.status,
    programAuthorizationId: row.program_authorization_id,
    publishedAt: isoOrNull(row.published_at_ms),
    withdrawnAt: isoOrNull(row.withdrawn_at_ms),
    withdrawalReasonCode: row.withdrawal_reason_code,
    rowVersion: row.row_version,
    createdAt: iso(row.created_at_ms),
  };
}

async function entryRow(
  tx: ContextTransaction,
  tenantId: string,
  id: string,
): Promise<CatalogEntry | undefined> {
  const result = await tx.execute<EntryRow>(
    sql`SELECT ${ENTRY_COLUMNS} FROM admissions.catalog_entries e
         WHERE e.tenant_id = ${tenantId}::uuid AND e.id = ${id}::uuid`,
  );
  const row = result.rows[0];
  return row === undefined ? undefined : toEntry(row);
}

/** A created or changed entry and its idempotent outcome. */
export interface CatalogEntryOutcome {
  readonly outcome: IdempotentOutcome<unknown>;
  readonly entry: CatalogEntry;
}

/** One of the tenant's entries (404 when it is not the tenant's). */
export async function readCatalogEntry(
  db: Database,
  caller: CatalogCaller,
  tenantId: string,
  entryId: string,
): Promise<CatalogEntry> {
  const entry = await catalogRead(db, catalogContext(caller), (tx) =>
    entryRow(tx, tenantId, entryId),
  );
  if (entry === undefined) throw notFound();
  return entry;
}

/** One page of the tenant's entries, in id order, optionally of one status. */
export function listCatalogEntries(
  db: Database,
  caller: CatalogCaller,
  tenantId: string,
  page: {
    readonly limit: number;
    readonly afterId?: string;
    readonly status?: CatalogEntryStatus;
  },
): Promise<CatalogEntry[]> {
  return catalogRead(db, catalogContext(caller), async (tx) => {
    const result = await tx.execute<EntryRow>(
      sql`SELECT ${ENTRY_COLUMNS} FROM admissions.catalog_entries e
           WHERE e.tenant_id = ${tenantId}::uuid
             AND (${page.status ?? null}::text IS NULL OR e.status = ${page.status ?? null})
             AND (${page.afterId ?? null}::uuid IS NULL OR e.id > ${page.afterId ?? null}::uuid)
           ORDER BY e.id LIMIT ${page.limit + 1}`,
    );
    return result.rows.map(toEntry);
  });
}

/** An intake that still takes applications at `now`, or a refusal. */
async function openIntake(
  db: Database,
  caller: CatalogCaller,
  intakeId: string,
  now: Date,
): Promise<IntakeFacts> {
  const facts = await catalogRefusalsMapped(() =>
    readIntakeFacts(db, catalogContext(caller), [intakeId]),
  );
  const intake = facts.get(intakeId);
  if (intake === undefined) throw catalogProblem(new CatalogError('admissions.intake_unknown'));
  if (intake.applicationDeadline.getTime() <= now.getTime()) {
    throw catalogProblem(new CatalogError('admissions.intake_closed'));
  }
  return intake;
}

/**
 * Drafts an entry for one of HQ's open intakes in a market of the tenant's
 * own country (REG-01). One live entry per intake and market (409).
 */
export async function createCatalogEntry(
  db: Database,
  request: CatalogWriteRequest,
  body: CreateCatalogEntryRequest,
  now: Clock = systemClock,
): Promise<CatalogEntryOutcome> {
  const intake = await openIntake(db, request.caller, body.intakeId, now());
  const tenantCountry = await catalogRefusalsMapped(() =>
    withTransactionContext(db, catalogContext(request.caller), (tx) =>
      tenantCountryCode(tx, request.tenantId),
    ),
  );
  if (!marketCountryAllowed(tenantCountry, body.countryCode)) {
    throw catalogProblem(new CatalogError('admissions.market_country_mismatch'));
  }
  const outcome = await catalogWrite(
    db,
    request,
    { statusCode: 201, resourceType: 'admissions.catalog_entry' },
    async (tx) => {
      const inserted = await tx.execute<{ id: string }>(
        sql`INSERT INTO admissions.catalog_entries (tenant_id, program_version_id, intake_id,
                                                    country_code, delivery_mode, published_from,
                                                    published_to)
            VALUES (${request.tenantId}::uuid, ${intake.programVersionId}::uuid,
                    ${intake.intakeId}::uuid, ${body.countryCode}, ${body.deliveryMode},
                    ${body.publishedFrom}::timestamptz,
                    ${body.publishedTo ?? null}::timestamptz)
            RETURNING id::text`,
      );
      const id = inserted.rows[0]!.id;
      await auditCatalogWrite(tx, request, {
        action: 'admissions.catalog_entry.created',
        targetId: id,
      });
      return { id, value: undefined };
    },
  );
  const entry = await readCatalogEntry(db, request.caller, request.tenantId, resourceIdOf(outcome));
  return { outcome, entry };
}

/**
 * Publishes a draft, by someone other than its drafter (maker-checker,
 * OPS-10), once the enrollment gate allows the sale in its market
 * now (REG-01, REG-02, HEF-01; a refusal is audited, there is no override,
 * OPS-03) and the intake still takes applications. The entry keeps the
 * authorization the gate allowed, whose awarding body and recognition notes
 * the public catalog shows (HEF-03).
 */
export async function publishCatalogEntry(
  db: Database,
  request: CatalogWriteRequest,
  entryId: string,
  body: PublishCatalogEntryRequest,
  now: Clock = systemClock,
): Promise<CatalogEntryOutcome> {
  const current = await readCatalogEntry(db, request.caller, request.tenantId, entryId);
  // A repeated request finds the entry published already and is answered
  // from its key below, without a second gate check.
  let authorizationId: string | null = null;
  if (current.status === 'draft') {
    // Maker-checker before anything else (OPS-10): a refused self-publication
    // never reaches the gate.
    const drafter = await catalogRead(db, catalogContext(request.caller), async (tx) => {
      const result = await tx.execute<{ created_by: string }>(
        sql`SELECT e.created_by::text FROM admissions.catalog_entries e
             WHERE e.tenant_id = ${request.tenantId}::uuid AND e.id = ${entryId}::uuid`,
      );
      return result.rows[0]?.created_by;
    });
    if (drafter === undefined) throw notFound();
    if (!mayPublish(drafter, request.caller.personId)) {
      throw catalogProblem(new CatalogError('admissions.catalog_entry_self_publish'));
    }
    await openIntake(db, request.caller, current.intakeId, now());
    const allowed = await catalogRefusalsMapped(() =>
      assertEnrollmentAllowed(
        db,
        {
          context: catalogContext(request.caller),
          actor: { type: 'person', id: request.caller.personId },
        },
        catalogGateRequest(current),
      ),
    );
    authorizationId = allowed.programAuthorizationId;
  }
  const outcome = await catalogWrite(
    db,
    request,
    { statusCode: 200, resourceType: 'admissions.catalog_entry' },
    async (tx) => {
      if (authorizationId === null) {
        throw new CatalogError('admissions.catalog_entry_transition_invalid');
      }
      const updated = await tx.execute<{ id: string }>(
        sql`UPDATE admissions.catalog_entries
               SET status = 'published', program_authorization_id = ${authorizationId}::uuid
             WHERE tenant_id = ${request.tenantId}::uuid AND id = ${entryId}::uuid
               AND row_version = ${body.rowVersion}
            RETURNING id::text`,
      );
      if (updated.rows.length === 0) throw new CatalogError('admissions.version_conflict');
      await auditCatalogWrite(tx, request, {
        action: 'admissions.catalog_entry.published',
        targetId: entryId,
      });
      return { id: entryId, value: undefined };
    },
  );
  const entry = await readCatalogEntry(db, request.caller, request.tenantId, entryId);
  return { outcome, entry };
}

/** Withdraws a draft or published entry with a reason (final). */
export async function withdrawCatalogEntry(
  db: Database,
  request: CatalogWriteRequest,
  entryId: string,
  body: WithdrawCatalogEntryRequest,
): Promise<CatalogEntryOutcome> {
  const outcome = await catalogWrite(
    db,
    request,
    { statusCode: 200, resourceType: 'admissions.catalog_entry' },
    async (tx) => {
      if ((await entryRow(tx, request.tenantId, entryId)) === undefined) throw notFound();
      const updated = await tx.execute<{ id: string }>(
        sql`UPDATE admissions.catalog_entries
               SET status = 'withdrawn', withdrawal_reason_code = ${body.reasonCode}
             WHERE tenant_id = ${request.tenantId}::uuid AND id = ${entryId}::uuid
               AND row_version = ${body.rowVersion}
            RETURNING id::text`,
      );
      if (updated.rows.length === 0) throw new CatalogError('admissions.version_conflict');
      await auditCatalogWrite(tx, request, {
        action: 'admissions.catalog_entry.withdrawn',
        targetId: entryId,
        reasonCode: body.reasonCode,
      });
      return { id: entryId, value: undefined };
    },
  );
  const entry = await readCatalogEntry(db, request.caller, request.tenantId, entryId);
  return { outcome, entry };
}

/**
 * One page of HQ's intakes a tenant may market at `now` (deadline still
 * ahead), with their program, in intake id order. Whether the sale is
 * allowed in a market is the gate's answer at publication.
 */
export async function listMarketableIntakes(
  db: Database,
  caller: CatalogCaller,
  page: { readonly limit: number; readonly afterId?: string },
  now: Clock = systemClock,
): Promise<(MarketableIntake & { readonly id: string })[]> {
  const context = catalogContext(caller);
  const intakes = await catalogRefusalsMapped(() =>
    listOpenIntakes(db, context, { now: now(), ...page }),
  );
  const programs = await catalogRefusalsMapped(() =>
    readProgramVersionFacts(db, context, [
      ...new Set(intakes.map((intake) => intake.programVersionId)),
    ]),
  );
  const items: (MarketableIntake & { readonly id: string })[] = [];
  for (const intake of intakes) {
    const program = programs.get(intake.programVersionId);
    // Keep the row for the cursor (pageOf reads `id`), even when the
    // program is missing; the controller drops such rows after paging.
    items.push({
      id: intake.intakeId,
      intakeId: intake.intakeId,
      programVersionId: intake.programVersionId,
      programCode: program?.code ?? '',
      programName: program?.name ?? '',
      versionNo: program?.versionNo ?? 0,
      sessionName: intake.sessionName,
      startsOn: intake.startsOn,
      applicationDeadline: intake.applicationDeadline.toISOString(),
    });
  }
  return items;
}
