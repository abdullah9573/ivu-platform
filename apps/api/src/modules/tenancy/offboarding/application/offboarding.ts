import { createHash, randomBytes } from 'node:crypto';
import {
  ConflictException,
  ForbiddenException,
  HttpException,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import type {
  Offboarding,
  OffboardingEvidence,
  OffboardingExportDetails,
  OffboardingExportFile,
  OffboardingExportLink,
  OffboardingStepResult,
  RequestOffboardingExportRequest,
} from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import {
  HQ_TENANT_ID,
  executeIdempotent,
  getCorrelationId,
  withTransactionContext,
  writeAuditEvent,
  type ContextTransaction,
  type Database,
  type IdempotencyRequest,
  type IdempotentOutcome,
  type PersonalDataKeyStore,
  type TransactionContext,
} from '../../../../platform/index.js';
import {
  offboardingExportAdmissions,
  offboardingLeadCounts,
  offboardingLeads,
  deleteOffboardingLead,
} from '../../../admissions/index.js';
import {
  disableOffboardedAccounts,
  offboardingExportInvoices,
  offboardingOpenPayments,
} from '../../../finance/index.js';
import { revokeOffboardedDomains } from '../../../franchise/index.js';
import { offboardingExportEnrollments } from '../../../sis/index.js';
import { offboardingCsv, type OffboardingCsvRow } from '../domain/offboarding-csv.js';

// Tenant offboarding of an exited franchise (Milestone 1 task 52, go-live
// gate (e); SRS TEN-09; migrations 20261230800000 to 20261230800600).
// Every HQ step needs `core.tenant.offboard` on the franchise (the route)
// and the database checks it again (core.caller_may_offboard_tenant(): a
// standard HQ grant, the franchise exited):
//
//   open          one checklist per exited franchise;
//   identities    verifies that the exit (task 51) left no live membership,
//                 grant or invitation, and records it;
//   domains       revokes every domain of the franchise and its centres
//                 (franchise transaction), then records and stamps;
//   integrations  disables every payment provider account (finance
//                 transaction), refused while a payment, checkout or refund
//                 is in progress, then records and stamps;
//   local copies  deletes every lead that never became an application, one
//                 per admissions transaction (deleteOffboardingLead()): the
//                 claim takes the holds lock and refuses under a tenant
//                 legal hold, the key is destroyed and the shred recorded
//                 before the commit (D14), so the name and contact are
//                 unreadable and no duplicate check matches the lead; under
//                 a hold the leads are recorded as pending and the admissions
//                 worker deletes them after the release; records what was
//                 deleted and what is kept, and why (the student record,
//                 finance and audit evidence stay: HQ keeps the
//                 authoritative record and the legal retention);
//   export        optional: the franchise's own operational records, through
//                 core.data_exports (task 57: a second person approves at
//                 /v1/data-exports after reading the recipient and basis at
//                 /v1/offboarding-exports/{id}), to a recipient HQ verified;
//                 counts only without a lawful basis, one row per record
//                 with student numbers under one; the requester releases it
//                 once approved; the recipient downloads it with five-minute
//                 single-use links for 7 days, then the bytes are purged;
//   submit        once every step is done;
//   review        an independent reviewer (`core.offboarding.review`) who
//                 ran no step and took no part in the export closes it.
//
// Each module is read or written in a transaction of its own (D9). The
// stamp, its evidence and its audit event commit together with the
// idempotency key; a step already stamped answers its stored result for
// the same key and is refused without it (`core.offboarding_step_done`).

/** The calling HQ person and their server-side scope. */
export interface OffboardingCaller {
  readonly personId: string;
  readonly tenantIds: readonly string[];
}

/** What every write needs from the request, all from the server side. */
export interface OffboardingWrite {
  readonly caller: OffboardingCaller;
  readonly tenantId: string;
  readonly idempotency: IdempotencyRequest;
}

/** The outcome of a write with the checklist after it. */
export interface OffboardingOutcome<B> {
  readonly outcome: IdempotentOutcome<string>;
  readonly body: B;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** Each source reader returns at most this many rows plus one (the definers' LIMIT). */
const MAX_SOURCE_ROWS = 100000;

/** HQ's own scope, which must hold HQ and the franchise; anyone else gets 404. */
function hqContext(caller: OffboardingCaller, tenantId: string): TransactionContext {
  if (
    !UUID.test(tenantId) ||
    tenantId === HQ_TENANT_ID ||
    !caller.tenantIds.includes(HQ_TENANT_ID) ||
    !caller.tenantIds.includes(tenantId)
  ) {
    throw new NotFoundException();
  }
  return { tenantIds: caller.tenantIds, personId: caller.personId, scopeAll: false };
}

/** Database refusals with their HTTP status; the code is the message's own prefix. */
const REFUSALS: Readonly<Record<string, number>> = {
  'core.permission_denied': 403,
  'core.offboarding_reviewer_not_independent': 403,
  'core.offboarding_start': 422,
  'core.offboarding_fixed': 409,
  'core.offboarding_closed': 409,
  'core.offboarding_not_submitted': 409,
  'core.offboarding_submitted': 409,
  'core.offboarding_access_left': 409,
  'core.offboarding_domains_left': 409,
  'core.offboarding_integrations_left': 409,
  'core.offboarding_evidence_missing': 409,
  'core.offboarding_export_invalid': 422,
  'core.offboarding_incomplete': 409,
  'core.offboarding_export_open': 409,
  'core.export_recipient_invalid': 422,
  'core.export_lawful_basis_required': 422,
  'core.export_not_approved': 409,
  'core.export_expired': 409,
  'core.export_larger_than_approved': 422,
  'core.export_too_large': 422,
  'core.export_size_invalid': 422,
  'core.reason_invalid': 422,
  'core.export_rate_limited': 409,
  'core.export_bulk_open': 409,
  'core.export_no_auditor': 409,
  'core.export_not_found': 404,
  'core.offboarding_payments_open': 409,
  'core.offboarding_leads_left': 409,
  'privacy.tenant_on_hold': 409,
  'core.export_recipient_fixed': 409,
  'core.export_link_limit': 409,
  'core.export_approver_is_requester': 403,
  'core.export_not_pending': 409,
  'core.export_scope_invalid': 422,
  'core.sign_in_required': 403,
  'privacy.permission_denied': 403,
  'franchise.permission_denied': 403,
  'franchise.domain_fixed': 409,
  'franchise.domain_transition_invalid': 409,
};

function errorText(error: unknown): string {
  let text = '';
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current instanceof Error; depth += 1) {
    text += ` ${current.message}`;
    current = current.cause;
  }
  return text;
}

function errorCode(error: unknown): string | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current instanceof Error; depth += 1) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code)) return code;
    current = current.cause;
  }
  return undefined;
}

/** Maps a database refusal to its problem; anything else is rethrown. */
function offboardingProblem(error: unknown): unknown {
  if (error instanceof HttpException) return error;
  const text = errorText(error);
  for (const [code, status] of Object.entries(REFUSALS)) {
    if (text.includes(`${code}:`)) {
      if (status === 403) return new ForbiddenException({ code });
      if (status === 404) return new NotFoundException();
      if (status === 422) return new UnprocessableEntityException({ code });
      return new HttpException({ code }, status);
    }
  }
  if (errorCode(error) === '23505' && /tenant_offboardings_one_per_tenant/.test(text)) {
    return new ConflictException({ code: 'core.offboarding_exists' });
  }
  return error;
}

async function mapped<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw offboardingProblem(error);
  }
}

function iso(value: Date | string | null): string | null {
  return value === null ? null : new Date(value).toISOString();
}

interface OffboardingRow extends Record<string, unknown> {
  tenant_id: string;
  id: string;
  status: 'open' | 'submitted' | 'closed';
  opened_by: string;
  opened_at: Date | string;
  identities_checked_by: string | null;
  identities_checked_at: Date | string | null;
  domains_revoked_by: string | null;
  domains_revoked_at: Date | string | null;
  integrations_disabled_by: string | null;
  integrations_disabled_at: Date | string | null;
  local_copies_deleted_by: string | null;
  local_copies_deleted_at: Date | string | null;
  export_id: string | null;
  submitted_by: string | null;
  submitted_at: Date | string | null;
  reviewed_by: string | null;
  reviewed_at: Date | string | null;
  row_version: number;
}

async function offboardingRow(
  tx: ContextTransaction,
  tenantId: string,
): Promise<OffboardingRow | undefined> {
  const result = await tx.execute<OffboardingRow>(
    sql`SELECT o.tenant_id::text, o.id::text, o.status, o.opened_by::text, o.opened_at,
               o.identities_checked_by::text, o.identities_checked_at,
               o.domains_revoked_by::text, o.domains_revoked_at,
               o.integrations_disabled_by::text, o.integrations_disabled_at,
               o.local_copies_deleted_by::text, o.local_copies_deleted_at, o.export_id::text,
               o.submitted_by::text, o.submitted_at, o.reviewed_by::text, o.reviewed_at,
               o.row_version
          FROM core.tenant_offboardings o
         WHERE o.tenant_id = ${tenantId}::uuid`,
  );
  return result.rows[0];
}

async function evidenceOf(
  tx: ContextTransaction,
  tenantId: string,
  offboardingId: string,
): Promise<OffboardingEvidence[]> {
  const result = await tx.execute<{
    id: string;
    step: OffboardingEvidence['step'];
    category: string;
    disposition: OffboardingEvidence['disposition'];
    item_count: number | null;
    basis_code: string | null;
    recorded_by: string;
    recorded_at: Date | string;
  }>(
    sql`SELECT e.id::text, e.step, e.category, e.disposition, e.item_count, e.basis_code,
               e.recorded_by::text, e.recorded_at
          FROM core.tenant_offboarding_evidence e
         WHERE e.tenant_id = ${tenantId}::uuid AND e.offboarding_id = ${offboardingId}::uuid
         ORDER BY e.id
         LIMIT 1000`,
  );
  return result.rows.map((row) => ({
    id: row.id,
    step: row.step,
    category: row.category,
    disposition: row.disposition,
    itemCount: row.item_count,
    basisCode: row.basis_code,
    recordedBy: row.recorded_by,
    recordedAt: iso(row.recorded_at)!,
  }));
}

/** The franchise's offboarding checklist with its evidence, or 404. */
export async function readOffboarding(
  db: Database,
  caller: OffboardingCaller,
  tenantId: string,
): Promise<Offboarding> {
  return withTransactionContext(db, hqContext(caller, tenantId), async (tx) => {
    const row = await offboardingRow(tx, tenantId);
    if (row === undefined) throw new NotFoundException();
    return {
      tenantId: row.tenant_id,
      id: row.id,
      status: row.status,
      openedBy: row.opened_by,
      openedAt: iso(row.opened_at)!,
      identitiesCheckedBy: row.identities_checked_by,
      identitiesCheckedAt: iso(row.identities_checked_at),
      domainsRevokedBy: row.domains_revoked_by,
      domainsRevokedAt: iso(row.domains_revoked_at),
      integrationsDisabledBy: row.integrations_disabled_by,
      integrationsDisabledAt: iso(row.integrations_disabled_at),
      localCopiesDeletedBy: row.local_copies_deleted_by,
      localCopiesDeletedAt: iso(row.local_copies_deleted_at),
      exportId: row.export_id,
      submittedBy: row.submitted_by,
      submittedAt: iso(row.submitted_at),
      reviewedBy: row.reviewed_by,
      reviewedAt: iso(row.reviewed_at),
      rowVersion: row.row_version,
      evidence: await evidenceOf(tx, tenantId, row.id),
    };
  });
}

/** The audit event of one offboarding step: ids, codes and counts only (D12). */
function auditOffboarding(
  tx: ContextTransaction,
  write: OffboardingWrite,
  input: {
    readonly action: string;
    readonly targetId: string;
    readonly targetType?: string;
    readonly reasonCode?: string;
  },
): Promise<void> {
  const correlationId = getCorrelationId();
  return writeAuditEvent(tx, {
    tenantId: write.tenantId,
    occurredAt: new Date(),
    category: 'admin',
    action: input.action,
    outcome: 'success',
    severity: 'info',
    actor: { type: 'person', id: write.caller.personId },
    target: {
      type: input.targetType ?? 'core.tenant_offboarding',
      id: input.targetId,
      tenantId: write.tenantId,
    },
    route: write.idempotency.route.replace(/^[A-Z]+ /, ''),
    ...(input.reasonCode === undefined ? {} : { reasonCode: input.reasonCode }),
    ...(correlationId === undefined ? {} : { correlationId }),
  });
}

function offboardingWrite(
  db: Database,
  write: OffboardingWrite,
  statusCode: 200 | 201,
  work: (tx: ContextTransaction) => Promise<string>,
): Promise<IdempotentOutcome<string>> {
  return mapped(() =>
    executeIdempotent(
      db,
      hqContext(write.caller, write.tenantId),
      { ...write.idempotency, tenantId: write.tenantId, principalId: write.caller.personId },
      async (tx) => {
        const id = await work(tx);
        return {
          result: { statusCode, resourceType: 'core.tenant_offboarding', resourceId: id },
          value: id,
        };
      },
    ),
  );
}

/** Opens the offboarding checklist of an exited franchise (one per franchise). */
export async function openOffboarding(
  db: Database,
  write: OffboardingWrite,
): Promise<OffboardingOutcome<Offboarding>> {
  const outcome = await offboardingWrite(db, write, 201, async (tx) => {
    if ((await offboardingRow(tx, write.tenantId)) !== undefined) {
      throw new ConflictException({ code: 'core.offboarding_exists' });
    }
    const inserted = await tx.execute<{ id: string }>(
      sql`INSERT INTO core.tenant_offboardings (tenant_id, opened_by)
          VALUES (${write.tenantId}::uuid, ${write.caller.personId}::uuid)
          RETURNING id::text`,
    );
    const id = inserted.rows[0]!.id;
    await auditOffboarding(tx, write, { action: 'core.offboarding.opened', targetId: id });
    return id;
  });
  return { outcome, body: await readOffboarding(db, write.caller, write.tenantId) };
}

type StampedStep = 'identities' | 'domains' | 'integrations' | 'local_copies';

const STAMP_COLUMNS: Readonly<Record<StampedStep, readonly [string, string]>> = {
  identities: ['identities_checked_by', 'identities_checked_at'],
  domains: ['domains_revoked_by', 'domains_revoked_at'],
  integrations: ['integrations_disabled_by', 'integrations_disabled_at'],
  local_copies: ['local_copies_deleted_by', 'local_copies_deleted_at'],
};

/** One evidence row to record with a step. */
interface EvidenceInput {
  readonly category: string;
  readonly disposition: OffboardingEvidence['disposition'];
  readonly itemCount: number | null;
  readonly basisCode?: string;
}

async function insertEvidence(
  tx: ContextTransaction,
  write: OffboardingWrite,
  offboardingId: string,
  step: OffboardingEvidence['step'],
  rows: readonly EvidenceInput[],
): Promise<void> {
  for (const row of rows) {
    await tx.execute(
      sql`INSERT INTO core.tenant_offboarding_evidence (tenant_id, offboarding_id, step, category,
                                                         disposition, item_count, basis_code,
                                                         recorded_by)
          VALUES (${write.tenantId}::uuid, ${offboardingId}::uuid, ${step}, ${row.category},
                  ${row.disposition}, ${row.itemCount}, ${row.basisCode ?? null},
                  ${write.caller.personId}::uuid)`,
    );
  }
}

/** The franchise's open checklist, or a conflict. */
async function openRow(
  db: Database,
  context: TransactionContext,
  tenantId: string,
): Promise<OffboardingRow> {
  const row = await withTransactionContext(db, context, (tx) => offboardingRow(tx, tenantId));
  if (row === undefined) throw new ConflictException({ code: 'core.offboarding_missing' });
  return row;
}

/**
 * Runs a step's work (in the modules' own transactions), then records its
 * evidence and stamps it with its audit event. A stamped step answers its
 * stored result for the same key and is refused without it.
 */
async function stampStep(
  db: Database,
  write: OffboardingWrite,
  step: StampedStep,
  doWork: (context: TransactionContext) => Promise<{
    readonly changed: number;
    readonly evidence: readonly EvidenceInput[];
  }>,
): Promise<OffboardingOutcome<OffboardingStepResult>> {
  const context = hqContext(write.caller, write.tenantId);
  const row = await openRow(db, context, write.tenantId);
  const [byColumn, atColumn] = STAMP_COLUMNS[step];
  if (row[byColumn] !== null) {
    const outcome = await offboardingWrite(db, write, 200, () =>
      Promise.reject(new ConflictException({ code: 'core.offboarding_step_done' })),
    );
    return {
      outcome,
      body: { offboarding: await readOffboarding(db, write.caller, write.tenantId), changed: 0 },
    };
  }
  if (row.status !== 'open') throw new ConflictException({ code: 'core.offboarding_submitted' });
  const done = await mapped(() => doWork(context));
  const outcome = await offboardingWrite(db, write, 200, async (tx) => {
    await insertEvidence(tx, write, row.id, step, done.evidence);
    await tx.execute(
      sql`UPDATE core.tenant_offboardings o
             SET ${sql.identifier(byColumn)} = ${write.caller.personId}::uuid,
                 ${sql.identifier(atColumn)} = pg_catalog.now(),
                 row_version = o.row_version + 1, updated_at = pg_catalog.now()
           WHERE o.tenant_id = ${write.tenantId}::uuid AND o.id = ${row.id}::uuid`,
    );
    await auditOffboarding(tx, write, {
      action: `core.offboarding.${step}_done`,
      targetId: row.id,
    });
    return row.id;
  });
  return {
    outcome,
    body: {
      offboarding: await readOffboarding(db, write.caller, write.tenantId),
      changed: done.changed,
    },
  };
}

/** The exited franchise and its centres (core.offboarding_tenants()). */
async function offboardingTenants(
  db: Database,
  context: TransactionContext,
  tenantId: string,
): Promise<string[]> {
  return withTransactionContext(db, context, async (tx) => {
    const result = await tx.execute<{ tenants: string[] }>(
      sql`SELECT core.offboarding_tenants(${tenantId}::uuid)::text[] AS tenants`,
    );
    return result.rows[0]?.tenants ?? [];
  });
}

/**
 * Verifies that the exit left no live membership, grant or invitation of
 * the franchise and its centres (TEN-09 "revoke identities"); the guard
 * refuses the stamp otherwise.
 */
export function checkOffboardingIdentities(
  db: Database,
  write: OffboardingWrite,
): Promise<OffboardingOutcome<OffboardingStepResult>> {
  return stampStep(db, write, 'identities', async (context) => {
    const live = await withTransactionContext(db, context, async (tx) => {
      const result = await tx.execute<{ n: string }>(
        sql`SELECT core.offboarding_live_access(${write.tenantId}::uuid)::text AS n`,
      );
      return Number(result.rows[0]?.n ?? '0');
    });
    if (live !== 0) throw new ConflictException({ code: 'core.offboarding_access_left' });
    return {
      changed: 0,
      evidence: [{ category: 'staff_access', disposition: 'verified', itemCount: 0 }],
    };
  });
}

/** Revokes every domain of the franchise and its centres (TEN-09 "revoke ... domains"). */
export function revokeOffboardingDomains(
  db: Database,
  write: OffboardingWrite,
): Promise<OffboardingOutcome<OffboardingStepResult>> {
  return stampStep(db, write, 'domains', async (context) => {
    const tenants = await offboardingTenants(db, context, write.tenantId);
    const revoked = await revokeOffboardedDomains(db, context, tenants);
    return {
      changed: revoked,
      evidence: [{ category: 'tenant_domains', disposition: 'revoked', itemCount: revoked }],
    };
  });
}

/**
 * Disables every payment provider account of the franchise and its centres
 * (TEN-09 "revoke keys, integrations"): webhooks and checkouts of a
 * disabled account stop working.
 */
export function disableOffboardingIntegrations(
  db: Database,
  write: OffboardingWrite,
): Promise<OffboardingOutcome<OffboardingStepResult>> {
  return stampStep(db, write, 'integrations', async (context) => {
    // A payment, checkout or refund still in progress would land on a
    // disabled account and be lost (money is exact); the definer refuses
    // too, in the same transaction as the disabling.
    if ((await offboardingOpenPayments(db, context, write.tenantId)) !== 0) {
      throw new ConflictException({ code: 'core.offboarding_payments_open' });
    }
    const disabled = await disableOffboardedAccounts(db, context, write.tenantId);
    return {
      changed: disabled,
      evidence: [
        { category: 'payment_provider_accounts', disposition: 'disabled', itemCount: disabled },
      ],
    };
  });
}

/**
 * Deletes the eligible local copies (TEN-09 "securely delete eligible local
 * copies"): the data key of every lead that never became an application is
 * destroyed, so its name and contact are unreadable (D14). Nothing is
 * deleted while the franchise or a centre is under a legal hold (task 46).
 * What HQ keeps is recorded with its basis: the student record (HQ's
 * authoritative record, FMS-09), the financial records and the audit
 * evidence (legal retention), and the converted leads with the applicants'
 * admissions records.
 */
export function deleteOffboardingLocalCopies(
  db: Database,
  keyStore: PersonalDataKeyStore,
  write: OffboardingWrite,
): Promise<OffboardingOutcome<OffboardingStepResult>> {
  return stampStep(db, write, 'local_copies', async (context) => {
    const leads = await offboardingLeads(db, context, write.tenantId);
    const eligible = leads.filter((lead) => !lead.converted);
    // One lead per transaction: the claim holds the holds lock while the
    // key is destroyed and the shred recorded, so a hold placed meanwhile
    // waits and the evidence never calls a destroyed key "kept" (task 46).
    // A lead converted meanwhile is skipped (its row was locked).
    // TODO(M1-14): batch the claims before the cloud key store.
    let held = false;
    let shredded = 0;
    for (const lead of eligible) {
      try {
        const done = await deleteOffboardingLead(db, context, write.tenantId, lead.leadId, (dek) =>
          keyStore.destroyDataKey(dek),
        );
        if (done) shredded += 1;
      } catch (error) {
        if (errorText(error).includes('privacy.tenant_on_hold:')) {
          held = true;
          break;
        }
        throw error;
      }
    }
    // The evidence is the final state, so a retry still counts every lead.
    const counts = await offboardingLeadCounts(db, context, write.tenantId);
    // Without a hold every unconverted lead must be gone before the stamp
    // (a lead that appeared meanwhile: run the step again).
    if (!held && counts.unshredded > 0) {
      throw new ConflictException({ code: 'core.offboarding_leads_left' });
    }
    const evidence: EvidenceInput[] = [
      { category: 'lead_personal_data', disposition: 'deleted', itemCount: counts.shredded },
      ...(counts.unshredded > 0
        ? [
            {
              category: 'lead_personal_data',
              disposition: 'retained' as const,
              itemCount: counts.unshredded,
              // Under a hold the deletion is pending: the admissions worker
              // deletes these leads once the hold is released (D14).
              basisCode: 'legal_hold_deletion_pending',
            },
          ]
        : []),
      {
        category: 'converted_leads',
        disposition: 'retained',
        itemCount: counts.converted,
        basisCode: 'admissions_record',
      },
      {
        category: 'student_academic_record',
        disposition: 'retained',
        itemCount: null,
        basisCode: 'authoritative_record',
      },
      {
        category: 'financial_records',
        disposition: 'retained',
        itemCount: null,
        basisCode: 'financial_retention',
      },
      {
        category: 'audit_events',
        disposition: 'retained',
        itemCount: null,
        basisCode: 'legal_audit_evidence',
      },
    ];
    return { changed: shredded, evidence };
  });
}

// ---------------------------------------------------------------------------
// The export
// ---------------------------------------------------------------------------

/**
 * The franchise's own operational records, read module by module (D9):
 * counts per record type and status, or (`detailed`, only under an approved
 * export with a recorded lawful basis, checked by each definer) one row per
 * record with the student numbers.
 */
async function exportRows(
  db: Database,
  context: TransactionContext,
  tenantId: string,
  detailed: boolean,
): Promise<{ rows: OffboardingCsvRow[]; records: number; subjects: number }> {
  const admissions = await offboardingExportAdmissions(db, context, tenantId, detailed);
  const enrollments = await offboardingExportEnrollments(db, context, tenantId, detailed);
  const invoices = await offboardingExportInvoices(db, context, tenantId, detailed);
  if (
    admissions.length > 2 * MAX_SOURCE_ROWS ||
    enrollments.length > MAX_SOURCE_ROWS ||
    invoices.length > MAX_SOURCE_ROWS
  ) {
    throw new UnprocessableEntityException({ code: 'core.export_too_large' });
  }
  const rows: OffboardingCsvRow[] = [...admissions, ...enrollments, ...invoices].map((row) => ({
    recordType: row.recordType,
    recordId: row.recordId,
    status: row.status,
    code: row.code,
    date: row.date,
    endDate: row.endDate,
    count: row.count,
  }));
  const records = rows.reduce((sum, row) => sum + row.count, 0);
  // People in the package (the export's size cap and bulk rule, task 57):
  // per record, the distinct applicants, students and people billed plus
  // one per unconverted lead (its person is unknown); for counts, the
  // conservative sum of every person-linked record.
  const subjects = detailed
    ? new Set(
        [...admissions, ...enrollments, ...invoices]
          .map((row) => row.personId)
          .filter((id) => id !== null),
      ).size +
      admissions.filter((row) => row.recordType === 'lead' && row.status !== 'converted').length
    : records;
  return { rows, records, subjects };
}

/**
 * Asks for the export of the franchise's own operational records (task 57
 * path: a second person approves at /v1/data-exports) to the recipient HQ
 * verified; student numbers only under a recorded lawful basis.
 */
export async function requestOffboardingExport(
  db: Database,
  write: OffboardingWrite,
  body: RequestOffboardingExportRequest,
): Promise<OffboardingOutcome<Offboarding>> {
  const context = hqContext(write.caller, write.tenantId);
  const row = await openRow(db, context, write.tenantId);
  if (row.export_id !== null) {
    const outcome = await offboardingWrite(db, write, 201, () =>
      Promise.reject(new ConflictException({ code: 'core.offboarding_export_exists' })),
    );
    return { outcome, body: await readOffboarding(db, write.caller, write.tenantId) };
  }
  // Sized from the counts now: per-record rows are read only once an
  // approval with a recorded lawful basis exists (at the release).
  const detailed = body.includePersonalData;
  const counted = await mapped(() => exportRows(db, context, write.tenantId, false));
  // Every person-linked record counts as a person until the release
  // counts the distinct people (conservative, so the caps and the bulk
  // rule of task 57 always apply).
  const sized = {
    rows: detailed ? counted.records : counted.rows.length,
    subjects: counted.records,
  };
  const outcome = await offboardingWrite(db, write, 201, async (tx) => {
    const requested = await tx.execute<{ id: string }>(
      sql`SELECT core.request_offboarding_export(
                   ${write.tenantId}::uuid, ${body.purposeCode},
                   ${body.recipientPersonId}::uuid, ${detailed},
                   ${body.lawfulBasis ?? null}, ${body.lawfulBasisRef ?? null},
                   ${sized.subjects}::bigint, ${sized.rows}::bigint)::text AS id`,
    );
    const exportId = requested.rows[0]!.id;
    await tx.execute(
      sql`UPDATE core.tenant_offboardings o
             SET export_id = ${exportId}::uuid, row_version = o.row_version + 1,
                 updated_at = pg_catalog.now()
           WHERE o.tenant_id = ${write.tenantId}::uuid AND o.id = ${row.id}::uuid`,
    );
    await auditOffboarding(tx, write, {
      action: 'core.offboarding.export_requested',
      targetId: row.id,
      reasonCode: body.purposeCode,
    });
    return row.id;
  });
  return { outcome, body: await readOffboarding(db, write.caller, write.tenantId) };
}

/**
 * Releases the approved export: builds the package from the franchise's
 * records now, stores it once and releases the core export with the
 * package's own counts (never more than approved), in one transaction.
 */
export async function releaseOffboardingExport(
  db: Database,
  write: OffboardingWrite,
): Promise<OffboardingOutcome<Offboarding>> {
  const context = hqContext(write.caller, write.tenantId);
  const row = await openRow(db, context, write.tenantId);
  if (row.export_id === null) {
    throw new ConflictException({ code: 'core.offboarding_export_missing' });
  }
  const exportId = row.export_id;
  const facts = await withTransactionContext(db, context, async (tx) => {
    const result = await tx.execute<{ status: string; personal: boolean }>(
      sql`SELECT f.status_out AS status, f.contains_personal_data_out AS personal
            FROM core.offboarding_export_facts(${exportId}::uuid) f`,
    );
    return result.rows[0];
  });
  if (facts === undefined) throw new NotFoundException();
  if (facts.status === 'ready') {
    const outcome = await offboardingWrite(db, write, 200, () =>
      Promise.reject(new ConflictException({ code: 'core.offboarding_export_released' })),
    );
    return { outcome, body: await readOffboarding(db, write.caller, write.tenantId) };
  }
  // Student numbers only for an export whose lawful basis is recorded (the
  // core CHECK refused any other approval).
  if (facts.status !== 'approved') {
    throw new ConflictException({ code: 'core.export_not_approved' });
  }
  const detailed = facts.personal;
  const built = await mapped(() => exportRows(db, context, write.tenantId, detailed));
  const csv = Buffer.from(offboardingCsv(built.rows), 'utf8');
  if (csv.length > 5242880)
    throw new UnprocessableEntityException({ code: 'core.export_too_large' });
  const sha = createHash('sha256').update(csv).digest();
  const outcome = await offboardingWrite(db, write, 200, async (tx) => {
    await tx.execute(
      sql`INSERT INTO core.tenant_offboarding_packages (tenant_id, data_export_id, package,
                                                         package_sha256, row_count, subject_count,
                                                         created_by)
          VALUES (${write.tenantId}::uuid, ${exportId}::uuid, ${csv}, ${sha},
                  ${built.rows.length}, ${built.subjects}, ${write.caller.personId}::uuid)`,
    );
    await tx.execute(
      sql`SELECT core.release_data_export(${exportId}::uuid, ${built.subjects}::bigint, 1::bigint,
                                          ${built.rows.length}::bigint)`,
    );
    await insertEvidence(tx, write, row.id, 'export', [
      {
        category: detailed ? 'operational_records_per_record' : 'operational_record_counts',
        disposition: 'exported',
        itemCount: built.rows.length,
      },
    ]);
    await auditOffboarding(tx, write, {
      action: 'core.offboarding.export_released',
      targetId: row.id,
    });
    return row.id;
  });
  return { outcome, body: await readOffboarding(db, write.caller, write.tenantId) };
}

/** Submits the checklist for its independent review once every step is done. */
export async function submitOffboarding(
  db: Database,
  write: OffboardingWrite,
): Promise<OffboardingOutcome<Offboarding>> {
  const context = hqContext(write.caller, write.tenantId);
  const row = await openRow(db, context, write.tenantId);
  if (row.status !== 'open') {
    const outcome = await offboardingWrite(db, write, 200, () =>
      Promise.reject(new ConflictException({ code: 'core.offboarding_submitted' })),
    );
    return { outcome, body: await readOffboarding(db, write.caller, write.tenantId) };
  }
  const outcome = await offboardingWrite(db, write, 200, async (tx) => {
    await tx.execute(
      sql`UPDATE core.tenant_offboardings o
             SET status = 'submitted', submitted_by = ${write.caller.personId}::uuid,
                 submitted_at = pg_catalog.now(), row_version = o.row_version + 1,
                 updated_at = pg_catalog.now()
           WHERE o.tenant_id = ${write.tenantId}::uuid AND o.id = ${row.id}::uuid`,
    );
    await auditOffboarding(tx, write, { action: 'core.offboarding.submitted', targetId: row.id });
    return row.id;
  });
  return { outcome, body: await readOffboarding(db, write.caller, write.tenantId) };
}

/**
 * The independent review closes the checklist (TEN-09 "independently
 * reviewed"): the reviewer holds `core.offboarding.review` and ran no step,
 * requested no export and approved none (the guard checks it).
 */
export async function reviewOffboarding(
  db: Database,
  write: OffboardingWrite,
): Promise<OffboardingOutcome<Offboarding>> {
  const context = hqContext(write.caller, write.tenantId);
  const row = await openRow(db, context, write.tenantId);
  if (row.status === 'closed') {
    const outcome = await offboardingWrite(db, write, 200, () =>
      Promise.reject(new ConflictException({ code: 'core.offboarding_closed' })),
    );
    return { outcome, body: await readOffboarding(db, write.caller, write.tenantId) };
  }
  const outcome = await offboardingWrite(db, write, 200, async (tx) => {
    await tx.execute(
      sql`UPDATE core.tenant_offboardings o
             SET status = 'closed', reviewed_by = ${write.caller.personId}::uuid,
                 reviewed_at = pg_catalog.now(), row_version = o.row_version + 1,
                 updated_at = pg_catalog.now()
           WHERE o.tenant_id = ${write.tenantId}::uuid AND o.id = ${row.id}::uuid`,
    );
    await auditOffboarding(tx, write, { action: 'core.offboarding.reviewed', targetId: row.id });
    return row.id;
  });
  return { outcome, body: await readOffboarding(db, write.caller, write.tenantId) };
}

/**
 * What the second approver checks before approving an offboarding export
 * at /v1/data-exports: the recipient, the lawful basis and the size (TEN-05
 * four eyes on who receives the data). For a holder of
 * `core.data_export.approve` or the requester; anyone else gets 404.
 */
export async function readOffboardingExportDetails(
  db: Database,
  caller: OffboardingCaller,
  exportId: string,
): Promise<OffboardingExportDetails> {
  if (!UUID.test(exportId) || !caller.tenantIds.includes(HQ_TENANT_ID)) {
    throw new NotFoundException();
  }
  const context: TransactionContext = {
    tenantIds: caller.tenantIds,
    personId: caller.personId,
    scopeAll: false,
  };
  const row = await withTransactionContext(db, context, async (tx) => {
    const result = await tx.execute<{
      export_id_out: string;
      tenant_id_out: string;
      status_out: string;
      requested_by_out: string;
      recipient_person_id_out: string | null;
      contains_personal_data_out: boolean;
      lawful_basis_out: 'data_processing_agreement' | 'exit_agreement' | null;
      lawful_basis_ref_out: string | null;
      subject_count_out: string;
      row_count_out: string;
    }>(
      sql`SELECT d.export_id_out::text, d.tenant_id_out::text, d.status_out,
                 d.requested_by_out::text, d.recipient_person_id_out::text,
                 d.contains_personal_data_out, d.lawful_basis_out, d.lawful_basis_ref_out,
                 d.subject_count_out::text, d.row_count_out::text
            FROM core.offboarding_export_details(${exportId}::uuid) d`,
    );
    return result.rows[0];
  });
  if (row === undefined) throw new NotFoundException();
  return {
    exportId: row.export_id_out,
    tenantId: row.tenant_id_out,
    status: row.status_out,
    requestedBy: row.requested_by_out,
    recipientPersonId: row.recipient_person_id_out,
    containsPersonalData: row.contains_personal_data_out,
    lawfulBasis: row.lawful_basis_out,
    lawfulBasisRef: row.lawful_basis_ref_out,
    subjectCount: Number(row.subject_count_out),
    rowCount: Number(row.row_count_out),
  };
}

// ---------------------------------------------------------------------------
// The recipient
// ---------------------------------------------------------------------------

/** The recipient's link was refused (not theirs, not ready, or past its 7 days). */
class RecipientRefusedError extends Error {
  constructor() {
    super('offboarding export link refused');
    this.name = 'RecipientRefusedError';
  }
}

/** The recipient: a signed-in person, with no tenant scope needed. */
export interface RecipientCaller {
  readonly personId: string;
}

function recipientContext(caller: RecipientCaller): TransactionContext {
  return { tenantIds: [], personId: caller.personId, scopeAll: false };
}

function tokenHash(token: string): Buffer {
  return createHash('sha256').update(token, 'utf8').digest();
}

/** The audit event of a recipient's link or download, on the HQ stream (self). */
function auditRecipient(
  tx: ContextTransaction,
  caller: RecipientCaller,
  input: {
    readonly action: string;
    readonly exportId: string;
    readonly outcome: 'success' | 'denied';
    readonly route: string;
  },
): Promise<void> {
  const correlationId = getCorrelationId();
  return writeAuditEvent(tx, {
    tenantId: HQ_TENANT_ID,
    occurredAt: new Date(),
    category: 'data_access',
    action: input.action,
    outcome: input.outcome,
    severity: 'info',
    actor: { type: 'person', id: caller.personId },
    target: { type: 'core.data_export', id: input.exportId, tenantId: HQ_TENANT_ID },
    route: input.route.replace(/^[A-Z]+ /, ''),
    ...(correlationId === undefined ? {} : { correlationId }),
  });
}

/**
 * A five-minute, single-use download link for the export's recipient
 * while the export is open to them (ready, within 7 days of its release).
 * The token is returned once and stored only as its hash; a replay of the
 * same Idempotency-Key answers 409 (ask with a new key).
 */
export async function createOffboardingExportLink(
  db: Database,
  caller: RecipientCaller,
  idempotency: IdempotencyRequest,
  exportId: string,
): Promise<OffboardingExportLink> {
  if (!UUID.test(exportId)) throw new NotFoundException();
  const token = randomBytes(32).toString('base64url');
  let expiresAt = '';
  const context = recipientContext(caller);
  const outcome = await executeIdempotent(
    db,
    context,
    { ...idempotency, tenantId: HQ_TENANT_ID, principalId: caller.personId },
    async (tx) => {
      const issued = await tx.execute<{ expires_at: Date | string | null }>(
        sql`SELECT core.issue_offboarding_export_link(${exportId}::uuid, ${tokenHash(token)})
                   AS expires_at`,
      );
      const expires = issued.rows[0]?.expires_at ?? null;
      if (expires === null) throw new RecipientRefusedError();
      expiresAt = new Date(expires).toISOString();
      await auditRecipient(tx, caller, {
        action: 'core.offboarding_export.link_created',
        exportId,
        outcome: 'success',
        route: idempotency.route,
      });
      return {
        result: { statusCode: 201, resourceType: 'core.data_export', resourceId: exportId },
        value: undefined,
      };
    },
  ).catch(async (error: unknown) => {
    // A refused link is audited outside the rolled-back transaction, as a
    // refused download is; the caller learns nothing about the export.
    if (
      error instanceof RecipientRefusedError ||
      errorText(error).includes('core.export_link_limit:')
    ) {
      await withTransactionContext(db, context, (tx) =>
        auditRecipient(tx, caller, {
          action: 'core.offboarding_export.link_created',
          exportId,
          outcome: 'denied',
          route: idempotency.route,
        }),
      );
      if (error instanceof RecipientRefusedError) throw new NotFoundException();
    }
    throw offboardingProblem(error);
  });
  if (outcome.replayed) {
    throw new ConflictException({ code: 'core.offboarding_export_link_already_issued' });
  }
  return { url: `/v1/offboarding-exports/${exportId}/file?token=${token}`, expiresAt };
}

/** The route of the recipient's download, for its audit events. */
export const OFFBOARDING_DOWNLOAD_ROUTE = '/v1/offboarding-exports/:exportId/file';

/** Downloads the export with the recipient's link (single use); every attempt is audited. */
export async function downloadOffboardingExport(
  db: Database,
  caller: RecipientCaller,
  exportId: string,
  token: string,
): Promise<OffboardingExportFile> {
  if (!UUID.test(exportId)) throw new NotFoundException();
  const context = recipientContext(caller);
  const found = await withTransactionContext(db, context, async (tx) => {
    const result = await tx.execute<{
      tenant_id_out: string;
      package_out: Buffer;
      package_sha256_out: Buffer;
    }>(
      sql`SELECT t.tenant_id_out::text, t.package_out, t.package_sha256_out
            FROM core.take_offboarding_export(${exportId}::uuid, ${tokenHash(token)}) t`,
    );
    const row = result.rows[0];
    if (row !== undefined) {
      await auditRecipient(tx, caller, {
        action: 'core.offboarding_export.downloaded',
        exportId,
        outcome: 'success',
        route: OFFBOARDING_DOWNLOAD_ROUTE,
      });
    }
    return row;
  });
  if (found === undefined) {
    await withTransactionContext(db, context, (tx) =>
      auditRecipient(tx, caller, {
        action: 'core.offboarding_export.downloaded',
        exportId,
        outcome: 'denied',
        route: OFFBOARDING_DOWNLOAD_ROUTE,
      }),
    );
    throw new NotFoundException();
  }
  if (!createHash('sha256').update(found.package_out).digest().equals(found.package_sha256_out)) {
    throw new UnprocessableEntityException({ code: 'core.offboarding_package_invalid' });
  }
  return {
    fileName: `offboarding-${found.tenant_id_out}.csv`,
    contentType: 'text/csv',
    csv: found.package_out.toString('utf8'),
  };
}
