import { NotFoundException } from '@nestjs/common';
import type {
  ErasureTask,
  IdentityVerificationMethod,
  PrivacyExportSummary,
  PrivacyRequest,
  PrivacyRequestChannel,
  PrivacyRequestKind,
  PrivacyRequestOutcome,
  PrivacyRequestStatus,
  RectifyField,
  SelfPrivacyRequest,
} from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import { HQ_TENANT_ID, type ContextTransaction } from '../../../../platform/index.js';
import { iso, isoOrNull } from '../../shared/privacy-access.js';
import { allowedRequestActions } from '../domain/request-rules.js';

// Reads of data-subject requests (Milestone 1 task 46), always on the HQ
// tenant and under the caller's row-level security: an officer in their HQ
// scope, a subject through the self policies (their own rows only).

/** A request row as the reads select it. */
export interface RequestRow extends Record<string, unknown> {
  id: string;
  subject_person_id: string;
  requested_by: string;
  kind: PrivacyRequestKind;
  rectify_fields: RectifyField[] | null;
  received_via: PrivacyRequestChannel;
  received_at: Date | string;
  due_at: Date | string;
  extended_at: Date | string | null;
  extension_reason_code: string | null;
  intake_approved_by: string | null;
  identity_verified_at: Date | string | null;
  verified_by: string | null;
  verification_method: IdentityVerificationMethod | null;
  status: PrivacyRequestStatus;
  handled_by: string | null;
  approved_by: string | null;
  approved_at: Date | string | null;
  outcome: PrivacyRequestOutcome | null;
  refusal_basis: string | null;
  completed_at: Date | string | null;
  held: boolean;
}

/** The request columns every read selects. */
export const REQUEST_COLUMNS = sql`
  r.id::text AS id, r.subject_person_id::text AS subject_person_id,
  r.requested_by::text AS requested_by, r.kind, r.rectify_fields, r.received_via,
  r.received_at, r.due_at, r.extended_at, r.extension_reason_code,
  r.intake_approved_by::text AS intake_approved_by, r.identity_verified_at,
  r.verified_by::text AS verified_by, r.verification_method, r.status,
  r.handled_by::text AS handled_by, r.approved_by::text AS approved_by, r.approved_at,
  r.outcome, r.refusal_basis, r.completed_at,
  EXISTS (SELECT 1 FROM privacy.legal_holds h
           WHERE h.tenant_id = r.tenant_id AND h.scope_type = 'person'
             AND h.scope_id = r.subject_person_id AND h.released_at IS NULL) AS held`;

/** One request row in the caller's view, locked for a write when asked; undefined when unseen. */
export async function findRequestRow(
  tx: ContextTransaction,
  requestId: string,
  options: { readonly lock?: boolean } = {},
): Promise<RequestRow | undefined> {
  const result = await tx.execute<RequestRow>(
    sql`SELECT ${REQUEST_COLUMNS} FROM privacy.dsr_requests r
         WHERE r.tenant_id = ${HQ_TENANT_ID}::uuid AND r.id = ${requestId}::uuid
         ${options.lock === true ? sql`FOR NO KEY UPDATE` : sql``}`,
  );
  return result.rows[0];
}

/** One request row, or 404. */
export async function requestRow(
  tx: ContextTransaction,
  requestId: string,
  options: { readonly lock?: boolean } = {},
): Promise<RequestRow> {
  const row = await findRequestRow(tx, requestId, options);
  if (row === undefined) throw new NotFoundException();
  return row;
}

interface TaskRow extends Record<string, unknown> {
  request_id: string;
  target: ErasureTask['target'];
  action: ErasureTask['action'];
  status: ErasureTask['status'];
  manual: boolean;
  exemption_code: string | null;
  retention_rule_id: string | null;
  completed_by: string | null;
  completed_at: Date | string | null;
}

/** The erasure tasks of requests, in plan order. */
export async function readTasks(
  tx: ContextTransaction,
  requestIds: readonly string[],
): Promise<Map<string, ErasureTask[]>> {
  const map = new Map<string, ErasureTask[]>();
  if (requestIds.length === 0) return map;
  const result = await tx.execute<TaskRow>(
    sql`SELECT t.request_id::text AS request_id, t.target, t.action, t.status, t.manual,
               t.exemption_code, t.retention_rule_id::text AS retention_rule_id,
               t.completed_by::text AS completed_by, t.completed_at
          FROM privacy.dsr_tasks t
         WHERE t.tenant_id = ${HQ_TENANT_ID}::uuid
           AND t.request_id = ANY (${`{${requestIds.join(',')}}`}::uuid[])
         ORDER BY t.created_at, t.target`,
  );
  for (const row of result.rows) {
    const list = map.get(row.request_id) ?? [];
    list.push({
      target: row.target,
      action: row.action,
      status: row.status,
      manual: row.manual,
      exemptionCode: row.exemption_code,
      retentionRuleId: row.retention_rule_id,
      completedBy: row.completed_by,
      completedAt: isoOrNull(row.completed_at),
    });
    map.set(row.request_id, list);
  }
  return map;
}

interface ExportRow extends Record<string, unknown> {
  id: string;
  request_id: string;
  size_bytes: number;
  sections: PrivacyExportSummary['sections'];
  redactions: PrivacyExportSummary['redactions'];
  prepared_by: string;
  created_at: Date | string;
  released_at: Date | string | null;
  purged_at: Date | string | null;
}

/** The export summaries of requests (no package bytes). */
export async function readExportSummaries(
  tx: ContextTransaction,
  requestIds: readonly string[],
): Promise<Map<string, PrivacyExportSummary>> {
  const map = new Map<string, PrivacyExportSummary>();
  if (requestIds.length === 0) return map;
  const result = await tx.execute<ExportRow>(
    sql`SELECT e.id::text AS id, e.request_id::text AS request_id, e.size_bytes, e.sections,
               e.redactions, e.prepared_by::text AS prepared_by, e.created_at, e.released_at,
               e.purged_at
          FROM privacy.dsr_exports e
         WHERE e.tenant_id = ${HQ_TENANT_ID}::uuid
           AND e.request_id = ANY (${`{${requestIds.join(',')}}`}::uuid[])`,
  );
  for (const row of result.rows) {
    map.set(row.request_id, {
      id: row.id,
      sizeBytes: Number(row.size_bytes),
      sections: row.sections,
      redactions: row.redactions,
      preparedBy: row.prepared_by,
      createdAt: iso(row.created_at),
      releasedAt: isoOrNull(row.released_at),
      purgedAt: isoOrNull(row.purged_at),
    });
  }
  return map;
}

/** A request as officers see it. */
export function toPrivacyRequest(
  row: RequestRow,
  tasks: ErasureTask[],
  exported: PrivacyExportSummary | null,
): PrivacyRequest {
  return {
    id: row.id,
    subjectPersonId: row.subject_person_id,
    requestedBy: row.requested_by,
    kind: row.kind,
    rectifyFields: row.rectify_fields,
    receivedVia: row.received_via,
    receivedAt: iso(row.received_at),
    dueAt: iso(row.due_at),
    extendedAt: isoOrNull(row.extended_at),
    extensionReasonCode: row.extension_reason_code,
    intakeApprovedBy: row.intake_approved_by,
    identityVerifiedAt: isoOrNull(row.identity_verified_at),
    verifiedBy: row.verified_by,
    verificationMethod: row.verification_method,
    status: row.status,
    handledBy: row.handled_by,
    approvedBy: row.approved_by,
    approvedAt: isoOrNull(row.approved_at),
    outcome: row.outcome,
    refusalBasis: row.refusal_basis,
    completedAt: isoOrNull(row.completed_at),
    tasks,
    export: exported,
    allowedActions: allowedRequestActions({
      kind: row.kind,
      status: row.status,
      receivedVia: row.received_via,
      intakeApproved: row.intake_approved_by !== null,
      extended: row.extended_at !== null,
      held: row.held,
    }),
  };
}

/** One request with its tasks and export, in the caller's view. */
export async function readRequestIn(
  tx: ContextTransaction,
  requestId: string,
): Promise<PrivacyRequest> {
  const row = await requestRow(tx, requestId);
  const tasks = await readTasks(tx, [row.id]);
  const exports = await readExportSummaries(tx, [row.id]);
  return toPrivacyRequest(row, tasks.get(row.id) ?? [], exports.get(row.id) ?? null);
}

/** A request as its subject sees it: no staff identifiers. */
export function toSelfRequest(row: RequestRow, exportAvailable: boolean): SelfPrivacyRequest {
  return {
    id: row.id,
    kind: row.kind,
    rectifyFields: row.rectify_fields,
    receivedAt: iso(row.received_at),
    dueAt: iso(row.due_at),
    status: row.status,
    outcome: row.outcome,
    refusalBasis: row.refusal_basis,
    completedAt: isoOrNull(row.completed_at),
    exportAvailable,
  };
}

/** Which of the requests have a released, unpurged export the subject may download. */
export async function availableExports(
  tx: ContextTransaction,
  requestIds: readonly string[],
): Promise<Set<string>> {
  if (requestIds.length === 0) return new Set();
  const result = await tx.execute<{ request_id: string }>(
    sql`SELECT e.request_id::text AS request_id FROM privacy.dsr_exports e
         WHERE e.tenant_id = ${HQ_TENANT_ID}::uuid
           AND e.request_id = ANY (${`{${requestIds.join(',')}}`}::uuid[])
           AND e.released_at IS NOT NULL AND e.purged_at IS NULL`,
  );
  return new Set(result.rows.map((row) => row.request_id));
}
