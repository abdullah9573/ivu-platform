import { ConflictException, NotFoundException } from '@nestjs/common';
import type {
  SafeguardingCaseDetail,
  SafeguardingCaseNote,
  SafeguardingCasePage,
  SafeguardingCaseStatus,
  SafeguardingNoteCreated,
  SafeguardingOutcome,
  SafeguardingPriority,
} from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import {
  encodeIdCursor,
  personKeyId,
  storedCiphertext,
  withTransactionContext,
  type Database,
  type PersonalDataKeyStore,
} from '../../../../platform/index.js';
import { CaseEnvelopeError, reporterFromPlaintext } from '../domain/case-envelopes.js';
import {
  correlation,
  hqContext,
  hqStep,
  iso,
  isoOrNull,
  principalOf,
  type CasePageRequest,
  type SafeguardingCaller,
  type SafeguardingOutcomeOf,
  type SafeguardingWrite,
} from './safeguarding-access.js';
import { mapped } from './safeguarding-errors.js';

// The assigned officer's paths: the case list, the case with its notes
// decrypted for them, a new note and the closure (Milestone 1 task 45).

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

/** The audited case read with its unverified subject, in one transaction. */
function readCaseRows(
  db: Database,
  caller: SafeguardingCaller,
  caseId: string,
): Promise<{ rows: CaseNoteRow[]; unverified: string | null }> {
  return mapped(() =>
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
  const { rows, unverified } = await readCaseRows(db, caller, caseId);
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
  const context = hqContext(write.caller);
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
  const outcome = await hqStep(
    db,
    context,
    write,
    { statusCode: 201, resourceType: 'services.case_note' },
    async (tx) => {
      const result = await tx.execute<{ note_id: string }>(
        sql`SELECT services.add_safeguarding_note(${caseId}::uuid, ${Buffer.from(body)}::bytea,
                                                  ${correlation()}::uuid)::text AS note_id`,
      );
      return result.rows[0]!.note_id;
    },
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
  const outcome = await hqStep(
    db,
    hqContext(write.caller),
    write,
    { statusCode: 200, resourceType: 'services.ticket' },
    async (tx) => {
      await tx.execute(
        sql`SELECT services.close_safeguarding_case(${caseId}::uuid, ${closure.outcome},
                                                    ${closure.rowVersion}::integer,
                                                    ${correlation()}::uuid)`,
      );
      return caseId;
    },
  );
  return { outcome, body: await readOfficerCase(db, keyStore, write.caller, caseId) };
}
