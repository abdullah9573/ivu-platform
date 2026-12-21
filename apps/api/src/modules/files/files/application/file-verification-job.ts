import { Logger } from '@nestjs/common';
import {
  withTransactionContext,
  writeAuditEvent,
  type ContextDatabase,
  type ContextTransaction,
  type TenantJobData,
  type TenantJobHandler,
} from '../../../../platform/index.js';
import type { MalwareScanner } from '../../scanning/domain/malware-scanner.js';
import type { ObjectStorage } from '../../storage/domain/object-storage.js';
import { verifyStoredObject, type VerificationOutcome } from '../domain/verify-object.js';
import { readVisibleFile, recordVerdict, type FileRow } from '../infrastructure/file-store.js';

// The verification job (Milestone 1 task 6; threat model VK-2, OBX-4). One
// job per `core.file.uploaded` event, in the worker as app_worker:
//
// 1. load (the job's transaction, scoped to the job's tenant only): re-read
//    the file under RLS; a file outside the tenant refuses the job
//    (TenantJobWorker);
// 2. after that transaction, without holding a connection: read the object
//    and scan it (verifyStoredObject);
// 3. in a transaction of its own, scoped to the tenant: record the result
//    only if the file still waits for it, with its audit event.
//
// A redelivered event or a retry finds the file already final and does
// nothing. An unfinished scan (GuardDuty has not tagged the version yet)
// throws a retryable error: the job tries again with backoff, and if every
// attempt is used the file stays `uploaded` with scan `pending`, never
// downloadable, and the worker raises `files-verification-failed`.

/** The BullMQ job name of the checks. */
export const FILE_VERIFICATION_JOB = 'files.verify-upload';

/** The service actor of the job's audit events. */
const WORKER_ACTOR = { type: 'system', id: null } as const;

/** Thrown when the scan is not finished yet, so the job is tried again. */
export class ScanPendingError extends Error {
  override readonly name = 'ScanPendingError';

  constructor() {
    super('files.scan_pending');
  }
}

/** What the verification job needs. */
export interface FileVerificationDependencies {
  /** The app_worker writer (D17). */
  readonly db: ContextDatabase;
  readonly storage: ObjectStorage;
  readonly scanner: MalwareScanner;
}

/** What one run did. */
export type FileVerificationResult = 'available' | 'rejected' | 'already-final' | 'not-uploaded';

/** Checks uploaded files and records the outcome. */
export class FileVerificationJob {
  private readonly logger = new Logger('FileVerificationJob');

  constructor(private readonly deps: FileVerificationDependencies) {}

  /** The tenant job handler. */
  handler(): TenantJobHandler<FileRow> {
    return {
      jobName: FILE_VERIFICATION_JOB,
      load: (tx: ContextTransaction, fileId: string) => this.load(tx, fileId),
      // Nothing in the job's own transaction: storage and scanner calls
      // never hold a database connection (task 13 review R3-S1).
      handle: () => Promise.resolve(),
      afterCommit: async (row: FileRow, job: TenantJobData) => {
        await this.verify(row, job);
      },
    };
  }

  private async load(tx: ContextTransaction, fileId: string): Promise<FileRow | null> {
    // The scope is the job's tenant only (RLS), so this finds the file only
    // there; TenantJobWorker then compares the row's tenant with the job's.
    return (await readVisibleFile(tx, fileId)) ?? null;
  }

  /** Runs the checks on a verified row and records them (see the steps above). */
  async verify(
    row: FileRow,
    job: Pick<TenantJobData, 'tenantId'>,
  ): Promise<FileVerificationResult> {
    if (row.status === 'available' || row.status === 'rejected') return 'already-final';
    if (row.status !== 'uploaded') return 'not-uploaded';
    const outcome: VerificationOutcome = await verifyStoredObject(
      { storage: this.deps.storage, scanner: this.deps.scanner },
      { key: row.key, sizeBytes: row.sizeBytes, sha256: row.sha256, contentType: row.contentType },
    );
    if (outcome.kind === 'scan_pending') throw new ScanPendingError();
    const recorded = await withTransactionContext(
      this.deps.db,
      { tenantIds: [job.tenantId], personId: null, scopeAll: false },
      async (tx) => {
        const changed = await recordVerdict(tx, job.tenantId, row.id, outcome);
        if (!changed) return false;
        await writeAuditEvent(tx, {
          tenantId: job.tenantId,
          occurredAt: new Date(),
          category: 'data_access',
          action: 'core.file.checked',
          outcome: outcome.kind === 'available' ? 'success' : 'failure',
          ...(outcome.kind === 'rejected' ? { reasonCode: outcome.reason } : {}),
          severity: outcome.kind === 'rejected' && outcome.reason === 'infected' ? 'high' : 'info',
          actor: WORKER_ACTOR,
          target: { type: 'core.file', id: row.id, tenantId: job.tenantId },
        });
        return true;
      },
    );
    if (!recorded) return 'already-final';
    if (outcome.kind === 'rejected') {
      // IDs and codes only (TOP-8).
      this.logger.warn(`file ${row.id} rejected: files.${outcome.reason}`);
      return 'rejected';
    }
    return 'available';
  }
}
