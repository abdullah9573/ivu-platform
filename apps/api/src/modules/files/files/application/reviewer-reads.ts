import { ConflictException, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import type { FileDownload, FilePurpose } from '@ivu/contracts';
import {
  getCorrelationId,
  withTransactionContext,
  writeAuditEvent,
  type ContextTransaction,
  type Database,
  type TransactionContext,
} from '../../../../platform/index.js';
import type { ObjectStorage } from '../../storage/domain/object-storage.js';
import { filePurpose } from '../domain/file-purposes.js';
import { downloadFileName } from '../domain/object-key.js';
import { readFile } from '../infrastructure/file-store.js';
import { DOWNLOAD_WINDOW_SECONDS, type FileCaller } from './file-uploads.js';
import { holdsAnyPermission } from './purpose-access.js';

// The reviewer read rule (Milestone 1 task 6b; owner decision 2026-12-23,
// milestone Decisions 53; SRS FMS-05, FMS-06, FMS-07, HEF-12, SEC-07,
// TEN-01). File reads are uploader-only (task 6); an approver who decides a
// case must still be able to open its evidence. This is the one rule every
// module uses for that, in two halves:
//
// 1. The owning module finds the open case the file is evidence of and
//    checks that the caller may decide it: the file is linked to that case
//    (never every file of the purpose), the case is open for decision, and
//    the caller is neither its requester nor its preparer (four eyes). It
//    reads its own schema in a transaction of its own (D9).
// 2. issueReviewerDownload() below, in the files module's own transaction:
//    the purpose must name reviewing permissions (never a sensitive
//    purpose, which has its own audited reader), the caller must hold one
//    of them on the file's tenant (an HQ grant that inherits down reaches a
//    franchise, never break-glass; holdsAnyPermission()), the file must be
//    of that purpose in that tenant and not the caller's own upload (the
//    uploader reads it through the files routes), and only an `available`
//    file (clean scan, pinned version) is served. The read is audited with
//    the file, purpose, case and reader, and committed before the link is
//    made; the link is the same 60-second attachment GET as task 6.
//
// Not in production yet (security review of task 6b; owner decision
// 2026-12-21 on PR #42, residual risk RR-9): a file served to someone other
// than its uploader needs the `X-Content-Type-Options: nosniff` header of
// task 12's response-headers policy first. Every caller passes whether this
// process may serve reviewer downloads; without it the answer is 503
// `files.reviewer_reads_unavailable` (fail closed). The app turns it on in
// development and test only.
// TODO(M1-12): turn it on where the nosniff policy serves the downloads.
//
// Everything is read-only: no write, replace or delete path exists for a
// reviewer (core.files has no DELETE grant, D8). Another tenant's file, a
// file of another purpose and a file outside the caller's scope all answer
// 404, so existence is never revealed (TEN-01, API-2).

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * The kinds of case whose evidence a reviewer may read; the audit details
 * schema of `core.file.reviewer_download_issued` lists the same codes
 * (migration 20261231500000).
 */
export const REVIEW_CASE_TYPES = [
  'franchise.application',
  'franchise.agreement_version',
  'franchise.teach_out_plan',
  'franchise.funding_check',
  'franchise.activation',
] as const;

/** A kind of reviewable case. */
export type ReviewCaseType = (typeof REVIEW_CASE_TYPES)[number];

/** The open case the owning module found for the file. */
export interface ReviewCase {
  readonly type: ReviewCaseType;
  readonly id: string;
}

/** The audit action of a reviewer download (data access, SEC-07). */
export const REVIEWER_DOWNLOAD_ACTION = 'core.file.reviewer_download_issued';

/** What a reviewer download names. */
export interface ReviewerDownload {
  readonly caller: FileCaller;
  readonly tenantId: string;
  readonly fileId: string;
  readonly purpose: FilePurpose;
  readonly reviewCase: ReviewCase;
  readonly route: string;
  /**
   * Whether this process may serve reviewer downloads: only where the
   * nosniff header policy is in place (TODO(M1-12)); development and test
   * until then. Fails closed.
   */
  readonly enabled: boolean;
  /** The clock of the grant check; defaults to the system clock. */
  readonly now?: () => Date;
}

/** The purpose's reviewing codes, or 503/404 before anything is read. */
function reviewersOf(input: ReviewerDownload): readonly string[] {
  if (input.enabled !== true) {
    throw new ServiceUnavailableException({ code: 'files.reviewer_reads_unavailable' });
  }
  const definition = filePurpose(input.purpose);
  const reviewers = definition.reviewPermissions ?? [];
  if (
    !UUID_PATTERN.test(input.tenantId) ||
    !UUID_PATTERN.test(input.fileId) ||
    !UUID_PATTERN.test(input.reviewCase.id) ||
    !input.caller.tenantIds.includes(input.tenantId) ||
    reviewers.length === 0 ||
    definition.classification === 'sensitive'
  ) {
    throw new NotFoundException();
  }
  return reviewers;
}

/** The read is on record before anyone can use the link (SEC-07): ids and codes only (D12). */
function auditReviewerRead(tx: ContextTransaction, input: ReviewerDownload): Promise<void> {
  const correlationId = getCorrelationId();
  return writeAuditEvent(tx, {
    tenantId: input.tenantId,
    occurredAt: new Date(),
    category: 'data_access',
    action: REVIEWER_DOWNLOAD_ACTION,
    outcome: 'success',
    severity: 'info',
    actor: { type: 'person', id: input.caller.personId },
    target: { type: 'core.file', id: input.fileId, tenantId: input.tenantId },
    route: input.route.replace(/^[A-Z]+ /, ''),
    details: {
      kind: 'plain',
      schemaVersion: 1,
      values: {
        purpose: input.purpose,
        case_type: input.reviewCase.type,
        case_id: input.reviewCase.id,
      },
    },
    ...(correlationId === undefined ? {} : { correlationId }),
  });
}

/**
 * A presigned GET of one evidence file for an approver of the case it
 * belongs to. Call it only after the owning module has checked the case
 * (see the file comment); `reviewCase` names that case for the audit.
 * 503 `files.reviewer_reads_unavailable` unless `enabled`; 404 unless the
 * purpose has reviewers, the caller holds one of their permissions on
 * `tenantId`, and the file is of `purpose` in `tenantId` and not the
 * caller's own upload; 409 `files.not_available` for a file that is not
 * `available` (pending, scan error, rejected or infected).
 */
export async function issueReviewerDownload(
  db: Database,
  storage: ObjectStorage,
  input: ReviewerDownload,
): Promise<FileDownload> {
  const { caller, tenantId, fileId, purpose } = input;
  const reviewers = reviewersOf(input);
  const now = input.now ?? (() => new Date());
  // The file's tenant only, as the file routes read it (TEN-01).
  const context: TransactionContext = {
    tenantIds: [tenantId],
    personId: caller.personId,
    scopeAll: false,
  };
  const row = await withTransactionContext(db, context, async (tx) => {
    const allowed = await holdsAnyPermission(tx, {
      grants: caller.grants,
      tenantId,
      permissions: reviewers,
      now: now(),
    });
    if (!allowed) throw new NotFoundException();
    const found = await readFile(tx, tenantId, fileId);
    if (found === undefined || found.purpose !== purpose || found.uploadedBy === caller.personId) {
      throw new NotFoundException();
    }
    if (found.status !== 'available' || found.scanStatus !== 'clean' || found.versionId === null) {
      throw new ConflictException({ code: 'files.not_available' });
    }
    await auditReviewerRead(tx, input);
    return found;
  });
  const get = await storage.presignDownload({
    key: row.key,
    versionId: row.versionId!,
    contentType: row.contentType,
    fileName: downloadFileName(row.id, row.contentType),
    expiresInSeconds: DOWNLOAD_WINDOW_SECONDS,
  });
  return { url: get.url, expiresAt: get.expiresAt.toISOString() };
}
