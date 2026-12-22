import type {
  ImportStatementRequest,
  ProviderStatement,
  ReconciliationOpening,
  RequestOpeningRequest,
  RequestStatementVoidRequest,
  StatementVoid,
} from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import type {
  ContextTransaction,
  Database,
  IdempotentOutcome,
} from '../../../../platform/index.js';
import {
  FileContentError,
  readAvailableFileContent,
  type ObjectStorage,
} from '../../../files/index.js';
import {
  financeContext,
  iso,
  resourceIdOf,
  type FinanceCaller,
  type FinanceWriteRequest,
} from '../../shared/application/finance-access.js';
import { civilDate } from '../../payments/application/webhooks.js';
import { ReconciliationError } from '../domain/reconciliation-error.js';
import {
  MAX_STATEMENT_BYTES,
  type ParsedStatement,
  type StatementParser,
} from '../domain/statement-parser.js';
import {
  auditReconciliation,
  lockReconciliation,
  notInBook,
  readAccountFacts,
  reconciliationProblem,
  reconciliationRead,
  reconciliationRefusalsMapped,
  reconciliationWrite,
} from './reconciliation-access.js';

// Provider statement import (Milestone 1 task 32; FINF-05; data model 2.11;
// threat model API-4, TOP-1). The HQ finance officer uploads the provider's
// statement file through the files routes (purpose
// `finance.provider_statement`: size cap, SHA-256, malware scan, plain-text
// check by the worker); the import then:
//
// 1. reads the checked bytes of the available file only, in the book in the
//    path (a pending, infected or rejected file is never parsed);
// 2. parses them with the configured provider's StatementParser (byte cap,
//    row cap, formula cells and every other cell refused before anything is
//    stored), outside any transaction;
// 3. in one transaction under the provider account's reconciliation lock:
//    checks the statement names this account and its currency, returns the
//    statement already made from the same bytes (the same file twice
//    imports nothing new), refuses another file with the same statement
//    reference, and stores the statement, its lines and the audit event.

/** A new, existing or replayed statement. */
export interface StatementOutcome {
  readonly outcome: IdempotentOutcome<unknown>;
  readonly statement: ProviderStatement;
  /** True when the file had been imported before: nothing new was stored. */
  readonly existing: boolean;
}

interface StatementRow extends Record<string, unknown> {
  id: string;
  tenant_id: string;
  provider_account_id: string;
  statement_ref: string;
  currency: string;
  period_start: string;
  period_end: string;
  format: string;
  file_id: string;
  line_count: number;
  imported_by: string;
  imported_at_ms: string;
  status: ProviderStatement['status'];
  live_run_id: string | null;
}

async function readStatementIn(
  tx: ContextTransaction,
  tenantId: string,
  statementId: string,
): Promise<ProviderStatement | undefined> {
  const result = await tx.execute<StatementRow>(
    sql`SELECT s.id::text, s.tenant_id::text, s.provider_account_id::text, s.statement_ref,
               s.currency, s.period_start::text, s.period_end::text, s.format, s.file_id::text,
               s.line_count, s.imported_by::text,
               (extract(epoch FROM s.imported_at) * 1000)::bigint::text AS imported_at_ms,
               s.status,
               (SELECT r.id::text FROM finance.reconciliation_runs r
                 WHERE r.tenant_id = s.tenant_id AND r.statement_id = s.id
                   AND r.status <> 'superseded') AS live_run_id
          FROM finance.provider_statements s
         WHERE s.tenant_id = ${tenantId}::uuid AND s.id = ${statementId}::uuid`,
  );
  const row = result.rows[0];
  if (row === undefined) return undefined;
  return {
    id: row.id,
    tenantId: row.tenant_id,
    providerAccountId: row.provider_account_id,
    statementRef: row.statement_ref,
    currency: row.currency,
    periodStart: row.period_start,
    periodEnd: row.period_end,
    format: row.format,
    fileId: row.file_id,
    lineCount: row.line_count,
    importedBy: row.imported_by,
    importedAt: iso(Number(row.imported_at_ms)),
    status: row.status,
    liveRunId: row.live_run_id,
  };
}

/** Reads one statement of the book. */
export async function readStatement(
  db: Database,
  caller: FinanceCaller,
  tenantId: string,
  statementId: string,
): Promise<ProviderStatement> {
  const statement = await reconciliationRead(db, caller, (tx) =>
    readStatementIn(tx, tenantId, statementId),
  );
  if (statement === undefined)
    throw reconciliationProblem(notInBook('finance.statement_not_found'));
  return statement;
}

/** The parsed file, read and checked outside any transaction. */
async function parsedFile(
  db: Database,
  storage: ObjectStorage,
  parser: StatementParser | undefined,
  request: FinanceWriteRequest,
  fileId: string,
): Promise<{ readonly parsed: ParsedStatement; readonly sha256: Uint8Array }> {
  if (parser === undefined) throw new ReconciliationError('finance.statement_parser_unavailable');
  let content;
  try {
    content = await readAvailableFileContent(db, storage, {
      context: financeContext(request.caller),
      tenantId: request.tenantId,
      fileId,
      purpose: 'finance.provider_statement',
      maxBytes: MAX_STATEMENT_BYTES,
    });
  } catch (error) {
    if (!(error instanceof FileContentError)) throw error;
    switch (error.code) {
      case 'files.not_found':
        throw new ReconciliationError('finance.statement_file_not_found');
      case 'files.too_large':
        throw new ReconciliationError('finance.statement_too_large');
      case 'files.not_available':
        throw new ReconciliationError('finance.statement_file_not_available');
    }
  }
  return { parsed: parser.parse(content.bytes), sha256: content.sha256 };
}

/** Imports one provider statement file into the book (see above). */
export async function importStatement(
  db: Database,
  storage: ObjectStorage,
  parser: StatementParser | undefined,
  request: FinanceWriteRequest,
  body: ImportStatementRequest,
  now: () => Date,
): Promise<StatementOutcome> {
  const { parsed, sha256 } = await reconciliationRefusalsMapped(() =>
    parsedFile(db, storage, parser, request, body.fileId),
  );
  const sha = Buffer.from(sha256);
  const outcome = await reconciliationWrite(
    db,
    request,
    { statusCode: 201, resourceType: 'finance.provider_statement' },
    async (tx) => {
      await lockReconciliation(tx, body.providerAccountId);
      const account = await readAccountFacts(tx, request.tenantId, body.providerAccountId);
      if (account === undefined) throw new ReconciliationError('finance.statement_account_invalid');
      if (
        account.provider !== parser!.provider ||
        account.accountRef !== parsed.accountRef ||
        account.currency !== parsed.currency
      ) {
        throw new ReconciliationError('finance.statement_account_mismatch');
      }
      // A statement covers days that have ended in the book's zone: a future
      // day would hold the account's days before anything happened on them
      // (task 32 security review). Today is still open, so it is refused too.
      if (parsed.periodEnd >= civilDate(now(), account.timeZone)) {
        throw new ReconciliationError('finance.statement_period_future');
      }
      const before = await tx.execute<{ id: string; same_file: boolean }>(
        sql`SELECT s.id::text AS id, s.file_sha256 = ${sha} AS same_file
              FROM finance.provider_statements s
             WHERE s.tenant_id = ${request.tenantId}::uuid
               AND s.provider_account_id = ${body.providerAccountId}::uuid
               AND s.status = 'active'
               AND (s.file_sha256 = ${sha} OR s.statement_ref = ${parsed.statementRef})`,
      );
      const same = before.rows.find((row) => row.same_file);
      if (same !== undefined) {
        // The same bytes again: nothing new (FINF-04 "retries are safe").
        return { id: same.id, value: undefined, statusCode: 200 };
      }
      if (before.rows.length > 0) throw new ReconciliationError('finance.statement_conflict');

      const inserted = await tx.execute<{ id: string }>(
        sql`INSERT INTO finance.provider_statements
              (tenant_id, provider_account_id, currency, statement_ref, period_start,
               period_end, format, file_id, file_sha256, line_count)
            VALUES (${request.tenantId}::uuid, ${body.providerAccountId}::uuid,
                    ${parsed.currency}, ${parsed.statementRef}, ${parsed.periodStart}::date,
                    ${parsed.periodEnd}::date, ${parsed.format}, ${body.fileId}::uuid, ${sha},
                    ${parsed.lines.length})
            RETURNING id::text AS id`,
      );
      const statementId = inserted.rows[0]!.id;
      // One statement per 1,000 lines: arrays keep the bind count fixed.
      for (let start = 0; start < parsed.lines.length; start += 1000) {
        const chunk = parsed.lines.slice(start, start + 1000);
        await tx.execute(
          sql`INSERT INTO finance.statement_lines
                (tenant_id, statement_id, line_no, kind, provider_ref, amount_minor, currency,
                 booked_on)
              SELECT ${request.tenantId}::uuid, ${statementId}::uuid, u.line_no, u.kind,
                     u.provider_ref, u.amount_minor, ${parsed.currency}, u.booked_on
                FROM unnest(${sql.param(chunk.map((line) => line.lineNo))}::integer[],
                            ${sql.param(chunk.map((line) => line.kind))}::text[],
                            ${sql.param(chunk.map((line) => line.providerRef))}::text[],
                            ${sql.param(chunk.map((line) => line.amountMinor.toString()))}::bigint[],
                            ${sql.param(chunk.map((line) => line.bookedOn))}::date[])
                     AS u(line_no, kind, provider_ref, amount_minor, booked_on)`,
        );
      }
      await auditReconciliation(tx, request, {
        action: 'finance.provider_statement.imported',
        targetType: 'finance.provider_statement',
        targetId: statementId,
      });
      return { id: statementId, value: undefined };
    },
  );
  return {
    outcome,
    existing: outcome.result.statusCode === 200,
    statement: await readStatement(db, request.caller, request.tenantId, resourceIdOf(outcome)),
  };
}

// ---------------------------------------------------------------------------
// Voiding a wrong statement (task 32 security review)
// ---------------------------------------------------------------------------
//
// A statement imported with the wrong days or the wrong file would hold the
// account's days for good (periods never overlap). A finance officer
// requests a void with a fixed reason; a second person, never the requester
// or the importer, approves it after a fresh step-up, which supersedes a
// proposed run and marks the statement voided: its days, reference and file
// are free for the corrected import. A statement that a posted or closed run
// holds is never voided (its postings stand; corrections are adjustments).

interface VoidRow extends Record<string, unknown> {
  id: string;
  statement_id: string;
  reason_code: StatementVoid['reasonCode'];
  status: StatementVoid['status'];
  requested_by: string;
  decided_by: string | null;
}

async function readVoidIn(
  tx: ContextTransaction,
  tenantId: string,
  voidId: string,
): Promise<StatementVoid | undefined> {
  const row = (
    await tx.execute<VoidRow>(
      sql`SELECT v.id::text, v.statement_id::text, v.reason_code, v.status,
                 v.requested_by::text, v.decided_by::text
            FROM finance.statement_voids v
           WHERE v.tenant_id = ${tenantId}::uuid AND v.id = ${voidId}::uuid`,
    )
  ).rows[0];
  return row === undefined
    ? undefined
    : {
        id: row.id,
        statementId: row.statement_id,
        reasonCode: row.reason_code,
        status: row.status,
        requestedBy: row.requested_by,
        decidedBy: row.decided_by,
      };
}

/** A requested, decided or replayed void. */
export interface VoidOutcome {
  readonly outcome: IdempotentOutcome<unknown>;
  readonly statementVoid: StatementVoid;
}

async function rereadVoid(
  db: Database,
  request: FinanceWriteRequest,
  outcome: IdempotentOutcome<unknown>,
): Promise<VoidOutcome> {
  const found = await reconciliationRead(db, request.caller, (tx) =>
    readVoidIn(tx, request.tenantId, resourceIdOf(outcome)),
  );
  if (found === undefined) throw reconciliationProblem(notInBook('finance.statement_not_found'));
  return { outcome, statementVoid: found };
}

/** Requests the void of a statement of the book. */
export async function requestStatementVoid(
  db: Database,
  request: FinanceWriteRequest,
  statementId: string,
  body: RequestStatementVoidRequest,
): Promise<VoidOutcome> {
  const outcome = await reconciliationWrite(
    db,
    request,
    { statusCode: 201, resourceType: 'finance.statement_void' },
    async (tx) => {
      const statement = (
        await tx.execute<{ provider_account_id: string }>(
          sql`SELECT s.provider_account_id::text FROM finance.provider_statements s
               WHERE s.tenant_id = ${request.tenantId}::uuid AND s.id = ${statementId}::uuid`,
        )
      ).rows[0];
      if (statement === undefined) throw notInBook('finance.statement_not_found');
      await lockReconciliation(tx, statement.provider_account_id);
      const id = (
        await tx.execute<{ id: string }>(
          sql`INSERT INTO finance.statement_voids (tenant_id, statement_id, reason_code)
              VALUES (${request.tenantId}::uuid, ${statementId}::uuid, ${body.reasonCode})
              RETURNING id::text AS id`,
        )
      ).rows[0]!.id;
      await auditReconciliation(tx, request, {
        action: 'finance.provider_statement.void_requested',
        targetType: 'finance.provider_statement',
        targetId: statementId,
        reasonCode: body.reasonCode,
      });
      return { id, value: undefined };
    },
  );
  return rereadVoid(db, request, outcome);
}

/**
 * Approves (voiding the statement) or rejects a requested void: a second
 * person after a fresh step-up; the guard refuses the requester and the
 * importer, and a statement a posted or closed run holds.
 */
export async function decideStatementVoid(
  db: Database,
  request: FinanceWriteRequest,
  voidId: string,
  action: 'approve' | 'reject',
): Promise<VoidOutcome> {
  const outcome = await reconciliationWrite(
    db,
    request,
    { statusCode: 200, resourceType: 'finance.statement_void' },
    async (tx) => {
      const found = (
        await tx.execute<{ statement_id: string; provider_account_id: string; status: string }>(
          sql`SELECT v.statement_id::text, s.provider_account_id::text, v.status
                FROM finance.statement_voids v
                JOIN finance.provider_statements s
                  ON s.tenant_id = v.tenant_id AND s.id = v.statement_id
               WHERE v.tenant_id = ${request.tenantId}::uuid AND v.id = ${voidId}::uuid`,
        )
      ).rows[0];
      if (found === undefined) throw notInBook('finance.statement_not_found');
      await lockReconciliation(tx, found.provider_account_id);
      await tx.execute(
        sql`UPDATE finance.statement_voids v
               SET status = ${action === 'approve' ? 'approved' : 'rejected'}
             WHERE v.tenant_id = ${request.tenantId}::uuid AND v.id = ${voidId}::uuid`,
      );
      if (action === 'approve') {
        await tx.execute(
          sql`UPDATE finance.reconciliation_runs r SET status = 'superseded'
               WHERE r.tenant_id = ${request.tenantId}::uuid
                 AND r.statement_id = ${found.statement_id}::uuid AND r.status = 'proposed'`,
        );
        await tx.execute(
          sql`UPDATE finance.provider_statements s SET status = 'voided'
               WHERE s.tenant_id = ${request.tenantId}::uuid
                 AND s.id = ${found.statement_id}::uuid`,
        );
      }
      await auditReconciliation(tx, request, {
        action:
          action === 'approve'
            ? 'finance.provider_statement.voided'
            : 'finance.provider_statement.void_rejected',
        targetType: 'finance.provider_statement',
        targetId: found.statement_id,
      });
      return { id: voidId, value: undefined };
    },
  );
  return rereadVoid(db, request, outcome);
}

// ---------------------------------------------------------------------------
// The opening cutoff of a provider account (decision log 2026-12-23)
// ---------------------------------------------------------------------------
//
// Reconciliation of an account starts on a cutoff day that a finance officer
// requests and a second person approves (never the requester): the first
// statement starts on it, and its run lists every payment dated before it
// that no run reconciled as an opening item, settled through the ledger like
// any other item, so nothing before the cutoff is skipped silently. The
// cutoff is a day that has started in the book's zone and never changes.

interface OpeningRow extends Record<string, unknown> {
  id: string;
  provider_account_id: string;
  cutoff_date: string;
  status: ReconciliationOpening['status'];
  requested_by: string;
  decided_by: string | null;
}

async function readOpeningIn(
  tx: ContextTransaction,
  tenantId: string,
  openingId: string,
): Promise<ReconciliationOpening | undefined> {
  const row = (
    await tx.execute<OpeningRow>(
      sql`SELECT o.id::text, o.provider_account_id::text, o.cutoff_date::text, o.status,
                 o.requested_by::text, o.decided_by::text
            FROM finance.reconciliation_openings o
           WHERE o.tenant_id = ${tenantId}::uuid AND o.id = ${openingId}::uuid`,
    )
  ).rows[0];
  return row === undefined
    ? undefined
    : {
        id: row.id,
        providerAccountId: row.provider_account_id,
        cutoffDate: row.cutoff_date,
        status: row.status,
        requestedBy: row.requested_by,
        decidedBy: row.decided_by,
      };
}

/** A requested, decided or replayed opening cutoff. */
export interface OpeningOutcome {
  readonly outcome: IdempotentOutcome<unknown>;
  readonly opening: ReconciliationOpening;
}

async function rereadOpening(
  db: Database,
  request: FinanceWriteRequest,
  outcome: IdempotentOutcome<unknown>,
): Promise<OpeningOutcome> {
  const found = await reconciliationRead(db, request.caller, (tx) =>
    readOpeningIn(tx, request.tenantId, resourceIdOf(outcome)),
  );
  if (found === undefined) {
    throw reconciliationProblem(new ReconciliationError('finance.opening_not_found'));
  }
  return { outcome, opening: found };
}

/** Requests the opening cutoff of a provider account of the book. */
export async function requestOpening(
  db: Database,
  request: FinanceWriteRequest,
  providerAccountId: string,
  body: RequestOpeningRequest,
  now: () => Date,
): Promise<OpeningOutcome> {
  const outcome = await reconciliationWrite(
    db,
    request,
    { statusCode: 201, resourceType: 'finance.reconciliation_opening' },
    async (tx) => {
      const account = await readAccountFacts(tx, request.tenantId, providerAccountId);
      if (account === undefined) throw new ReconciliationError('finance.opening_not_found');
      await lockReconciliation(tx, providerAccountId);
      if (body.cutoffDate > civilDate(now(), account.timeZone)) {
        throw new ReconciliationError('finance.opening_cutoff_future');
      }
      const id = (
        await tx.execute<{ id: string }>(
          sql`INSERT INTO finance.reconciliation_openings (tenant_id, provider_account_id,
                                                           cutoff_date)
              VALUES (${request.tenantId}::uuid, ${providerAccountId}::uuid,
                      ${body.cutoffDate}::date)
              RETURNING id::text AS id`,
        )
      ).rows[0]!.id;
      await auditReconciliation(tx, request, {
        action: 'finance.reconciliation_opening.requested',
        targetType: 'finance.reconciliation_opening',
        targetId: id,
      });
      return { id, value: undefined };
    },
  );
  return rereadOpening(db, request, outcome);
}

/** Approves or rejects a requested opening cutoff (a second person, step-up). */
export async function decideOpening(
  db: Database,
  request: FinanceWriteRequest,
  openingId: string,
  action: 'approve' | 'reject',
): Promise<OpeningOutcome> {
  const outcome = await reconciliationWrite(
    db,
    request,
    { statusCode: 200, resourceType: 'finance.reconciliation_opening' },
    async (tx) => {
      const found = await readOpeningIn(tx, request.tenantId, openingId);
      if (found === undefined) throw new ReconciliationError('finance.opening_not_found');
      await lockReconciliation(tx, found.providerAccountId);
      await tx.execute(
        sql`UPDATE finance.reconciliation_openings o
               SET status = ${action === 'approve' ? 'approved' : 'rejected'}
             WHERE o.tenant_id = ${request.tenantId}::uuid AND o.id = ${openingId}::uuid`,
      );
      await auditReconciliation(tx, request, {
        action:
          action === 'approve'
            ? 'finance.reconciliation_opening.approved'
            : 'finance.reconciliation_opening.rejected',
        targetType: 'finance.reconciliation_opening',
        targetId: openingId,
      });
      return { id: openingId, value: undefined };
    },
  );
  return rereadOpening(db, request, outcome);
}
