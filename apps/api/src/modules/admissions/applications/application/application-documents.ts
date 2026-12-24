import { NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import type { AttachAdmissionsDocumentRequest } from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import { readFileFacts } from '../../../files/index.js';
import {
  HQ_TENANT_ID,
  type Database,
  type PersonalDataKeyStore,
} from '../../../../platform/index.js';
import { purposeForKind } from '../domain/application-rules.js';
import { selfContext, type ApplicantWrite, type ApplicationOutcome } from './application-access.js';
import { applicantWrite, assertDraft } from './applicant-write.js';

/**
 * Attaches one of the caller's own uploads to their draft. The file must be
 * theirs and of the purpose its kind demands: an identity document only
 * under `admissions.identity_document`, never as academic evidence, and
 * nothing else under it (milestone Decisions 51). A file still being
 * checked may be attached; the submission waits for it.
 */
export async function attachDocument(
  db: Database,
  keyStore: PersonalDataKeyStore,
  write: ApplicantWrite,
  applicationId: string,
  body: AttachAdmissionsDocumentRequest,
): Promise<ApplicationOutcome> {
  const { caller } = write;
  const facts = await readFileFacts(db, selfContext(caller), HQ_TENANT_ID, [body.fileId]);
  const file = facts.get(body.fileId);
  if (file === undefined || file.uploadedBy !== caller.personId) {
    throw new UnprocessableEntityException({ code: 'admissions.document_file_invalid' });
  }
  const purpose = purposeForKind(body.kind);
  if (file.purpose !== purpose) {
    throw new UnprocessableEntityException({ code: 'admissions.document_purpose_invalid' });
  }
  if (file.status === 'rejected') {
    throw new UnprocessableEntityException({ code: 'admissions.document_file_rejected' });
  }
  return applicantWrite(
    db,
    keyStore,
    write,
    applicationId,
    'admissions.application.document_attached',
    async (tx, row) => {
      assertDraft(row);
      await tx.execute(
        sql`INSERT INTO admissions.application_documents (application_id, kind, file_id,
                                                          file_purpose)
            VALUES (${applicationId}::uuid, ${body.kind}, ${body.fileId}::uuid, ${purpose})`,
      );
    },
  );
}

/** Removes a document from the caller's draft (404 for one that is not there). */
export async function detachDocument(
  db: Database,
  keyStore: PersonalDataKeyStore,
  write: ApplicantWrite,
  applicationId: string,
  documentId: string,
): Promise<ApplicationOutcome> {
  return applicantWrite(
    db,
    keyStore,
    write,
    applicationId,
    'admissions.application.document_detached',
    async (tx, row) => {
      assertDraft(row);
      const deleted = await tx.execute<{ id: string }>(
        sql`DELETE FROM admissions.application_documents
             WHERE id = ${documentId}::uuid AND application_id = ${applicationId}::uuid
            RETURNING id::text`,
      );
      if (deleted.rows.length === 0) throw new NotFoundException();
    },
  );
}
