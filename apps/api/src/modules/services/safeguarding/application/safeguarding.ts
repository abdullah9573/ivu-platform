import { randomUUID } from 'node:crypto';
import {
  ConflictException,
  HttpException,
  HttpStatus,
  NotFoundException,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from '@nestjs/common';
import type {
  CurrentSafeguardingDesignation,
  SafeguardingAssignmentPage,
  SafeguardingCaseDetail,
  SafeguardingCaseGrant,
  SafeguardingCaseNote,
  SafeguardingCasePage,
  SafeguardingCaseStatus,
  SafeguardingEligibleOfficers,
  SafeguardingNoteCreated,
  SafeguardingOutcome,
  SafeguardingPriority,
  SafeguardingReportReceipt,
} from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import {
  HQ_TENANT_ID,
  encodeIdCursor,
  executeIdempotent,
  getCorrelationId,
  personKeyId,
  storedCiphertext,
  withTransactionContext,
  type AlertSink,
  type ContextTransaction,
  type Database,
  type DecryptPrincipal,
  type IdempotencyRequest,
  type IdempotentOutcome,
  type PersonalDataKeyStore,
  type TransactionContext,
} from '../../../../platform/index.js';
import {
  CaseEnvelopeError,
  reporterFromPlaintext,
  reporterIndexValue,
  reporterPlaintext,
} from '../domain/case-envelopes.js';
import { mapped, safeguardingProblem } from './safeguarding-errors.js';

// The safeguarding report route (Milestone 1 task 45, go-live gate (b);
// SRS OPS-09, REG-04, CMS-SVC-02; database design D9, D14, D15; migration
// 20261224300500; decision log 2026-12-24).
//
// Every read and write is one call to a definer of fn_services_safeguarding,
// the separate sensitive role, which checks the caller's permission and
// assignment again and writes the audit event in the same transaction. This
// file only builds the envelopes and decrypts them: the report text, each
// note and the reporter's id are encrypted under the case's own data key
// before they reach the database, and decrypted only for the assigned
// officer. The services module keeps its own idempotency keys (D9).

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

/** The caller as the policy guard established it. */
export interface SafeguardingCaller {
  readonly personId: string;
  readonly tenantIds: readonly string[];
}

/** A state-changing request: the caller and the interceptor's idempotency request. */
export interface SafeguardingWrite {
  readonly caller: SafeguardingCaller;
  readonly idempotency: IdempotencyRequest;
}

/** A step taken or replayed, with its answer. */
export interface SafeguardingOutcomeOf<B> {
  readonly outcome: IdempotentOutcome<unknown>;
  readonly body: B;
}

/** A page request of the two case lists. */
export interface CasePageRequest {
  readonly limit: number;
  readonly beforeId?: string;
}

/** The transaction context on one tenant of the caller's scope (404 otherwise). */
function tenantContext(caller: SafeguardingCaller, tenantId: string): TransactionContext {
  if (!caller.tenantIds.includes(tenantId)) throw new NotFoundException();
  return { tenantIds: [tenantId], personId: caller.personId, scopeAll: false };
}

/** The HQ context of the officer and lead routes. */
function hqContext(caller: SafeguardingCaller): TransactionContext {
  return tenantContext(caller, HQ_TENANT_ID);
}

function principalOf(caller: SafeguardingCaller): DecryptPrincipal {
  return { kind: 'person', id: caller.personId };
}

function correlation(): string | null {
  return getCorrelationId() ?? null;
}

function iso(value: Date | string): string {
  return new Date(value).toISOString();
}

function isoOrNull(value: Date | string | null): string | null {
  return value === null ? null : iso(value);
}

/** The caller's reporter HMAC (purpose `safeguarding_reporter`). */
async function reporterIndex(keyStore: PersonalDataKeyStore, personId: string) {
  return keyStore.blindIndex('safeguarding_reporter', reporterIndexValue(personId));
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
        sql`SELECT services.safeguarding_report_precheck_v2(
                     ${tenantId}::uuid, ${index}::bytea, ${input.subjectPersonId ?? null}::uuid,
                     ${input.priority}, ${correlation()}::uuid) AS verdict`,
      );
      return result.rows[0]?.verdict ?? 'invalid';
    }),
  );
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

/** True when the caller already used this key on this tenant: the request is a replay. */
async function keyUsed(
  db: Database,
  context: TransactionContext,
  tenantId: string,
  personId: string,
  key: string,
): Promise<boolean> {
  return withTransactionContext(db, context, async (tx) => {
    const result = await tx.execute<{ used: boolean }>(
      sql`SELECT EXISTS (SELECT 1 FROM services.idempotency_keys k
                          WHERE k.tenant_id = ${tenantId}::uuid
                            AND k.principal_id = ${personId}::uuid
                            AND k.key = ${key}) AS used`,
    );
    return result.rows[0]?.used === true;
  });
}

// ---------------------------------------------------------------------------
// The reporter
// ---------------------------------------------------------------------------

/** What a report holds once validated by its contract. */
export interface ReportInput {
  readonly priority: SafeguardingPriority;
  readonly description: string;
  readonly subjectPersonId?: string;
}

interface ReportRow extends Record<string, unknown> {
  ticket_id_out: string;
  priority_out: SafeguardingPriority;
  status_out: SafeguardingCaseStatus;
  created_at_out: Date | string;
}

async function ownReport(
  tx: ContextTransaction,
  tenantId: string,
  reportId: string,
  index: Buffer,
): Promise<SafeguardingReportReceipt> {
  const result = await tx.execute<ReportRow>(
    sql`SELECT ticket_id_out::text AS ticket_id_out, priority_out, status_out, created_at_out
          FROM services.own_safeguarding_report(${tenantId}::uuid, ${reportId}::uuid,
                                                ${index}::bytea, ${correlation()}::uuid)`,
  );
  const row = result.rows[0];
  if (row === undefined) throw new NotFoundException();
  return {
    id: row.ticket_id_out,
    tenantId,
    priority: row.priority_out,
    status: row.status_out,
    createdAt: iso(row.created_at_out),
  };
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
  // Past the limit a high-priority report is never refused for its subject
  // (hardening): an unrelated subject is kept as unverified for the officer.
  let unverifiedSubject: string | null = null;
  if (!replay) {
    // Every input is checked, and the attempt counted, before a key exists.
    const verdict = await reportPrecheck(db, context, tenantId, index.hmac, input);
    if (verdict === 'limit') limitReached(alert, tenantId);
    if (verdict === 'ok_unverified') unverifiedSubject = input.subjectPersonId ?? null;
    else if (verdict !== 'ok') {
      throw new UnprocessableEntityException({ code: 'services.report_invalid' });
    }
  }
  const routedSubject = unverifiedSubject === null ? (input.subjectPersonId ?? null) : null;
  // The receipt token is random and never stored; only its HMAC is.
  const receiptToken = randomUUID();
  const receipt = await keyStore.blindIndex('safeguarding_receipt', receiptToken);
  let envelopes: { dekId: string; body: Uint8Array; reporter: Uint8Array } | null = null;
  if (!replay) {
    // TODO(M1-14): wrap the case key with the KMS key of the counselling and
    // safeguarding data class (D15), not the person data class.
    const dekId = await keyStore.createDataKey();
    const keyId = personKeyId(dekId);
    envelopes = {
      dekId,
      body: (await keyStore.encrypt(keyId, Buffer.from(input.description, 'utf8'))).bytes,
      reporter: (await keyStore.encrypt(keyId, reporterPlaintext(caller.personId))).bytes,
    };
  }
  const outcome = await mappedReport(alert, tenantId, () =>
    executeIdempotent(
      db,
      context,
      { ...write.idempotency, tenantId, principalId: caller.personId },
      async (tx) => {
        // The key was not stored when we looked, but is now: the client retries.
        if (envelopes === null) throw new ConflictException({ code: 'services.retry' });
        const result = await tx.execute<{
          ticket_id_out: string;
          assigned_out: boolean;
          first_over_limit_out: boolean;
          unassigned_alert_out: boolean;
        }>(
          sql`SELECT ticket_id_out::text AS ticket_id_out, assigned_out, first_over_limit_out,
                     unassigned_alert_out
                FROM services.report_safeguarding_concern_v2(
                       ${tenantId}::uuid, ${input.priority},
                       ${routedSubject}::uuid, ${index.hmac}::bytea,
                       ${index.keyVersion}::integer, ${Buffer.from(envelopes.reporter)}::bytea,
                       ${Buffer.from(envelopes.body)}::bytea, ${envelopes.dekId}::uuid,
                       ${correlation()}::uuid)`,
        );
        const row = result.rows[0]!;
        if (unverifiedSubject !== null) {
          await tx.execute(
            sql`SELECT services.record_unverified_subject(${tenantId}::uuid,
                         ${row.ticket_id_out}::uuid, ${index.hmac}::bytea,
                         ${unverifiedSubject}::uuid)`,
          );
        }
        // The idempotency row holds a random receipt token, never the case
        // id beside the reporter; the database keeps only its keyed HMAC
        // (hardening): replays resolve it through both HMACs.
        await tx.execute(
          sql`SELECT services.issue_report_receipt(${tenantId}::uuid, ${row.ticket_id_out}::uuid,
                                                   ${index.hmac}::bytea, ${receipt.hmac}::bytea)`,
        );
        return {
          result: {
            statusCode: 201,
            resourceType: 'services.report_receipt',
            resourceId: receiptToken,
          },
          value: {
            ticketId: row.ticket_id_out,
            assigned: row.assigned_out,
            firstOverLimit: row.first_over_limit_out,
            unassignedAlert: row.unassigned_alert_out,
          },
        };
      },
      { keySchema: 'services' },
    ),
  );
  const ticketId = outcome.replayed
    ? outcome.result.resourceType === 'services.ticket'
      ? // A key stored before the receipt tokens (at most 24 hours old).
        outcome.result.resourceId
      : await receiptCase(db, keyStore, context, tenantId, outcome.result.resourceId, index.hmac)
    : outcome.value.ticketId;
  if (ticketId === null) throw new ConflictException({ code: 'services.retry' });
  if (!outcome.replayed && outcome.value.firstOverLimit) {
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
  if (!outcome.replayed && outcome.value.unassignedAlert) {
    // OPS-09: a report no officer could take must reach a lead at once.
    alert({
      source: 'services',
      code: 'safeguarding-case-unassigned',
      subject: ticketId,
      message: 'a safeguarding case has no designated officer; a safeguarding lead must assign it',
    });
  }
  const body =
    readReceipt === undefined
      ? await mapped(() =>
          withTransactionContext(db, context, (tx) =>
            ownReport(tx, tenantId, ticketId, index.hmac),
          ),
        )
      : await readReceipt(ticketId);
  return { outcome, body };
}

/**
 * The tenant a signed-in applicant reports to (owner decision 2026-12-24):
 * the handling franchise of their latest live application or, without one,
 * of their latest application closed within 90 days (task 45b), read by the
 * database in self scope, never a client value. 404 without one.
 */
async function applicantTenant(db: Database, personId: string): Promise<string> {
  const tenantId = await mapped(() =>
    withTransactionContext(db, { tenantIds: [], personId, scopeAll: false }, async (tx) => {
      const result = await tx.execute<{ tenant_id: string | null }>(
        sql`SELECT services.my_report_tenant_v2()::text AS tenant_id`,
      );
      return result.rows[0]?.tenant_id ?? null;
    }),
  );
  if (tenantId === null) throw new NotFoundException();
  return tenantId;
}

/** An applicant's report: to the handling franchise of their live application. */
export async function reportConcernAsApplicant(
  db: Database,
  keyStore: PersonalDataKeyStore,
  alert: AlertSink,
  write: { readonly personId: string; readonly idempotency: IdempotencyRequest },
  input: ReportInput,
): Promise<SafeguardingOutcomeOf<SafeguardingReportReceipt>> {
  // A retry keeps the tenant of its first try (final domain review).
  const keyTenant = await mapped(() =>
    withTransactionContext(
      db,
      { tenantIds: [], personId: write.personId, scopeAll: false },
      async (tx) =>
        (
          await tx.execute<{ tenant_id: string | null }>(
            sql`SELECT services.my_report_key_tenant(${write.idempotency.key})::text AS tenant_id`,
          )
        ).rows[0]?.tenant_id ?? null,
    ),
  );
  const tenantId = keyTenant ?? (await applicantTenant(db, write.personId));
  return reportConcern(
    db,
    keyStore,
    alert,
    { caller: { personId: write.personId, tenantIds: [tenantId] }, idempotency: write.idempotency },
    tenantId,
    input,
    (ticketId) => readOwnReportAsApplicant(db, keyStore, write.personId, ticketId),
  );
}

/** An applicant's own report: its status only, matched by their reporter HMAC on any tenant. */
export async function readOwnReportAsApplicant(
  db: Database,
  keyStore: PersonalDataKeyStore,
  personId: string,
  reportId: string,
): Promise<SafeguardingReportReceipt> {
  // By the reporter's HMAC only, whatever has happened to the applications
  // since (final domain review).
  const index = await reporterIndex(keyStore, personId);
  return mapped(() =>
    withTransactionContext(db, { tenantIds: [], personId, scopeAll: false }, async (tx) => {
      const result = await tx.execute<ReportRow & { tenant_id_out: string }>(
        sql`SELECT tenant_id_out::text AS tenant_id_out, ticket_id_out::text AS ticket_id_out,
                   priority_out, status_out, created_at_out
              FROM services.my_own_report(${reportId}::uuid, ${index.hmac}::bytea,
                                          ${correlation()}::uuid)`,
      );
      const row = result.rows[0];
      if (row === undefined) throw new NotFoundException();
      return {
        id: row.ticket_id_out,
        tenantId: row.tenant_id_out,
        priority: row.priority_out,
        status: row.status_out,
        createdAt: iso(row.created_at_out),
      };
    }),
  );
}

/** The reporter's own report: its status only. Anyone else's is not found. */
export async function readOwnReport(
  db: Database,
  keyStore: PersonalDataKeyStore,
  caller: SafeguardingCaller,
  tenantId: string,
  reportId: string,
): Promise<SafeguardingReportReceipt> {
  const context = tenantContext(caller, tenantId);
  const index = await reporterIndex(keyStore, caller.personId);
  return mapped(() =>
    withTransactionContext(db, context, (tx) => ownReport(tx, tenantId, reportId, index.hmac)),
  );
}

// ---------------------------------------------------------------------------
// The officer
// ---------------------------------------------------------------------------

interface CaseSummaryRow extends Record<string, unknown> {
  tenant_id_out: string;
  ticket_id_out: string;
  priority_out: SafeguardingPriority;
  status_out: SafeguardingCaseStatus;
  created_at_out: Date | string;
  row_version_out: number | string;
  over_limit_out: boolean;
}

/** The officer's own cases, newest first, in keyset pages (audited). */
export async function listOfficerCases(
  db: Database,
  caller: SafeguardingCaller,
  page: CasePageRequest,
): Promise<SafeguardingCasePage> {
  return mapped(() =>
    withTransactionContext(db, hqContext(caller), async (tx) => {
      const result = await tx.execute<CaseSummaryRow>(
        sql`SELECT tenant_id_out::text AS tenant_id_out, ticket_id_out::text AS ticket_id_out,
                   priority_out, status_out, created_at_out, row_version_out, over_limit_out
              FROM services.officer_safeguarding_cases(${page.limit + 1}::integer,
                                                       ${page.beforeId ?? null}::uuid,
                                                       ${correlation()}::uuid)`,
      );
      const rows = result.rows.slice(0, page.limit);
      const last = rows.at(-1);
      return {
        items: rows.map((row) => ({
          id: row.ticket_id_out,
          tenantId: row.tenant_id_out,
          priority: row.priority_out,
          status: row.status_out,
          createdAt: iso(row.created_at_out),
          rowVersion: Number(row.row_version_out),
          overLimit: row.over_limit_out,
        })),
        nextCursor:
          result.rows.length > page.limit && last !== undefined
            ? encodeIdCursor(last.ticket_id_out)
            : null,
      };
    }),
  );
}

interface CaseNoteRow extends Record<string, unknown> {
  tenant_id_out: string;
  priority_out: SafeguardingPriority;
  status_out: SafeguardingCaseStatus;
  outcome_out: SafeguardingOutcome | null;
  created_at_out: Date | string;
  closed_at_out: Date | string | null;
  row_version_out: number | string;
  dek_id_out: string;
  note_id_out: string;
  note_kind_out: 'report' | 'note';
  author_person_id_out: string | null;
  subject_person_id_out: string | null;
  reporter_enc_out: Buffer | null;
  body_enc_out: Buffer;
  note_created_at_out: Date | string;
  over_limit_out: boolean;
}

/**
 * One case assigned to the caller, with every note decrypted for them. The
 * definer writes the read's audit event before it returns the envelopes.
 */
export async function readOfficerCase(
  db: Database,
  keyStore: PersonalDataKeyStore,
  caller: SafeguardingCaller,
  caseId: string,
): Promise<SafeguardingCaseDetail> {
  const read = await mapped(() =>
    withTransactionContext(db, hqContext(caller), async (tx) => {
      const result = await tx.execute<CaseNoteRow>(
        sql`SELECT tenant_id_out::text AS tenant_id_out, priority_out, status_out, outcome_out,
                   created_at_out, closed_at_out, row_version_out, dek_id_out::text AS dek_id_out,
                   note_id_out::text AS note_id_out, note_kind_out,
                   author_person_id_out::text AS author_person_id_out,
                   subject_person_id_out::text AS subject_person_id_out, reporter_enc_out,
                   body_enc_out, note_created_at_out, over_limit_out
              FROM services.officer_safeguarding_case(${caseId}::uuid, ${correlation()}::uuid)`,
      );
      // The same transaction as the audited case read (hardening).
      const unverified = await tx.execute<{ subject: string | null }>(
        sql`SELECT services.officer_case_unverified_subject(${caseId}::uuid, ${correlation()}::uuid)::text AS subject`,
      );
      return { rows: result.rows, unverified: unverified.rows[0]?.subject ?? null };
    }),
  );
  const { rows, unverified } = read;
  const first = rows[0];
  if (first === undefined) throw new NotFoundException();
  const principal = principalOf(caller);
  const decrypt = async (bytes: Buffer): Promise<Buffer> =>
    keyStore.decrypt(principal, storedCiphertext(first.dek_id_out, bytes));
  const report = rows.find((row) => row.note_kind_out === 'report');
  if (report?.reporter_enc_out === null || report?.reporter_enc_out === undefined) {
    throw new CaseEnvelopeError('services.report_missing');
  }
  const notes: SafeguardingCaseNote[] = [];
  for (const row of rows) {
    notes.push({
      id: row.note_id_out,
      kind: row.note_kind_out,
      authorPersonId: row.author_person_id_out,
      text: (await decrypt(row.body_enc_out)).toString('utf8'),
      createdAt: iso(row.note_created_at_out),
    });
  }
  return {
    id: caseId,
    tenantId: first.tenant_id_out,
    priority: first.priority_out,
    status: first.status_out,
    createdAt: iso(first.created_at_out),
    rowVersion: Number(first.row_version_out),
    overLimit: first.over_limit_out,
    outcome: first.outcome_out,
    closedAt: isoOrNull(first.closed_at_out),
    subjectPersonId: report.subject_person_id_out,
    unverifiedSubjectPersonId: unverified,
    reporterPersonId: reporterFromPlaintext(await decrypt(report.reporter_enc_out)),
    notes,
  };
}

/** An assigned officer's note on an open case, encrypted under the case key. */
export async function addCaseNote(
  db: Database,
  keyStore: PersonalDataKeyStore,
  write: SafeguardingWrite,
  caseId: string,
  text: string,
): Promise<SafeguardingOutcomeOf<SafeguardingNoteCreated>> {
  const { caller } = write;
  const context = hqContext(caller);
  const dekId = await mapped(() =>
    withTransactionContext(db, context, async (tx) => {
      const result = await tx.execute<{ dek_id: string | null }>(
        sql`SELECT services.officer_case_key(${caseId}::uuid)::text AS dek_id`,
      );
      return result.rows[0]?.dek_id ?? null;
    }),
  );
  if (dekId === null) throw new NotFoundException();
  const body = (await keyStore.encrypt(personKeyId(dekId), Buffer.from(text, 'utf8'))).bytes;
  const outcome = await mapped(() =>
    executeIdempotent(
      db,
      context,
      { ...write.idempotency, tenantId: HQ_TENANT_ID, principalId: caller.personId },
      async (tx) => {
        const result = await tx.execute<{ note_id: string }>(
          sql`SELECT services.add_safeguarding_note(${caseId}::uuid, ${Buffer.from(body)}::bytea,
                                                    ${correlation()}::uuid)::text AS note_id`,
        );
        const noteId = result.rows[0]!.note_id;
        return {
          result: { statusCode: 201, resourceType: 'services.case_note', resourceId: noteId },
          value: noteId,
        };
      },
      { keySchema: 'services' },
    ),
  );
  const noteId = outcome.replayed ? outcome.result.resourceId : outcome.value;
  if (noteId === null) throw new ConflictException({ code: 'services.retry' });
  return { outcome, body: { id: noteId, caseId } };
}

/** The officer closes an assigned open case with an outcome code. */
export async function closeCase(
  db: Database,
  keyStore: PersonalDataKeyStore,
  write: SafeguardingWrite,
  caseId: string,
  closure: { readonly outcome: SafeguardingOutcome; readonly rowVersion: number },
): Promise<SafeguardingOutcomeOf<SafeguardingCaseDetail>> {
  const { caller } = write;
  const outcome = await mapped(() =>
    executeIdempotent(
      db,
      hqContext(caller),
      { ...write.idempotency, tenantId: HQ_TENANT_ID, principalId: caller.personId },
      async (tx) => {
        await tx.execute(
          sql`SELECT services.close_safeguarding_case(${caseId}::uuid, ${closure.outcome},
                                                      ${closure.rowVersion}::integer,
                                                      ${correlation()}::uuid)`,
        );
        return {
          result: { statusCode: 200, resourceType: 'services.ticket', resourceId: caseId },
          value: caseId,
        };
      },
      { keySchema: 'services' },
    ),
  );
  return { outcome, body: await readOfficerCase(db, keyStore, caller, caseId) };
}

// ---------------------------------------------------------------------------
// The lead
// ---------------------------------------------------------------------------

interface AssignmentRow extends Record<string, unknown> {
  tenant_id_out: string;
  ticket_id_out: string;
  priority_out: SafeguardingPriority;
  status_out: SafeguardingCaseStatus;
  created_at_out: Date | string;
  assignees_out: string[] | string;
}

/** Postgres returns a uuid[] as an array or, through some drivers, as its text form. */
function uuidArray(value: string[] | string): string[] {
  if (Array.isArray(value)) return value;
  const inner = value.replace(/^\{|\}$/g, '');
  return inner === '' ? [] : inner.split(',');
}

/** The lead's routing queue: IDs, status and current assignees, never content (audited). */
export async function listLeadCases(
  db: Database,
  caller: SafeguardingCaller,
  page: CasePageRequest,
): Promise<SafeguardingAssignmentPage> {
  return mapped(() =>
    withTransactionContext(db, hqContext(caller), async (tx) => {
      const result = await tx.execute<AssignmentRow>(
        sql`SELECT tenant_id_out::text AS tenant_id_out, ticket_id_out::text AS ticket_id_out,
                   priority_out, status_out, created_at_out, assignees_out::text[] AS assignees_out
              FROM services.lead_safeguarding_cases_v2(${page.limit + 1}::integer,
                                                    ${page.beforeId ?? null}::uuid,
                                                    ${correlation()}::uuid)`,
      );
      const rows = result.rows.slice(0, page.limit);
      const last = rows.at(-1);
      return {
        items: rows.map((row) => ({
          id: row.ticket_id_out,
          tenantId: row.tenant_id_out,
          priority: row.priority_out,
          status: row.status_out,
          createdAt: iso(row.created_at_out),
          assigneePersonIds: uuidArray(row.assignees_out),
        })),
        nextCursor:
          result.rows.length > page.limit && last !== undefined
            ? encodeIdCursor(last.ticket_id_out)
            : null,
      };
    }),
  );
}

/**
 * The officers a lead may give a case to: the current officers but the lead
 * and the assignees, less anyone conflicted (the subject, the reporter),
 * left out silently by the database. The reporter is matched by each
 * candidate's reporter HMAC, computed here; the list never says why someone
 * is missing.
 */
export async function listEligibleOfficers(
  db: Database,
  keyStore: PersonalDataKeyStore,
  caller: SafeguardingCaller,
  caseId: string,
): Promise<SafeguardingEligibleOfficers> {
  const context = hqContext(caller);
  const candidates = await mapped(() =>
    withTransactionContext(db, context, async (tx) => {
      const result = await tx.execute<{ person_id: string }>(
        sql`SELECT c::text AS person_id FROM services.case_officer_candidates_v2(${caseId}::uuid) c`,
      );
      return result.rows.map((row) => row.person_id);
    }),
  );
  const indexes = await Promise.all(candidates.map((id) => reporterIndex(keyStore, id)));
  // One key version for every candidate: mixed versions (a rotation under
  // way) could list the reporter, so the read fails closed instead.
  const keyVersion = indexes[0]?.keyVersion ?? 1;
  if (indexes.some((index) => index.keyVersion !== keyVersion)) {
    throw new ServiceUnavailableException({ code: 'services.retry_later' });
  }
  const eligible = await mapped(() =>
    withTransactionContext(db, context, async (tx) => {
      const result = await tx.execute<{ person_id: string }>(
        sql`SELECT e::text AS person_id
              FROM services.eligible_case_officers_v2(
                     ${caseId}::uuid, ${sql.param(candidates)}::uuid[],
                     ${sql.param(indexes.map((index) => index.hmac))}::bytea[],
                     ${keyVersion}::integer, ${correlation()}::uuid) e`,
      );
      return result.rows.map((row) => row.person_id);
    }),
  );
  return { caseId, personIds: eligible };
}

/**
 * A lead reassigns a case or adds an eligible officer (never themself). Any
 * ineligible assignee gets one refusal (422 `services.assignee_invalid`),
 * which is audited in a transaction of its own, since the grant's rolls back.
 */
export async function grantCase(
  db: Database,
  keyStore: PersonalDataKeyStore,
  write: SafeguardingWrite,
  caseId: string,
  grant: { readonly personId: string; readonly mode: 'reassign' | 'add' },
): Promise<SafeguardingOutcomeOf<SafeguardingCaseGrant>> {
  const { caller } = write;
  const context = hqContext(caller);
  // The assignee's reporter HMAC: a case never goes to the person who reported it.
  const assignee = await reporterIndex(keyStore, grant.personId);
  let outcome: IdempotentOutcome<string>;
  try {
    outcome = await mapped(() =>
      executeIdempotent(
        db,
        context,
        { ...write.idempotency, tenantId: HQ_TENANT_ID, principalId: caller.personId },
        async (tx) => {
          const result = await tx.execute<{ access_id: string }>(
            sql`SELECT services.grant_safeguarding_case_v2(
                         ${caseId}::uuid, ${grant.personId}::uuid, ${grant.mode},
                         ${assignee.hmac}::bytea, ${assignee.keyVersion}::integer,
                         ${correlation()}::uuid)::text AS access_id`,
          );
          const accessId = result.rows[0]!.access_id;
          return {
            result: {
              statusCode: 201,
              resourceType: 'services.case_access',
              resourceId: accessId,
            },
            value: accessId,
          };
        },
        { keySchema: 'services' },
      ),
    );
  } catch (error) {
    if (
      error instanceof UnprocessableEntityException &&
      (error.getResponse() as { code?: unknown }).code === 'services.assignee_invalid'
    ) {
      await withTransactionContext(db, context, (tx) =>
        tx.execute(
          sql`SELECT services.record_refused_assignment_v2(${caseId}::uuid, ${correlation()}::uuid)`,
        ),
      );
    }
    throw error;
  }
  const accessId = outcome.replayed ? outcome.result.resourceId : outcome.value;
  if (accessId === null) throw new ConflictException({ code: 'services.retry' });
  return { outcome, body: { id: accessId, caseId, personId: grant.personId } };
}

interface DesignationRow extends Record<string, unknown> {
  id_out: string;
  officer_person_id_out: string;
  alternate_person_id_out: string;
  designated_by_out: string;
  created_at_out: Date | string;
}

async function currentDesignation(tx: ContextTransaction): Promise<CurrentSafeguardingDesignation> {
  const result = await tx.execute<DesignationRow>(
    sql`SELECT id_out::text AS id_out, officer_person_id_out::text AS officer_person_id_out,
               alternate_person_id_out::text AS alternate_person_id_out,
               designated_by_out::text AS designated_by_out, created_at_out
          FROM services.current_safeguarding_designation()`,
  );
  const row = result.rows[0];
  return {
    designation:
      row === undefined
        ? null
        : {
            id: row.id_out,
            officerPersonId: row.officer_person_id_out,
            alternatePersonId: row.alternate_person_id_out,
            designatedBy: row.designated_by_out,
            createdAt: iso(row.created_at_out),
          },
  };
}

/** The current designated officer and alternate. */
export async function readDesignation(
  db: Database,
  caller: SafeguardingCaller,
): Promise<CurrentSafeguardingDesignation> {
  return mapped(() => withTransactionContext(db, hqContext(caller), currentDesignation));
}

/** A lead names the designated officer and the alternate (Q-37). */
export async function designateOfficers(
  db: Database,
  write: SafeguardingWrite,
  designation: { readonly officerPersonId: string; readonly alternatePersonId: string },
): Promise<SafeguardingOutcomeOf<CurrentSafeguardingDesignation>> {
  const { caller } = write;
  const context = hqContext(caller);
  const outcome = await mapped(() =>
    executeIdempotent(
      db,
      context,
      { ...write.idempotency, tenantId: HQ_TENANT_ID, principalId: caller.personId },
      async (tx) => {
        const result = await tx.execute<{ id: string }>(
          sql`SELECT services.designate_safeguarding_officers(
                       ${designation.officerPersonId}::uuid, ${designation.alternatePersonId}::uuid,
                       ${correlation()}::uuid)::text AS id`,
        );
        const id = result.rows[0]!.id;
        return {
          result: {
            statusCode: 201,
            resourceType: 'services.safeguarding_designation',
            resourceId: id,
          },
          value: id,
        };
      },
      { keySchema: 'services' },
    ),
  );
  return {
    outcome,
    body: await mapped(() => withTransactionContext(db, context, currentDesignation)),
  };
}

// ---------------------------------------------------------------------------
// The alert job (worker)
// ---------------------------------------------------------------------------

/** One safeguarding case alert, as the email job reads it (IDs only). */
export interface SafeguardingCaseAlert {
  readonly alertId: string;
  readonly caseId: string;
  readonly recipientPersonId: string;
  /** True while the recipient still has the case and still handles cases. */
  readonly recipientCurrent: boolean;
}

/** Reads a safeguarding case alert through its definer; undefined for an unknown alert. */
export async function readSafeguardingCaseAlert(
  tx: ContextTransaction,
  alertId: string,
): Promise<SafeguardingCaseAlert | undefined> {
  const result = await tx.execute<{
    ticket_id_out: string;
    recipient_person_id_out: string;
    recipient_current_out: boolean;
  }>(
    sql`SELECT ticket_id_out::text AS ticket_id_out,
               recipient_person_id_out::text AS recipient_person_id_out, recipient_current_out
          FROM services.safeguarding_case_alert(${alertId}::uuid)`,
  );
  const row = result.rows[0];
  return row === undefined
    ? undefined
    : {
        alertId,
        caseId: row.ticket_id_out,
        recipientPersonId: row.recipient_person_id_out,
        recipientCurrent: row.recipient_current_out,
      };
}
