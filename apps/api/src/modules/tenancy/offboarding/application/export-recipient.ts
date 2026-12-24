import { createHash, randomBytes } from 'node:crypto';
import { ConflictException, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import type { OffboardingExportFile, OffboardingExportLink } from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import {
  HQ_TENANT_ID,
  executeIdempotent,
  getCorrelationId,
  withTransactionContext,
  writeAuditEvent,
  type ContextTransaction,
  type Database,
  type IdempotencyRequest,
  type TransactionContext,
} from '../../../../platform/index.js';
import { UUID, errorText, offboardingProblem } from './offboarding-access.js';

// The recipient of an offboarding export (Milestone 1 task 52): five-minute
// single-use links and the download, every attempt audited on the HQ
// stream.

/** The recipient's link was refused (not theirs, not ready, or past its 7 days). */
class RecipientRefusedError extends Error {
  constructor() {
    super('offboarding export link refused');
    this.name = 'RecipientRefusedError';
  }
}

/** The recipient: a signed-in person, with no tenant scope needed. */
export interface RecipientCaller {
  readonly personId: string;
}

function recipientContext(caller: RecipientCaller): TransactionContext {
  return { tenantIds: [], personId: caller.personId, scopeAll: false };
}

function tokenHash(token: string): Buffer {
  return createHash('sha256').update(token, 'utf8').digest();
}

/** The audit event of a recipient's link or download, on the HQ stream (self). */
function auditRecipient(
  tx: ContextTransaction,
  caller: RecipientCaller,
  input: {
    readonly action: string;
    readonly exportId: string;
    readonly outcome: 'success' | 'denied';
    readonly route: string;
  },
): Promise<void> {
  const correlationId = getCorrelationId();
  return writeAuditEvent(tx, {
    tenantId: HQ_TENANT_ID,
    occurredAt: new Date(),
    category: 'data_access',
    action: input.action,
    outcome: input.outcome,
    severity: 'info',
    actor: { type: 'person', id: caller.personId },
    target: { type: 'core.data_export', id: input.exportId, tenantId: HQ_TENANT_ID },
    route: input.route.replace(/^[A-Z]+ /, ''),
    ...(correlationId === undefined ? {} : { correlationId }),
  });
}

/** Audits a refused attempt in a transaction of its own (the attempt rolled back). */
function auditDenied(
  db: Database,
  caller: RecipientCaller,
  action: string,
  exportId: string,
  route: string,
): Promise<void> {
  return withTransactionContext(db, recipientContext(caller), (tx) =>
    auditRecipient(tx, caller, { action, exportId, outcome: 'denied', route }),
  );
}

/**
 * A five-minute, single-use download link for the export's recipient
 * while the export is open to them (ready, within 7 days of its release).
 * The token is returned once and stored only as its hash; a replay of the
 * same Idempotency-Key answers 409 (ask with a new key).
 */
export async function createOffboardingExportLink(
  db: Database,
  caller: RecipientCaller,
  idempotency: IdempotencyRequest,
  exportId: string,
): Promise<OffboardingExportLink> {
  if (!UUID.test(exportId)) throw new NotFoundException();
  const token = randomBytes(32).toString('base64url');
  let expiresAt = '';
  const outcome = await executeIdempotent(
    db,
    recipientContext(caller),
    { ...idempotency, tenantId: HQ_TENANT_ID, principalId: caller.personId },
    async (tx) => {
      const issued = await tx.execute<{ expires_at: Date | string | null }>(
        sql`SELECT core.issue_offboarding_export_link(${exportId}::uuid, ${tokenHash(token)})
                   AS expires_at`,
      );
      const expires = issued.rows[0]?.expires_at ?? null;
      if (expires === null) throw new RecipientRefusedError();
      expiresAt = new Date(expires).toISOString();
      await auditRecipient(tx, caller, {
        action: 'core.offboarding_export.link_created',
        exportId,
        outcome: 'success',
        route: idempotency.route,
      });
      return {
        result: { statusCode: 201, resourceType: 'core.data_export', resourceId: exportId },
        value: undefined,
      };
    },
  ).catch(async (error: unknown) => {
    // A refused link is audited outside the rolled-back transaction, as a
    // refused download is; the caller learns nothing about the export.
    if (
      error instanceof RecipientRefusedError ||
      errorText(error).includes('core.export_link_limit:')
    ) {
      await auditDenied(
        db,
        caller,
        'core.offboarding_export.link_created',
        exportId,
        idempotency.route,
      );
      if (error instanceof RecipientRefusedError) throw new NotFoundException();
    }
    throw offboardingProblem(error);
  });
  if (outcome.replayed) {
    throw new ConflictException({ code: 'core.offboarding_export_link_already_issued' });
  }
  return { url: `/v1/offboarding-exports/${exportId}/file?token=${token}`, expiresAt };
}

/** The route of the recipient's download, for its audit events. */
export const OFFBOARDING_DOWNLOAD_ROUTE = '/v1/offboarding-exports/:exportId/file';

/** Downloads the export with the recipient's link (single use); every attempt is audited. */
export async function downloadOffboardingExport(
  db: Database,
  caller: RecipientCaller,
  exportId: string,
  token: string,
): Promise<OffboardingExportFile> {
  if (!UUID.test(exportId)) throw new NotFoundException();
  const found = await withTransactionContext(db, recipientContext(caller), async (tx) => {
    const result = await tx.execute<{
      tenant_id_out: string;
      package_out: Buffer;
      package_sha256_out: Buffer;
    }>(
      sql`SELECT t.tenant_id_out::text, t.package_out, t.package_sha256_out
            FROM core.take_offboarding_export(${exportId}::uuid, ${tokenHash(token)}) t`,
    );
    const row = result.rows[0];
    if (row !== undefined) {
      await auditRecipient(tx, caller, {
        action: 'core.offboarding_export.downloaded',
        exportId,
        outcome: 'success',
        route: OFFBOARDING_DOWNLOAD_ROUTE,
      });
    }
    return row;
  });
  if (found === undefined) {
    await auditDenied(
      db,
      caller,
      'core.offboarding_export.downloaded',
      exportId,
      OFFBOARDING_DOWNLOAD_ROUTE,
    );
    throw new NotFoundException();
  }
  if (!createHash('sha256').update(found.package_out).digest().equals(found.package_sha256_out)) {
    throw new UnprocessableEntityException({ code: 'core.offboarding_package_invalid' });
  }
  return {
    fileName: `offboarding-${found.tenant_id_out}.csv`,
    contentType: 'text/csv',
    csv: found.package_out.toString('utf8'),
  };
}
