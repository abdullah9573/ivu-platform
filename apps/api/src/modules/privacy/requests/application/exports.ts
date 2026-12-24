import { createHash, randomBytes } from 'node:crypto';
import { ConflictException, NotFoundException, PayloadTooLargeException } from '@nestjs/common';
import type { ExportLink, PrivacyExportPackage, PrivacyRequest } from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import {
  HQ_TENANT_ID,
  personKeyId,
  storedCiphertext,
  withTransactionContext,
  type ContextTransaction,
  type Database,
  type PersonalDataKeyStore,
} from '../../../../platform/index.js';
import {
  auditPrivacy,
  auditRoute,
  iso,
  privacyProblem,
  privacyWrite,
  selfContext,
  staffContext,
  type PrivacyCaller,
} from '../../shared/privacy-access.js';
import {
  MAX_EXPORT_BYTES,
  buildExportPackage,
  type CollectedSection,
} from '../domain/export-package.js';
import {
  findRequestRow,
  readExportSummaries,
  requestRow,
  toPrivacyRequest,
} from '../infrastructure/request-store.js';
import { accommodationSection } from './accommodation-section.js';
import { readAfter, readSelfRequest, type PrivacyWrite, type RequestOutcome } from './requests.js';

// The access export (Milestone 1 task 46; SRS SEC-08, TEN-05; GDPR Art. 15).
//
// 1. Prepare (privacy officer): core's encrypted record of the subject is
//    read through core.person_record_for_privacy() in a core-only
//    transaction (D9; core allows it only for this access request in
//    progress, and audits the read), decrypted with the key store as the
//    officer (metered), and joined with the subject's consents and requests
//    from privacy. The builder withholds third-party and reporter data with
//    a recorded exemption. The package is encrypted under the subject's own
//    person key and stored with its summaries; the request waits for
//    approval.
// 2. Approve (a second person holding core.data_export.approve: privacy
//    officer or security auditor; never the preparer, requester or
//    subject): the request completes and the package is released.
// 3. Download (the subject only): a five-minute, single-use link for the
//    subject's own account; the download re-checks the signed-in account,
//    is audited, and is decrypted for the subject.

/** How long a download link lives (the database caps it at ten minutes). */
export const EXPORT_LINK_SECONDS = 300;

interface PersonRecordRow extends Record<string, unknown> {
  status: string;
  dek_id: string;
  given_name_enc: Buffer | null;
  family_name_enc: Buffer | null;
  preferred_name_enc: Buffer | null;
  date_of_birth_enc: Buffer | null;
  email_enc: Buffer | null;
  phone_enc: Buffer | null;
  address_enc: Buffer | null;
  emergency_contact_enc: Buffer | null;
  nationality_code: string | null;
  created_at: Date | string;
}

async function decryptText(
  keyStore: PersonalDataKeyStore,
  reader: string,
  dekId: string,
  bytes: Buffer | null,
): Promise<string | null> {
  if (bytes === null) return null;
  const plain = await keyStore.decrypt(
    { kind: 'person', id: reader },
    storedCiphertext(dekId, bytes),
  );
  return plain.toString('utf8');
}

/** The identity section: the person's own record; the emergency contact is another person's. */
async function identitySection(
  keyStore: PersonalDataKeyStore,
  officer: string,
  subjectPersonId: string,
  row: PersonRecordRow,
): Promise<CollectedSection> {
  const text = (bytes: Buffer | null) => decryptText(keyStore, officer, row.dek_id, bytes);
  return {
    category: 'identity_profile',
    items: [
      {
        personId: subjectPersonId,
        status: row.status,
        givenName: await text(row.given_name_enc),
        familyName: await text(row.family_name_enc),
        preferredName: await text(row.preferred_name_enc),
        dateOfBirth: await text(row.date_of_birth_enc),
        email: await text(row.email_enc),
        phone: await text(row.phone_enc),
        address: await text(row.address_enc),
        nationality: row.nationality_code,
        createdAt: iso(row.created_at),
        // Another person's data the subject gave us (third-party rights):
        // withheld, and never decrypted for the export.
        ...(row.emergency_contact_enc === null
          ? {}
          : { emergencyContact: { value: null, class: 'third_party' as const } }),
      },
    ],
  };
}

/** The subject's consent records (captured by staff: their ids are third-party data). */
async function consentSection(
  tx: ContextTransaction,
  subjectPersonId: string,
): Promise<CollectedSection> {
  const result = await tx.execute<{
    purpose_code: string;
    action: string;
    method: string;
    notice_version_id: string;
    occurred_at: Date | string;
    captured_by: string;
  }>(
    sql`SELECT e.purpose_code, e.action, e.method, e.notice_version_id::text AS notice_version_id,
               e.occurred_at, e.captured_by::text AS captured_by
          FROM privacy.consent_events e
         WHERE e.subject_type = 'person' AND e.subject_id = ${subjectPersonId}::uuid
         ORDER BY e.occurred_at, e.id
         LIMIT 1000`,
  );
  return {
    category: 'consents',
    items: result.rows.map((row) => ({
      purposeCode: row.purpose_code,
      action: row.action,
      method: row.method,
      noticeVersionId: row.notice_version_id,
      occurredAt: iso(row.occurred_at),
      capturedBy:
        row.captured_by === subjectPersonId
          ? row.captured_by
          : { value: row.captured_by, class: 'third_party' as const },
    })),
  };
}

/** The subject's own privacy requests (no staff identifiers). */
async function requestsSection(
  tx: ContextTransaction,
  subjectPersonId: string,
): Promise<CollectedSection> {
  const result = await tx.execute<{
    id: string;
    kind: string;
    status: string;
    received_at: Date | string;
    completed_at: Date | string | null;
    outcome: string | null;
  }>(
    sql`SELECT r.id::text AS id, r.kind, r.status, r.received_at, r.completed_at, r.outcome
          FROM privacy.dsr_requests r
         WHERE r.tenant_id = ${HQ_TENANT_ID}::uuid AND r.subject_person_id = ${subjectPersonId}::uuid
         ORDER BY r.id
         LIMIT 1000`,
  );
  return {
    category: 'privacy_requests',
    items: result.rows.map((row) => ({
      requestId: row.id,
      kind: row.kind,
      status: row.status,
      receivedAt: iso(row.received_at),
      completedAt: row.completed_at === null ? null : iso(row.completed_at),
      outcome: row.outcome,
    })),
  };
}

/** The privacy officer prepares (or prepares again) the export of an access request. */
export async function prepareExport(
  db: Database,
  keyStore: PersonalDataKeyStore,
  request: PrivacyWrite & { readonly requestId: string; readonly now?: () => Date },
): Promise<RequestOutcome> {
  const { caller, requestId } = request;
  const context = staffContext(caller);
  // The request first (404 outside the caller's view, nothing read early).
  const subject = await withTransactionContext(db, context, async (tx) => {
    const row = await requestRow(tx, requestId);
    if (row.kind !== 'access' || row.status !== 'in_progress') {
      throw new ConflictException({ code: 'privacy.request_status_invalid' });
    }
    return row.subject_person_id;
  });
  // Core's record, in a core-only transaction (D9); core allows it only
  // for an access request in progress and audits the read.
  let person: PersonRecordRow;
  try {
    person = await withTransactionContext(db, context, async (tx) => {
      const result = await tx.execute<PersonRecordRow>(
        sql`SELECT p.status, p.dek_id::text AS dek_id, p.given_name_enc, p.family_name_enc,
                   p.preferred_name_enc, p.date_of_birth_enc, p.email_enc, p.phone_enc,
                   p.address_enc, p.emergency_contact_enc, p.nationality_code, p.created_at
              FROM core.person_record_for_privacy(${subject}::uuid, ${requestId}::uuid) p`,
      );
      const row = result.rows[0];
      if (row === undefined) throw new NotFoundException();
      return row;
    });
  } catch (error) {
    throw privacyProblem(error);
  }
  const identity = await identitySection(keyStore, caller.personId, subject, person);
  const accommodations = await accommodationSection(db, keyStore, caller, {
    personId: subject,
    requestId,
  });
  const generatedAt = (request.now ?? (() => new Date()))();
  const keyId = personKeyId(person.dek_id);

  const outcome = await privacyWrite(
    db,
    {
      caller,
      context,
      idempotency: request.idempotency,
      action: 'privacy.dsr_export.prepared',
      targetType: 'privacy.dsr_request',
      targetId: requestId,
      resourceType: 'privacy.dsr_request',
    },
    async (tx) => {
      const row = await requestRow(tx, requestId, { lock: true });
      if (row.kind !== 'access' || row.status !== 'in_progress') {
        throw new ConflictException({ code: 'privacy.request_status_invalid' });
      }
      const built = buildExportPackage({
        subjectPersonId: subject,
        generatedAt,
        sections: [
          identity,
          accommodations,
          await consentSection(tx, subject),
          await requestsSection(tx, subject),
        ],
      });
      const bytes = Buffer.from(JSON.stringify(built.package), 'utf8');
      if (bytes.length > MAX_EXPORT_BYTES) {
        throw new PayloadTooLargeException({ code: 'privacy.export_too_large' });
      }
      const sealed = Buffer.from((await keyStore.encrypt(keyId, bytes)).bytes);
      const sha = createHash('sha256').update(bytes).digest();
      await tx.execute(
        sql`INSERT INTO privacy.dsr_exports (tenant_id, request_id, subject_person_id, dek_id,
                                             package_enc, package_sha256, size_bytes, sections,
                                             redactions)
            VALUES (${HQ_TENANT_ID}::uuid, ${requestId}::uuid, ${subject}::uuid,
                    ${person.dek_id}::uuid, ${sealed}, ${sha}, ${bytes.length},
                    ${JSON.stringify(built.sections)}::jsonb,
                    ${JSON.stringify(built.redactions)}::jsonb)
            ON CONFLICT (tenant_id, request_id) DO UPDATE
              SET dek_id = EXCLUDED.dek_id, package_enc = EXCLUDED.package_enc,
                  package_sha256 = EXCLUDED.package_sha256, size_bytes = EXCLUDED.size_bytes,
                  sections = EXCLUDED.sections, redactions = EXCLUDED.redactions`,
      );
      await tx.execute(
        sql`UPDATE privacy.dsr_requests SET status = 'awaiting_approval'
             WHERE tenant_id = ${HQ_TENANT_ID}::uuid AND id = ${requestId}::uuid`,
      );
      await auditPrivacy(tx, {
        actorId: caller.personId,
        action: 'privacy.dsr_export.prepared',
        category: 'data_access',
        reasonCode: built.redactions.length === 0 ? 'no_redactions' : 'with_redactions',
        targetType: 'privacy.dsr_request',
        targetId: requestId,
        subjectPersonId: subject,
        route: auditRoute(request.idempotency),
      });
      return requestId;
    },
  );
  return readAfter(db, caller, outcome);
}

/**
 * The request and export summary for the export approver (holder of
 * core.data_export.approve): only an access request whose export waits for
 * approval; anything else answers 404 (security review of PR #91). The read
 * policies also show such a caller access requests only.
 */
export async function readExportReview(
  db: Database,
  caller: PrivacyCaller,
  requestId: string,
): Promise<PrivacyRequest> {
  return withTransactionContext(db, staffContext(caller), async (tx) => {
    const row = await findRequestRow(tx, requestId);
    if (row?.kind !== 'access' || row.status !== 'awaiting_approval') {
      throw new NotFoundException();
    }
    const exported = (await readExportSummaries(tx, [row.id])).get(row.id);
    if (exported === undefined || exported.releasedAt !== null || exported.purgedAt !== null) {
      throw new NotFoundException();
    }
    return toPrivacyRequest(row, [], exported);
  });
}

/**
 * Sends a prepared export back for a new preparation (the approver found a
 * problem, or the data changed). Only a privacy officer.
 */
export async function reopenExport(
  db: Database,
  request: PrivacyWrite & { readonly requestId: string },
): Promise<RequestOutcome> {
  const { caller, requestId } = request;
  const outcome = await privacyWrite(
    db,
    {
      caller,
      context: staffContext(caller),
      idempotency: request.idempotency,
      action: 'privacy.dsr_export.reopened',
      targetType: 'privacy.dsr_request',
      targetId: requestId,
      resourceType: 'privacy.dsr_request',
    },
    async (tx) => {
      const row = await requestRow(tx, requestId, { lock: true });
      if (row.kind !== 'access' || row.status !== 'awaiting_approval') {
        throw new ConflictException({ code: 'privacy.request_status_invalid' });
      }
      await tx.execute(
        sql`UPDATE privacy.dsr_requests SET status = 'in_progress'
             WHERE tenant_id = ${HQ_TENANT_ID}::uuid AND id = ${requestId}::uuid`,
      );
      await auditPrivacy(tx, {
        actorId: caller.personId,
        action: 'privacy.dsr_export.reopened',
        targetType: 'privacy.dsr_request',
        targetId: requestId,
        subjectPersonId: row.subject_person_id,
        route: auditRoute(request.idempotency),
      });
      return requestId;
    },
  );
  return readAfter(db, caller, outcome);
}

/**
 * The second person approves the export (privacy officer or security
 * auditor, never the preparer, requester or subject): the request completes
 * and the package is released to the subject.
 */
export async function approveExport(
  db: Database,
  request: PrivacyWrite & { readonly requestId: string },
): Promise<RequestOutcome> {
  const { caller, requestId } = request;
  const outcome = await privacyWrite(
    db,
    {
      caller,
      context: staffContext(caller),
      idempotency: request.idempotency,
      action: 'privacy.dsr_export.approved',
      targetType: 'privacy.dsr_request',
      targetId: requestId,
      resourceType: 'privacy.dsr_request',
    },
    async (tx) => {
      const row = await requestRow(tx, requestId, { lock: true });
      if (row.kind !== 'access' || row.status !== 'awaiting_approval') {
        throw new ConflictException({ code: 'privacy.request_status_invalid' });
      }
      await tx.execute(
        sql`UPDATE privacy.dsr_requests SET status = 'completed'
             WHERE tenant_id = ${HQ_TENANT_ID}::uuid AND id = ${requestId}::uuid`,
      );
      const released = await tx.execute<{ id: string }>(
        sql`UPDATE privacy.dsr_exports SET released_at = pg_catalog.now()
             WHERE tenant_id = ${HQ_TENANT_ID}::uuid AND request_id = ${requestId}::uuid
               AND released_at IS NULL AND purged_at IS NULL
         RETURNING id::text AS id`,
      );
      if (released.rows.length !== 1) {
        throw new ConflictException({ code: 'privacy.export_missing' });
      }
      await auditPrivacy(tx, {
        actorId: caller.personId,
        action: 'privacy.dsr_export.approved',
        category: 'data_access',
        targetType: 'privacy.dsr_request',
        targetId: requestId,
        subjectPersonId: row.subject_person_id,
        route: auditRoute(request.idempotency),
      });
      return requestId;
    },
  );
  return readAfter(db, caller, outcome);
}

function tokenHash(token: string): Buffer {
  return createHash('sha256').update(token, 'utf8').digest();
}

/**
 * A five-minute, single-use download link for the subject's own released
 * export. The token is returned once and stored only as its hash; a replay
 * of the same Idempotency-Key cannot return it again and answers 409 (ask
 * with a new key).
 */
export async function createExportLink(
  db: Database,
  request: PrivacyWrite & { readonly requestId: string },
): Promise<{ readonly link: ExportLink }> {
  const { caller, requestId } = request;
  const token = randomBytes(32).toString('base64url');
  let expiresAt = '';
  const outcome = await privacyWrite(
    db,
    {
      caller,
      context: selfContext(caller),
      idempotency: request.idempotency,
      action: 'privacy.dsr_export.link_created',
      targetType: 'privacy.dsr_request',
      targetId: requestId,
      resourceType: 'privacy.dsr_export_link',
      statusCode: 201,
    },
    async (tx) => {
      // Self policies: only the caller's own request and released export.
      const found = await tx.execute<{ id: string }>(
        sql`SELECT e.id::text AS id FROM privacy.dsr_exports e
             WHERE e.tenant_id = ${HQ_TENANT_ID}::uuid AND e.request_id = ${requestId}::uuid
               AND e.subject_person_id = ${caller.personId}::uuid
               AND e.released_at IS NOT NULL AND e.purged_at IS NULL`,
      );
      const exportId = found.rows[0]?.id;
      if (exportId === undefined) throw new NotFoundException();
      const inserted = await tx.execute<{ id: string; expires_at: Date | string }>(
        sql`INSERT INTO privacy.dsr_export_links (tenant_id, export_id, token_sha256)
            VALUES (${HQ_TENANT_ID}::uuid, ${exportId}::uuid, ${tokenHash(token)})
            RETURNING id::text AS id, expires_at`,
      );
      expiresAt = iso(inserted.rows[0]!.expires_at);
      await auditPrivacy(tx, {
        actorId: caller.personId,
        action: 'privacy.dsr_export.link_created',
        category: 'data_access',
        targetType: 'privacy.dsr_request',
        targetId: requestId,
        subjectPersonId: caller.personId,
        route: auditRoute(request.idempotency),
      });
      return inserted.rows[0]!.id;
    },
  );
  if (outcome.replayed) {
    throw new ConflictException({ code: 'privacy.export_link_already_issued' });
  }
  return {
    link: {
      url: `/v1/me/privacy-requests/${requestId}/export?token=${token}`,
      expiresAt,
    },
  };
}

/** The route template of the download, for its audit events. */
export const EXPORT_DOWNLOAD_ROUTE = '/v1/me/privacy-requests/:requestId/export';

/**
 * The subject downloads their export with a link made for their own account
 * (single use, before it expires). A link of another account, an unknown,
 * used or expired token answer 404 and are audited as denied.
 */
export async function downloadExport(
  db: Database,
  keyStore: PersonalDataKeyStore,
  input: { readonly caller: PrivacyCaller; readonly requestId: string; readonly token: string },
): Promise<PrivacyExportPackage> {
  const { caller, requestId } = input;
  const context = selfContext(caller);
  let found: { dekId: string; bytes: Buffer; sha: Buffer } | undefined;
  try {
    found = await withTransactionContext(db, context, async (tx) => {
      // Self policies: only the caller's own links and released exports.
      const result = await tx.execute<{
        link_id: string;
        dek_id: string;
        package_enc: Buffer | null;
        package_sha256: Buffer;
      }>(
        sql`SELECT l.id::text AS link_id, e.dek_id::text AS dek_id, e.package_enc, e.package_sha256
              FROM privacy.dsr_export_links l
              JOIN privacy.dsr_exports e ON e.tenant_id = l.tenant_id AND e.id = l.export_id
             WHERE l.tenant_id = ${HQ_TENANT_ID}::uuid
               AND l.token_sha256 = ${tokenHash(input.token)}
               AND l.person_id = ${caller.personId}::uuid
               AND e.request_id = ${requestId}::uuid
               AND l.used_at IS NULL AND l.expires_at > pg_catalog.now()
             FOR NO KEY UPDATE OF l`,
      );
      const row = result.rows[0];
      if (row?.package_enc === null || row === undefined) return undefined;
      // The guard checks the account, the expiry and single use again.
      await tx.execute(
        sql`UPDATE privacy.dsr_export_links SET used_at = pg_catalog.now()
             WHERE tenant_id = ${HQ_TENANT_ID}::uuid AND id = ${row.link_id}::uuid`,
      );
      await auditPrivacy(tx, {
        actorId: caller.personId,
        action: 'privacy.dsr_export.downloaded',
        category: 'data_access',
        targetType: 'privacy.dsr_request',
        targetId: requestId,
        subjectPersonId: caller.personId,
        route: EXPORT_DOWNLOAD_ROUTE,
      });
      return { dekId: row.dek_id, bytes: row.package_enc, sha: row.package_sha256 };
    });
  } catch (error) {
    throw privacyProblem(error);
  }
  if (found === undefined) {
    await withTransactionContext(db, context, (tx) =>
      auditPrivacy(tx, {
        actorId: caller.personId,
        action: 'privacy.dsr_export.downloaded',
        category: 'data_access',
        outcome: 'denied',
        reasonCode: 'link_invalid',
        targetType: 'privacy.dsr_request',
        targetId: requestId,
        route: EXPORT_DOWNLOAD_ROUTE,
      }),
    );
    throw new NotFoundException();
  }
  const plain = await keyStore.decrypt(
    { kind: 'person', id: caller.personId },
    storedCiphertext(found.dekId, found.bytes),
  );
  if (!createHash('sha256').update(plain).digest().equals(found.sha)) {
    throw new Error('privacy.export_integrity');
  }
  return JSON.parse(plain.toString('utf8')) as PrivacyExportPackage;
}

/** Re-exported for the self controller. */
export { readSelfRequest };
