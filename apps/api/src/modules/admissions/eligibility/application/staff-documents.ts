import { NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import type { FileDownload } from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import { HQ_TENANT_ID, withTransactionContext, type Database } from '../../../../platform/index.js';
import type { ObjectStorage } from '../../../files/index.js';
import {
  applicationFacts,
  auditEligibility,
  hqContext,
  mapped,
  tenantContext,
  type EligibilityCaller,
} from './eligibility-common.js';

/** How long a staff download link lives (the files module's window, D11). */
const DOWNLOAD_WINDOW_SECONDS = 60;

// ---------------------------------------------------------------------------
// Staff document downloads (CMS-ADM-02; Decisions 51)
// ---------------------------------------------------------------------------

/**
 * A presigned GET of one document of an application, for the counsellor of
 * the handling tenant (`tenantId`, academic evidence) or the HQ officer
 * (`tenantId` null; an identity document only through its step-up route and
 * with `admissions.identity.confirm`, checked by the database). The database
 * answers the object only when the file is the applicant's own clean upload
 * of the document's purpose; the read is audited before the link exists
 * (SEC-07), on the handling tenant's or HQ's stream.
 */
export async function issueStaffDocumentDownload(
  db: Database,
  storage: ObjectStorage,
  input: {
    readonly caller: EligibilityCaller;
    readonly tenantId: string | null;
    readonly applicationId: string;
    readonly documentId: string;
    /**
     * What the route serves: academic evidence, or (the HQ route with a
     * fresh step-up) an identity document; any other kind answers 404.
     */
    readonly expect: 'evidence' | 'identity';
    readonly route: string;
    /**
     * Whether this process serves staff downloads: only where task 12's
     * nosniff header policy is in place (owner decision 2026-12-21, RR-9;
     * owner approval on PR #113); development and test until then.
     * TODO(M1-12): turn it on with that policy. Fails closed.
     */
    readonly enabled: boolean;
  },
): Promise<FileDownload> {
  if (input.enabled !== true) {
    throw new ServiceUnavailableException({ code: 'files.reviewer_reads_unavailable' });
  }
  const { caller, tenantId, applicationId, documentId } = input;
  const context = tenantId === null ? hqContext(caller) : tenantContext(caller, tenantId);
  const file = await mapped(() =>
    withTransactionContext(db, context, async (tx) => {
      if (tenantId !== null) await applicationFacts(tx, applicationId, tenantId);
      const result = await tx.execute<{
        file_id: string;
        object_key: string;
        version_id: string;
        content_type: string;
        kind: string;
      }>(
        sql`SELECT f.file_id::text, f.object_key, f.version_id, f.content_type, f.kind
              FROM admissions.staff_document_file(${applicationId}::uuid, ${documentId}::uuid) f`,
      );
      const row = result.rows[0];
      if (row === undefined) throw new NotFoundException();
      // An identity document is served only by its own route, which needs a
      // fresh step-up (security review of task 26); evidence never by it.
      if ((row.kind === 'id') !== (input.expect === 'identity')) throw new NotFoundException();
      await auditEligibility(tx, {
        tenantId: tenantId ?? HQ_TENANT_ID,
        personId: caller.personId,
        action: 'admissions.application_document.download_issued',
        applicationId,
        route: input.route,
        reasonCode: row.kind === 'id' ? 'identity_document' : 'academic_evidence',
        category: 'data_access',
        documentId,
      });
      return row;
    }),
  );
  return presignStaffDocument(storage, file);
}

/** The 60-second attachment GET of the checked version, named by id and type. */
export async function presignStaffDocument(
  storage: ObjectStorage,
  file: { file_id: string; object_key: string; version_id: string; content_type: string },
): Promise<FileDownload> {
  const extension =
    file.content_type === 'application/pdf'
      ? 'pdf'
      : file.content_type === 'image/png'
        ? 'png'
        : 'jpg';
  const get = await storage.presignDownload({
    key: file.object_key,
    versionId: file.version_id,
    contentType: file.content_type,
    fileName: `${file.file_id}.${extension}`,
    expiresInSeconds: DOWNLOAD_WINDOW_SECONDS,
  });
  return { url: get.url, expiresAt: get.expiresAt.toISOString() };
}
