import { NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import type { FileDownload } from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import { HQ_TENANT_ID, withTransactionContext, type Database } from '../../../../platform/index.js';
import type { ObjectStorage } from '../../../files/index.js';
import { presignStaffDocument } from '../../eligibility/application/staff-documents.js';
import {
  auditEquivalence,
  hqContext,
  mapped,
  type EquivalenceCaller,
} from './equivalence-common.js';

// The approver's evidence download (Milestone 1 task 56; CMS-ADM-02;
// Decisions 51), split out of equivalence.ts under the size rule (owner
// decision 2026-12-24). Off outside development and test until task 12's
// nosniff header policy, like every staff download of an applicant's upload
// (owner approval on PR #113; owner decision 2026-12-21, RR-9).

/**
 * A presigned GET of a request's evidence document for an HQ equivalence
 * approver while the request is undecided; the database answers the object
 * only when the file is the applicant's own clean evidence upload, and the
 * read is audited on HQ's stream before the link exists (SEC-07). 503
 * `files.reviewer_reads_unavailable` before any read unless `enabled`.
 */
export async function issueCreditTransferDocumentDownload(
  db: Database,
  storage: ObjectStorage,
  input: {
    readonly caller: EquivalenceCaller;
    readonly requestId: string;
    readonly route: string;
    /** Whether this process serves staff downloads (TODO(M1-12): nosniff first). Fails closed. */
    readonly enabled: boolean;
  },
): Promise<FileDownload> {
  if (input.enabled !== true) {
    throw new ServiceUnavailableException({ code: 'files.reviewer_reads_unavailable' });
  }
  const { caller, requestId } = input;
  const file = await mapped(() =>
    withTransactionContext(db, hqContext(caller), async (tx) => {
      const result = await tx.execute<{
        file_id: string;
        object_key: string;
        version_id: string;
        content_type: string;
      }>(
        sql`SELECT f.file_id::text, f.object_key, f.version_id, f.content_type
              FROM admissions.credit_transfer_document_file(${requestId}::uuid) f`,
      );
      const row = result.rows[0];
      if (row === undefined) throw new NotFoundException();
      await auditEquivalence(tx, {
        tenantId: HQ_TENANT_ID,
        personId: caller.personId,
        action: 'admissions.credit_transfer_document.download_issued',
        requestId,
        route: input.route,
        reasonCode: 'academic_evidence',
        category: 'data_access',
      });
      return row;
    }),
  );
  return presignStaffDocument(storage, file);
}
