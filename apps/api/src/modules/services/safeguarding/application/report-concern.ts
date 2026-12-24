import { randomUUID } from 'node:crypto';
import {
  ConflictException,
  HttpException,
  HttpStatus,
  UnprocessableEntityException,
} from '@nestjs/common';
import type { SafeguardingReportReceipt } from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import {
  executeIdempotent,
  personKeyId,
  withTransactionContext,
  type AlertSink,
  type ContextTransaction,
  type Database,
  type IdempotentOutcome,
  type PersonalDataKeyStore,
  type TransactionContext,
} from '../../../../platform/index.js';
import { reporterPlaintext } from '../domain/case-envelopes.js';
import { keyUsed } from '../../shared/application/services-common.js';
import { ownReport, type ReportInput } from './own-reports.js';
import {
  correlation,
  reporterIndex,
  tenantContext,
  type SafeguardingOutcomeOf,
  type SafeguardingWrite,
} from './safeguarding-access.js';
import { mapped, safeguardingProblem } from './safeguarding-errors.js';

// A concern reported on a tenant (Milestone 1 tasks 45 and 45b; OPS-09,
// REG-04): the pre-check, the case envelopes, the definer and the alerts.

/** The reporter's HMAC and its key version. */
type ReporterIndex = Awaited<ReturnType<typeof reporterIndex>>;

/** The case key and the report's envelopes. */
interface Envelopes {
  readonly dekId: string;
  readonly body: Uint8Array;
  readonly reporter: Uint8Array;
}

/** What the definer answered. */
interface StoredReport {
  readonly ticketId: string;
  readonly assigned: boolean;
  readonly firstOverLimit: boolean;
  readonly unassignedAlert: boolean;
}

/**
 * A refused report must not vanish silently (OPS-09): operations hear of it
 * at once, with the tenant id only, and the reporter gets 429.
 */
function limitReached(alert: AlertSink, tenantId: string): never {
  alert({
    source: 'services',
    code: 'safeguarding-report-limit',
    subject: tenantId,
    message: 'a safeguarding report was refused by the per-person limit; a lead should follow up',
  });
  throw new HttpException(
    { code: 'services.safeguarding_report_limit' },
    HttpStatus.TOO_MANY_REQUESTS,
  );
}

/** mapped() for the report write, which also alerts when the locked recount refuses it. */
async function mappedReport<T>(alert: AlertSink, tenantId: string, work: () => Promise<T>) {
  try {
    return await work();
  } catch (error) {
    const problem = safeguardingProblem(error);
    if (problem instanceof HttpException && problem.getStatus() === 429)
      limitReached(alert, tenantId);
    throw problem;
  }
}

/**
 * The pre-check in its own committed transaction (task 45 review and
 * hardening): records the attempt, so a refusal later still counts toward
 * the limit, and checks the subject. `ok`, `ok_unverified` (past the limit,
 * high priority, the subject unrelated: reported without a routed subject),
 * `limit` or `invalid`.
 */
async function reportPrecheck(
  db: Database,
  context: TransactionContext,
  tenantId: string,
  index: Buffer,
  input: ReportInput,
): Promise<string> {
  return mapped(() =>
    withTransactionContext(db, context, async (tx) => {
      const result = await tx.execute<{ verdict: string }>(
        sql`SELECT services.safeguarding_report_precheck_v3(
                     ${tenantId}::uuid, ${index}::bytea, ${input.subjectPersonId ?? null}::uuid,
                     ${input.priority}, ${correlation()}::uuid) AS verdict`,
      );
      return result.rows[0]?.verdict ?? 'invalid';
    }),
  );
}

/**
 * Every input is checked, and the attempt counted, before a key exists.
 * Past the limit a high-priority report is never refused for its subject
 * (hardening): an unrelated subject is kept as unverified for the officer.
 * Returns that unverified subject, if any.
 */
async function checkReport(
  db: Database,
  alert: AlertSink,
  context: TransactionContext,
  tenantId: string,
  index: Buffer,
  input: ReportInput,
): Promise<string | null> {
  const verdict = await reportPrecheck(db, context, tenantId, index, input);
  if (verdict === 'limit') limitReached(alert, tenantId);
  if (verdict === 'ok_unverified') return input.subjectPersonId ?? null;
  if (verdict !== 'ok') {
    throw new UnprocessableEntityException({ code: 'services.report_invalid' });
  }
  return null;
}

/** A new case key with the report text and the reporter sealed under it. */
async function sealReport(
  keyStore: PersonalDataKeyStore,
  personId: string,
  input: ReportInput,
): Promise<Envelopes> {
  // TODO(M1-14): wrap the case key with the KMS key of the counselling and
  // safeguarding data class (D15), not the person data class.
  const dekId = await keyStore.createDataKey();
  const keyId = personKeyId(dekId);
  return {
    dekId,
    body: (await keyStore.encrypt(keyId, Buffer.from(input.description, 'utf8'))).bytes,
    reporter: (await keyStore.encrypt(keyId, reporterPlaintext(personId))).bytes,
  };
}

/** The definer stores and routes the case, then the receipt's HMAC is issued. */
async function storeReport(
  tx: ContextTransaction,
  tenantId: string,
  report: {
    readonly input: ReportInput;
    readonly routedSubject: string | null;
    readonly unverifiedSubject: string | null;
    readonly index: ReporterIndex;
    readonly envelopes: Envelopes;
    readonly receiptHmac: Buffer;
  },
): Promise<StoredReport> {
  const { input, index, envelopes } = report;
  const result = await tx.execute<{
    ticket_id_out: string;
    assigned_out: boolean;
    first_over_limit_out: boolean;
    unassigned_alert_out: boolean;
  }>(
    sql`SELECT ticket_id_out::text AS ticket_id_out, assigned_out, first_over_limit_out,
               unassigned_alert_out
          FROM services.report_safeguarding_concern_v3(
                 ${tenantId}::uuid, ${input.priority},
                 ${report.routedSubject}::uuid, ${index.hmac}::bytea,
                 ${index.keyVersion}::integer, ${Buffer.from(envelopes.reporter)}::bytea,
                 ${Buffer.from(envelopes.body)}::bytea, ${envelopes.dekId}::uuid,
                 ${correlation()}::uuid)`,
  );
  const row = result.rows[0]!;
  if (report.unverifiedSubject !== null) {
    await tx.execute(
      sql`SELECT services.record_unverified_subject(${tenantId}::uuid,
                   ${row.ticket_id_out}::uuid, ${index.hmac}::bytea,
                   ${report.unverifiedSubject}::uuid)`,
    );
  }
  // The idempotency row holds a random receipt token, never the case
  // id beside the reporter; the database keeps only its keyed HMAC
  // (hardening): replays resolve it through both HMACs.
  await tx.execute(
    sql`SELECT services.issue_report_receipt(${tenantId}::uuid, ${row.ticket_id_out}::uuid,
                                             ${index.hmac}::bytea, ${report.receiptHmac}::bytea)`,
  );
  return {
    ticketId: row.ticket_id_out,
    assigned: row.assigned_out,
    firstOverLimit: row.first_over_limit_out,
    unassignedAlert: row.unassigned_alert_out,
  };
}

/** The case behind a replayed report's receipt token, through the reporter's HMAC. */
async function receiptCase(
  db: Database,
  keyStore: PersonalDataKeyStore,
  context: TransactionContext,
  tenantId: string,
  token: string | null,
  index: Buffer,
): Promise<string | null> {
  if (token === null) return null;
  const receipt = await keyStore.blindIndex('safeguarding_receipt', token.toLowerCase());
  return mapped(() =>
    withTransactionContext(db, context, async (tx) => {
      const result = await tx.execute<{ ticket_id: string | null }>(
        sql`SELECT services.report_receipt_case(${tenantId}::uuid, ${receipt.hmac}::bytea,
                                                ${index}::bytea)::text
                   AS ticket_id`,
      );
      return result.rows[0]?.ticket_id ?? null;
    }),
  );
}

/** The case of a replayed report: from its receipt token, or an older key's case id. */
async function replayedTicket(
  db: Database,
  keyStore: PersonalDataKeyStore,
  context: TransactionContext,
  tenantId: string,
  outcome: IdempotentOutcome<StoredReport>,
  index: Buffer,
): Promise<string | null> {
  return outcome.result.resourceType === 'services.ticket'
    ? // A key stored before the receipt tokens (at most 24 hours old).
      outcome.result.resourceId
    : receiptCase(db, keyStore, context, tenantId, outcome.result.resourceId, index);
}

/** The staff reporter's receipt, read by their reporter HMAC on the tenant. */
function staffReceipt(
  db: Database,
  context: TransactionContext,
  tenantId: string,
  ticketId: string,
  index: Buffer,
): Promise<SafeguardingReportReceipt> {
  return mapped(() =>
    withTransactionContext(db, context, (tx) => ownReport(tx, tenantId, ticketId, index)),
  );
}

/** Operational alerts of a new report, IDs only (never on a replay). */
function alertReport(alert: AlertSink, tenantId: string, ticketId: string, stored: StoredReport) {
  if (stored.firstOverLimit) {
    // A high-priority report past the limit is accepted (owner decision
    // 2026-12-24); operations hear of a reporter's over-limit run once a
    // day, the tenant only (security review, final round).
    alert({
      source: 'services',
      code: 'safeguarding-report-over-limit',
      subject: tenantId,
      message: 'a high-priority safeguarding report past the per-person limit was accepted',
    });
  }
  if (stored.unassignedAlert) {
    // OPS-09: a report no officer could take must reach a lead at once.
    alert({
      source: 'services',
      code: 'safeguarding-case-unassigned',
      subject: ticketId,
      message: 'a safeguarding case has no designated officer; a safeguarding lead must assign it',
    });
  }
}

/**
 * A franchise staff member reports a concern on a tenant where they hold
 * `safeguarding.report.create`. The case key is made, and the text and the
 * reporter encrypted under it, before the definer stores and routes the case
 * in one transaction with the idempotency key. When no designated officer
 * could take it, the case waits for a lead and an operational alert is
 * raised (IDs only; once per reporter a day for over-limit cases).
 */
export async function reportConcern(
  db: Database,
  keyStore: PersonalDataKeyStore,
  alert: AlertSink,
  write: SafeguardingWrite,
  tenantId: string,
  input: ReportInput,
  /**
   * Reads the receipt after the write or a replay; the staff read by default.
   * The applicant path reads by the reporter's HMAC alone, so a replay works
   * after their applications change.
   */
  readReceipt?: (ticketId: string) => Promise<SafeguardingReportReceipt>,
): Promise<SafeguardingOutcomeOf<SafeguardingReportReceipt>> {
  const { caller } = write;
  const context = tenantContext(caller, tenantId);
  const index = await reporterIndex(keyStore, caller.personId);
  // A replay makes no data key (the franchise pattern, task 19 review API4),
  // nor does a request over the per-person limit (security review of task 45).
  const replay = await keyUsed(db, context, tenantId, caller.personId, write.idempotency.key);
  const unverifiedSubject = replay
    ? null
    : await checkReport(db, alert, context, tenantId, index.hmac, input);
  const routedSubject = unverifiedSubject === null ? (input.subjectPersonId ?? null) : null;
  // The receipt token is random and never stored; only its HMAC is.
  const receiptToken = randomUUID();
  const receipt = await keyStore.blindIndex('safeguarding_receipt', receiptToken);
  const envelopes = replay ? null : await sealReport(keyStore, caller.personId, input);
  const outcome: IdempotentOutcome<StoredReport> = await mappedReport(alert, tenantId, () =>
    executeIdempotent(
      db,
      context,
      { ...write.idempotency, tenantId, principalId: caller.personId },
      async (tx) => {
        // The key was not stored when we looked, but is now: the client retries.
        if (envelopes === null) throw new ConflictException({ code: 'services.retry' });
        const stored = await storeReport(tx, tenantId, {
          input,
          routedSubject,
          unverifiedSubject,
          index,
          envelopes,
          receiptHmac: receipt.hmac,
        });
        return {
          result: {
            statusCode: 201,
            resourceType: 'services.report_receipt',
            resourceId: receiptToken,
          },
          value: stored,
        };
      },
      { keySchema: 'services' },
    ),
  );
  const ticketId = outcome.replayed
    ? await replayedTicket(db, keyStore, context, tenantId, outcome, index.hmac)
    : outcome.value.ticketId;
  if (ticketId === null) throw new ConflictException({ code: 'services.retry' });
  if (!outcome.replayed) alertReport(alert, tenantId, ticketId, outcome.value);
  const body =
    readReceipt === undefined
      ? await staffReceipt(db, context, tenantId, ticketId, index.hmac)
      : await readReceipt(ticketId);
  return { outcome, body };
}
